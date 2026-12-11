import { createHash, randomUUID } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { launchBrowser } from './browser-launch.mjs'
import { discoverComponentCatalog } from '../../component-catalog.mjs'
import { standaloneAuditCatalog } from '../../token-policy.mjs'
import { captureContext, captureGuard } from './capture-context.mjs'
import { verifyCaptureState } from './capture-previews.mjs'
import { iconPackages, scanComponentUsage } from './component-usage.mjs'
import { componentDefinitions } from './design-system-definitions.mjs'
import { isLayoutOrUtility } from './layer-component-hint.mjs'

const modules = ['ui/authored-styles', 'ui/text-style-values', 'ui/color-bindings', 'ui/solid-color-picker', 'ui/spacing-gap', 'variables-audit']
const muiPackage = /^@mui\/(?:material|lab|joy|x-)/
const localFile = /\.[cm]?[jt]sx?$/
// Overlay wrappers that clone/pass through their child trigger with no DOM of their own when closed.
const triggerWrappers = new Set(['Tooltip'])

export async function prepareAuditCapture(repo) {
  const catalogs = await standaloneAuditCatalog(repo)
  const scripts = await Promise.all(modules.map(name =>
    readFile(new URL('../../extension/' + name + '.js', import.meta.url), 'utf8')))
  // The desktop photo pass also needs marker-only and non-configurable visual roots.
  const { definitions } = await discoverComponentCatalog(repo, { includeVisualRoots: true }).catch(() => ({ definitions: [] }))
  const photoRoots = definitions.map(({ source, name, markers }) => ({ source, name, markers,
    fileHash: createHash('sha256').update(join(repo, source)).digest('hex') }))
  const used = (() => {
    try { return scanComponentUsage(repo).components } catch { return [] }
  })()
  const resolveDef = (() => {
    try { return componentDefinitions(repo) } catch { return null }
  })()
  const packagePhotoRoots = used
    .filter(({ source, name }) => muiPackage.test(source) && /^[A-Z][\w]*$/.test(name) && !isLayoutOrUtility(name))
    .map(({ source, name }) => ({ source, name, muiClass: 'Mui' + name + '-root' }))
  // Match React composite fibers by name only when that name belongs to a single component in the repo.
  // Follow local barrel re-exports so index.ts + implementation.tsx count as one component, not a duplicate.
  const seen = new Map()
  for (const entry of [...definitions, ...used]) {
    const { source, name } = entry
    if (!source || !name || !/^[A-Z][\w]*$/.test(name) || iconPackages.has(source)) continue
    const resolved = localFile.test(source) && resolveDef ? resolveDef(entry) : null
    const canonicalSource = resolved?.source ?? source
    const canonicalName = resolved?.name ?? name
    if (!/^[A-Z][\w]*$/.test(canonicalName)) continue
    seen.set(canonicalSource + '\0' + canonicalName, { source: canonicalSource, name: canonicalName })
  }
  const counts = new Map()
  for (const { name } of seen.values()) counts.set(name, (counts.get(name) ?? 0) + 1)
  const uniqueComponentRoots = [...seen.values()]
    .filter(({ source, name }) => counts.get(name) === 1 && !triggerWrappers.has(name) &&
      !name.endsWith('Provider') && (localFile.test(source) || !isLayoutOrUtility(name)))
  return { catalogs, scripts, photoRoots, packagePhotoRoots, uniqueComponentRoots }
}

export async function createAuditCapture(context, repo, prepared) {
  const { catalogs, scripts, photoRoots, packagePhotoRoots, uniqueComponentRoots } = prepared ?? await prepareAuditCapture(repo)
  // Keep the scanner's namespace local to this disposable capture session.
  await context.addInitScript({ content: `(() => {
    const window = { LocalhostInspector: {} };
    ${scripts.join(';\n')}
    globalThis[Symbol.for('localhost-inspector.audit-capture')] = window.LocalhostInspector.scanVariablesPage
  })()` })
  return async (page, frame, origin) => {
    if (frame.steps.length || !(await verifyCaptureState(page, frame, origin))) return null
    const result = await page.evaluate(({ info, catalogs }) => {
      const scan = globalThis[Symbol.for('localhost-inspector.audit-capture')](document, info, catalogs)
      for (const entry of scan.entries) for (const occurrence of entry.occurrences) delete occurrence.node
      return scan
    }, { info: { id: frame.route, label: frame.label, frameId: frame.id }, catalogs })
    // SPA navigation may have occurred between the earlier check and the scan.
    return await verifyCaptureState(page, frame, origin) ? { ...result, photoRoots, packagePhotoRoots, uniqueComponentRoots } : null
  }
}

export function compactAuditScans(scans) {
  const seenZero = new Set()
  // All routes use the same source catalog. Keep a single copy for standalone photo capture.
  const photoRoots = scans.find(scan => scan.photoRoots)?.photoRoots
  const packagePhotoRoots = scans.find(scan => scan.packagePhotoRoots)?.packagePhotoRoots
  const uniqueComponentRoots = scans.find(scan => scan.uniqueComponentRoots)?.uniqueComponentRoots
  return scans.map(({ photoRoots: _roots, packagePhotoRoots: _pkgRoots, uniqueComponentRoots: _unique, ...scan }, index) => ({
    ...scan, ...(index === 0 && photoRoots ? { photoRoots } : {}),
    ...(index === 0 && packagePhotoRoots?.length ? { packagePhotoRoots } : {}),
    ...(index === 0 && uniqueComponentRoots?.length ? { uniqueComponentRoots } : {}),
    entries: (scan.entries ?? []).filter(entry => {
      if (entry.occurrences?.length) return true
      if (seenZero.has(entry.id)) return false
      seenZero.add(entry.id)
      return true
    }),
  }))
}

export async function writeAudit(output, scans) {
  const target = join(output, 'audit.json')
  const temp = target + '.' + randomUUID() + '.tmp'
  await writeFile(temp, JSON.stringify({ scans: compactAuditScans(scans) }))
  await rename(temp, target)
}

async function backfill(repo, output) {
  const map = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(map.origin)) throw Error('Expected a localhost map')
  const browser = await launchBrowser()
  try {
    const context = await captureContext(browser, map.origin, map.viewport, 1, { guard: await captureGuard(repo, map.origin) })
    const scan = await createAuditCapture(context, repo)
    const page = await context.newPage()
    const pages = new Map(map.frames.filter(frame => !frame.steps.length).map(frame => [frame.route, frame]))
    const results = []
    for (const frame of pages.values()) {
      const url = new URL(frame.route, map.origin)
      if (url.origin !== map.origin || url.username || url.password) throw Error('Invalid mapped route')
      try {
        // Base pages only. Never replay the actions recorded for drawers, tabs or forms.
        const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 8000 })
        if (!response?.ok()) throw Error('Page unavailable')
        const deadline = Date.now() + 2500
        while (!(await verifyCaptureState(page, frame, map.origin)) && Date.now() < deadline) await pause(50)
        const result = await scan(page, frame, map.origin)
        if (!result) throw Error('Page differs from its mapped state')
        results.push(result)
      } catch (error) {
        console.warn('Skipped', frame.route, error.message.split('\n')[0])
      }
    }
    if (!results.length) throw Error('No mapped base pages could be verified; previous audit preserved')
    await writeAudit(output, results)
    console.log('Audited', results.length, 'of', pages.size, 'base pages')
  } finally { await browser.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [repo, output] = process.argv.slice(2)
  if (!repo || !output) throw Error('Usage: node scripts/flow/capture-variables.mjs REPO MAP_DIRECTORY')
  await backfill(repo, output)
}
