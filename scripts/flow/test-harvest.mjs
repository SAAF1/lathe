// Layer 4: Generic browser-test state discovery, deduplicated capture, and canvas merger.
import { createHash } from 'node:crypto'
import { copyFile, mkdir, opendir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeAudit } from './capture-variables.mjs'
import { claimFrameId, frameKey } from './frame-id.mjs'
import { resolveWebAppRoot } from './setup.mjs'

const ignoredDirs = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.git', 'vendor'])
const testFilePattern = /\.(?:browser\.test|e2e|spec)\.[jt]sx?$/
const hookOnlyPattern = /\buse[A-Z]\w*\.browser\.test\.[jt]sx?$/

export function domStructureFingerprint(doc = document) {
  const parts = []
  const ignore = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'PATH'])
  const walk = (node, depth) => {
    if (!node || depth > 6 || parts.length >= 120) return
    if (ignore.has(node.tagName)) return
    const style = doc.defaultView?.getComputedStyle?.(node)
    if (style && (style.display === 'none' || style.visibility === 'hidden')) return
    const role = node.getAttribute?.('role') || ''
    const slot = node.getAttribute?.('data-slot') || ''
    const state = node.hasAttribute?.('open') ? 'open' : (node.getAttribute?.('data-state') || (node.hasAttribute?.('data-open') ? 'open' : ''))
    parts.push(`${depth}:${node.tagName.toLowerCase()}${role ? '#' + role : ''}${slot ? '@' + slot : ''}${state ? '=' + state : ''}`)
    for (const child of node.children ?? []) walk(child, depth + 1)
  }
  walk(doc.body, 0)
  return parts.join('|')
}

function classifyFeatureGroup(relPath) {
  const clean = relPath
    .replace(/^src\//, '')
    .replace(/\.(?:browser\.test|e2e|spec)\.[jt]sx?$/, '')
  const parts = clean.split(/[\\/]/)
  const file = parts.at(-1).split('.')[0]
  if (parts.includes('ui')) return 'ui/' + file
  if (parts.includes('components') && parts.length >= 2) return file
  return clean
}

function extractTestTitles(code) {
  const titles = []
  for (const match of code.matchAll(/\b(?:it|test)(?:\.each\([^)]*\))?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\]){1,140})\1/g)) {
    titles.push(match[2].trim())
  }
  return titles
}

export async function discoverVisualTests(repoRoot) {
  const { appRoot, appRelative } = await resolveWebAppRoot(repoRoot)
  const files = []
  async function walk(dir) {
    for await (const item of await opendir(dir)) {
      if (item.name.startsWith('.') || ignoredDirs.has(item.name)) continue
      const full = join(dir, item.name)
      if (item.isDirectory()) await walk(full)
      else if (item.isFile() && testFilePattern.test(item.name)) files.push(full)
    }
  }
  await walk(appRoot)

  const visual = []
  const skipped = []
  for (const full of files.sort()) {
    const rel = relative(appRoot, full)
    const info = await stat(full).catch(() => null)
    if (!info || info.size > 512 * 1024) { skipped.push({ file: rel, reason: 'size' }); continue }
    const code = await readFile(full, 'utf8')
    const isJsx = /\.[jt]sx$/.test(rel)
    const mountsUi = /\brender\s*\(\s*</.test(code) || /\bmount\s*\(\s*</.test(code) ||
      /\bpage\.goto\s*\(/.test(code) || /\bpage\.setContent\s*\(/.test(code)
    const hookOnly = hookOnlyPattern.test(rel) && !/<[A-Z][A-Za-z0-9]*/.test(code.replace(/<Harness|<Test|<Wrapper/g, ''))
    if (!mountsUi || (!isJsx && !code.includes('page.goto') && !code.includes('page.setContent')) || hookOnly) {
      skipped.push({ file: rel, reason: hookOnly ? 'hook-only' : 'non-visual' })
      continue
    }
    visual.push({
      file: rel,
      group: classifyFeatureGroup(rel),
      testCount: extractTestTitles(code).length,
      runner: code.includes('@playwright/test') ? 'playwright' :
        (code.includes('vite-plus/test') || code.includes('vitest')) ? 'vitest-browser' : 'unknown',
    })
  }
  return {
    appRoot,
    appRelative,
    totalScanned: files.length,
    visual,
    skippedCount: skipped.length,
    groups: [...new Set(visual.map(v => v.group))].sort(),
  }
}

export function createTestHarvester(harvestDir, { maxPerGroup = 6 } = {}) {
  const dir = resolve(harvestDir)
  const seenByGroup = new Map()
  const records = []
  let seq = 0

  async function capturePageState(page, meta = {}) {
    await mkdir(dir, { recursive: true })
    const group = meta.group || 'Test states'
    const label = (meta.label || meta.title || 'State ' + (seq + 1)).trim().slice(0, 120)
    const source = meta.source || ''
    const route = meta.route || ('/__test-state/' + encodeURIComponent(group) + '/' + (++seq))
    const fingerprint = await page.evaluate(domStructureFingerprint).catch(() => '')
    const hash = createHash('sha256').update(fingerprint || label).digest('hex').slice(0, 16)
    const seen = seenByGroup.get(group) ?? new Set()
    if (seen.has(hash) || seen.size >= maxPerGroup) return null
    seen.add(hash)
    seenByGroup.set(group, seen)

    const filename = `harvest-${records.length + 1}-${hash}.png`
    const imagePath = join(dir, filename)
    await page.screenshot({ path: imagePath, animations: 'disabled', timeout: 5000 })
    const scan = meta.audit ? await meta.audit(page, { id: route, route, label, steps: [], checkpoint: [] }).catch(() => null) : null
    const record = {
      group,
      label,
      source,
      route,
      fingerprint: hash,
      imagePath,
      filename,
      scan,
    }
    records.push(record)
    return record
  }

  async function saveManifest() {
    await mkdir(dir, { recursive: true })
    const manifestPath = join(dir, 'harvest.json')
    await writeFile(manifestPath, JSON.stringify({ records }, null, 2))
    return manifestPath
  }

  return { capturePageState, saveManifest, records }
}

export async function mergeHarvestedStates(canvasDir, records, { projectName, origin = 'http://127.0.0.1:5489', viewport = { width: 1440, height: 900 }, visualTestFilesTotal } = {}) {
  const output = resolve(canvasDir)
  await mkdir(output, { recursive: true })
  let map = await readFile(join(output, 'map.json'), 'utf8').then(JSON.parse).catch(() => null)
  const existingAudit = await readFile(join(output, 'audit.json'), 'utf8').then(JSON.parse).catch(() => ({ scans: [] }))
  if (!map) {
    map = { projectName: projectName || basename(output), origin, viewport, frames: [], connections: [], gaps: [], coverage: {} }
  }
  const takenIds = new Set(map.frames.map(f => f.id))
  const existingFingerprints = new Set(map.frames.map(f => f.harvestFingerprint).filter(Boolean))
  const groupAnchor = new Map()
  const added = []

  for (const rec of records) {
    const dedupeKey = `${rec.group}:${rec.fingerprint}`
    if (existingFingerprints.has(dedupeKey)) continue
    existingFingerprints.add(dedupeKey)
    const key = frameKey({ scenario: 'test-harvest', route: rec.route, state: dedupeKey })
    const id = claimFrameId(key, takenIds)
    const image = id + '.png'
    await copyFile(rec.imagePath, join(output, image))
    const frame = {
      id,
      frameKey: key,
      route: rec.route,
      label: rec.label,
      steps: [],
      checkpoint: [],
      heading: `${rec.group} · ${rec.label}`,
      image,
      kind: 'test-harvest',
      harvestGroup: rec.group,
      harvestSource: rec.source,
      harvestFingerprint: dedupeKey,
    }
    map.frames.push(frame)
    if (!groupAnchor.has(rec.group)) {
      groupAnchor.set(rec.group, id)
    } else {
      map.connections.push({ from: groupAnchor.get(rec.group), to: id, action: rec.label, observed: true })
    }
    if (rec.scan) {
      existingAudit.scans.push({ ...rec.scan, page: { ...(rec.scan.page ?? {}), id: rec.route, label: frame.heading, frameId: id } })
    }
    added.push(frame)
  }

  map.coverage = {
    ...(map.coverage ?? {}),
    ...(visualTestFilesTotal !== undefined ? { visualTestFilesTotal } : {}),
    harvestedTestStates: map.frames.filter(f => f.kind === 'test-harvest').length,
  }
  await writeAudit(output, existingAudit.scans)
  await writeFile(join(output, 'map.json'), JSON.stringify(map, null, 2))
  return { addedCount: added.length, totalFrames: map.frames.length, coverage: map.coverage }
}

export function vitestHarvestSetupSource(harvestDir) {
  return `// Auto-generated zero-edit Vitest browser harvest hook.
import { afterEach } from 'vitest';
import { page } from '@vitest/browser/context';

const HARVEST_DIR = ${JSON.stringify(resolve(harvestDir))};
const seen = new Set();

afterEach(async ctx => {
  if (!document.body?.innerText?.trim()) return;
  const name = ctx?.task?.name || 'state';
  const file = ctx?.task?.file?.name || 'test';
  const key = file + '::' + name;
  if (seen.has(key)) return;
  seen.add(key);
  try {
    await page.screenshot({ path: HARVEST_DIR + '/' + encodeURIComponent(key).slice(0, 120) + '.png' });
  } catch { /* Non-visual or torn-down test DOM. */ }
});
`
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, repo, arg3] = process.argv.slice(2)
  if (command === 'discover' && repo) {
    const info = await discoverVisualTests(repo)
    console.log(JSON.stringify({
      appRelative: info.appRelative,
      totalScanned: info.totalScanned,
      visualCount: info.visual.length,
      skippedCount: info.skippedCount,
      groups: info.groups.length,
      sample: info.visual.slice(0, 20),
    }, null, 2))
  } else if (command === 'merge' && repo && arg3) {
    const manifest = JSON.parse(await readFile(join(resolve(repo), 'harvest.json'), 'utf8'))
    const res = await mergeHarvestedStates(arg3, manifest.records ?? [])
    console.log(JSON.stringify(res, null, 2))
  } else {
    throw Error('Usage: node scripts/flow/test-harvest.mjs discover REPO | merge HARVEST_DIR CANVAS_DIR')
  }
}
