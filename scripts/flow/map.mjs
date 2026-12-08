import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, resolve, join } from 'node:path'
import { launchBrowser } from './browser-launch.mjs'
import { locateTrigger, observePage, routeTopology } from './discover.mjs'
import { captureContext, capturePreviews, encodeThumb } from './capture-previews.mjs'
import { validateMap, validateRoute } from './map-validate.mjs'
import { isAuthRoute } from './replay.mjs'
import { flowRoute } from './page-state.mjs'
import { createAuditCapture, prepareAuditCapture, writeAudit } from './capture-variables.mjs'
import { captureEdgeStates, captureThemeSweeps, resolveSessionOptions } from './map-sweeps.mjs'
import { createShellDeduplicator, matchesBaseline, readThemeFlags, tryResetWithEscape, waitForVisualReady } from './map-probe.mjs'
import { resolveWebAppRoot } from './setup.mjs'

function parseArgs(argv) {
  const positional = [], seeds = []
  let routeLimit = Number(process.env.INSPECTOR_ROUTE_LIMIT ?? 80)
  let triggerLimit = Number(process.env.INSPECTOR_TRIGGER_LIMIT ?? 24)
  let concurrency = Number(process.env.INSPECTOR_CONCURRENCY ?? 2)
  let maxDepth = Number(process.env.INSPECTOR_MAX_DEPTH ?? 2)
  let bootstrapUrl = null
  let storageStatePath = null
  let presets = null
  let themes = []
  let onlyRoutes = null
  let edgeStates = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--route-limit' && argv[i + 1]) routeLimit = Number(argv[++i])
    else if (arg === '--trigger-limit' && argv[i + 1]) triggerLimit = Number(argv[++i])
    else if (arg === '--concurrency' && argv[i + 1]) concurrency = Number(argv[++i])
    else if (arg === '--max-depth' && argv[i + 1]) maxDepth = Number(argv[++i])
    else if (arg === '--bootstrap-url' && argv[i + 1]) bootstrapUrl = argv[++i]
    else if (arg === '--storage-state' && argv[i + 1]) storageStatePath = argv[++i]
    else if (arg === '--presets' && argv[i + 1]) presets = argv[++i].split(',').map(s => s.trim()).filter(Boolean)
    else if (arg === '--themes' && argv[i + 1]) themes = argv[++i].split(',').map(s => s.trim()).filter(Boolean)
    else if (arg === '--routes' && argv[i + 1]) onlyRoutes = argv[++i].split(',').map(s => s.trim()).filter(Boolean)
    else if (arg === '--edge-states') edgeStates = true
    else if (arg === '--seed' && argv[i + 1]) seeds.push(argv[++i])
    else positional.push(arg)
  }
  return {
    positional, seeds, bootstrapUrl, storageStatePath, presets, themes, onlyRoutes, edgeStates,
    routeLimit: Math.max(1, Number.isFinite(routeLimit) ? routeLimit : 80),
    triggerLimit: Math.max(1, Number.isFinite(triggerLimit) ? triggerLimit : 24),
    concurrency: Math.max(1, Math.min(8, Number.isFinite(concurrency) ? concurrency : 4)),
    maxDepth: Math.max(1, Math.min(2, Number.isFinite(maxDepth) ? maxDepth : 2)),
  }
}

const { positional, seeds, bootstrapUrl, storageStatePath, presets, themes, onlyRoutes, edgeStates, routeLimit, triggerLimit, concurrency, maxDepth } = parseArgs(process.argv.slice(2))
const [repo, url, destination, stateRoute, stateLabel] = positional
if (!repo || !url || !destination || Boolean(stateRoute) !== Boolean(stateLabel)) {
  throw Error('Usage: node scripts/flow/map.mjs REPO DISPOSABLE_LOCALHOST_URL OUTPUT_DIRECTORY [STATE_ROUTE STATE_LABEL]')
}
const start = new URL(url)
if (start.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(start.hostname) ||
    start.username || start.password) throw Error('Use a disposable localhost app over HTTP')
if (stateRoute?.startsWith('/')) validateRoute(stateRoute)
for (const route of [...(onlyRoutes ?? []), ...seeds]) if (route.startsWith('/')) validateRoute(route)
const output = resolve(destination)
const viewport = { width: 1440, height: 900 }
const workspace = await resolveWebAppRoot(repo)
const appRoot = workspace.appRoot
const topology = await routeTopology(appRoot)
const candidates = topology.routes
const listedPages = new Set(candidates.map(path => path.replace(/\/$/, '') || '/'))
const queue = []
const scheduled = new Map()
const frames = []
const connections = []
const gaps = topology.dynamicRoutes.map(route => ({ route, reason: 'A concrete example URL is needed' }))
const frameForRoute = new Map()
const claimedRoutes = new Set()
const pendingLinks = []

const allowedRoutes = onlyRoutes?.length ? new Set(onlyRoutes.map(r => flowRoute(new URL(r, start)))) : null

function schedule(targetUrl) {
  const address = new URL(targetUrl, start)
  if (address.origin !== start.origin || address.username || address.password ||
      /\/(?:api|logout|sign-out|delete|remove|reject|submit|purchase)(?:[\/_-]|$)/i.test(address.pathname) ||
      (/\/(?:approve|checkout|confirm)(?:[\/_-]|$)/i.test(address.pathname) && !listedPages.has(address.pathname.replace(/\/$/, '') || '/')) ||
      /\.[a-z\d]{2,6}$/i.test(address.pathname)) return null
  const route = flowRoute(address)
  if (address.hash && !route.endsWith(address.hash)) return null
  if (allowedRoutes && !allowedRoutes.has(route)) return null
  if (!scheduled.has(route)) {
    scheduled.set(route, scheduled.size)
    queue.push(route)
  }
  return route
}

const timings = { session: 0, open: 0, probe: 0, sweep: 0, screenshot: 0, audit: 0, previews: 0 }
const timed = async (key, fn) => { const t = Date.now(); try { return await fn() } finally { timings[key] += Date.now() - t } }
let frameCounter = 0
let thumbEncoder = null
async function capture(page, route, label, steps = [], checkpoint = [], heading, extra = {}) {
  const id = 'frame-' + (++frameCounter)
  const png = await timed('screenshot', () => page.screenshot({ animations: 'disabled', timeout: 5000 }))
  const thumb = id + '-thumb.webp'
  let thumbWritten = false
  await Promise.all([
    writeFile(join(output, id + '.png'), png),
    thumbEncoder ? encodeThumb(thumbEncoder, png, join(output, thumb)).then(() => { thumbWritten = true }).catch(() => {}) : Promise.resolve(),
  ])
  const cleanSteps = steps.map(({ inShell, ...step }) => step)
  const frame = { id, route, label, steps: cleanSteps, checkpoint, checkpointVersion: 2, heading, image: id + '.png', ...(thumbWritten ? { thumb } : {}), ...extra }
  frames.push(frame)
  return frame
}

async function open(page, route) {
  return timed('open', async () => {
    const target = new URL(route, start)
    const current = new URL(page.url())
    if (current.origin === target.origin && current.pathname === target.pathname &&
        current.search === target.search && current.hash !== target.hash) {
      await page.goto('about:blank')
    }
    const response = await page.goto(target.href, { timeout: 12000, waitUntil: 'domcontentloaded' })
    if (response && !response.ok()) throw Error('HTTP ' + response.status())
    if (new URL(page.url()).origin !== start.origin) throw Error('Left the mapped app')
    await page.waitForFunction(() => Boolean(document.body.innerText.trim()), undefined, { timeout: 10000 })
    await waitForVisualReady(page)
    const initial = await page.evaluate(observePage, 'page-v2')
    if (!/^loading[. …]*$/i.test(initial.heading.trim())) return initial
    await page.waitForFunction(() => {
      const heading = document.querySelector('main h1, main h2, h1')?.innerText.trim() || document.title
      return heading && !/^loading[. …]*$/i.test(heading)
    }, undefined, { timeout: 1500 })
    await waitForVisualReady(page, 600)
    return page.evaluate(observePage, 'page-v2')
  })
}

async function waitSurfaceDelta(page, route, baseSurfaces, baseId, actionLabel) {
  const deadline = Date.now() + 850
  do {
    const actual = new URL(page.url())
    if (actual.origin !== start.origin) return { navigated: true }
    if (flowRoute(actual) !== route) {
      const path = schedule(actual.href)
      if (path) pendingLinks.push({ from: baseId, route: path, action: actionLabel })
      return { navigated: true }
    }
    const after = await page.evaluate(observePage, 'page-v2')
    const additions = after.surfaces.filter(surface => !baseSurfaces.some(old =>
      old.role === surface.role && old.label === surface.label))
    if (additions.length) return { additions, after }
    await new Promise(resolve => setTimeout(resolve, 50))
  } while (Date.now() < deadline)
  return { additions: [] }
}

async function observeInteraction(page, route, steps, parentId, seenStates, depth, baseline, reuseCurrent = false, startStep = 0) {
  if (!reuseCurrent && baseline?.storage) {
    await page.evaluate(snapshot => {
      try {
        localStorage.clear()
        for (const [k, v] of snapshot.local) localStorage.setItem(k, v)
        sessionStorage.clear()
        for (const [k, v] of snapshot.session) sessionStorage.setItem(k, v)
      } catch { /* Opaque or restricted storage. */ }
    }, baseline.storage).catch(() => {})
  }
  const before = reuseCurrent && baseline ? { surfaces: baseline.surfaces } : await open(page, route)
  const guardWrites = req => (['GET', 'HEAD', 'OPTIONS'].includes(req.request().method()) ? req.fallback() : req.abort()).catch(() => {})
  await page.route('**/*', guardWrites)
  let capturedFrame = null
  let followups = []
  let surfacesAfterCapture = null
  let signature = null
  try {
    let currentSurfaces = before.surfaces
    for (let i = startStep; i < steps.length; i++) {
      const trigger = steps[i]
      const control = locateTrigger(page, trigger)
      if (await control.count() !== 1) {
        if (i === steps.length - 1 && depth === 1) gaps.push({ route, action: trigger.label, reason: 'Control is missing or ambiguous' })
        return { opened: false }
      }
      await control.click({ timeout: 1500 })
      const delta = await waitSurfaceDelta(page, route, currentSurfaces, parentId, trigger.label)
      if (delta.navigated) return { opened: false }
      if (!delta.additions.length) {
        if (i === steps.length - 1 && depth === 1) gaps.push({ route, action: trigger.label, reason: 'No distinct state appeared after activation' })
        return { opened: false }
      }
      currentSurfaces = delta.after.surfaces
      if (i === steps.length - 1) {
        signature = JSON.stringify(delta.additions)
        if (seenStates.has(signature)) return { opened: true, signature }
        seenStates.add(signature)
        capturedFrame = await capture(page, route, trigger.label, steps, delta.additions)
        connections.push({ from: parentId, to: capturedFrame.id, action: trigger.label, observed: true })
        surfacesAfterCapture = currentSurfaces
        if (depth < maxDepth) {
          const next = await page.evaluate(observePage, 'surface-triggers')
          const uniqueNext = new Map(next.map(item => [item.role + ':' + item.label, item]))
          followups = [...uniqueNext.values()].slice(0, 4)
        }
      }
    }
  } finally {
    await page.unroute('**/*', guardWrites)
  }
  if (capturedFrame && followups.length) {
    for (let f = 0; f < followups.length; f++) {
      const nextTrigger = followups[f]
      const nextSteps = [...steps, nextTrigger]
      const canReuseOpen = f === 0 && surfacesAfterCapture && flowRoute(new URL(page.url())) === route
      try {
        await observeInteraction(
          page, route, nextSteps, capturedFrame.id, seenStates, depth + 1,
          canReuseOpen ? { surfaces: surfacesAfterCapture } : baseline, canReuseOpen, canReuseOpen ? nextSteps.length - 1 : 0,
        )
      } catch { /* Skip secondary triggers that fail to reopen cleanly. */ }
    }
  }
  return { opened: Boolean(signature), signature }
}

if (onlyRoutes?.length) {
  for (const r of onlyRoutes) schedule(r)
} else {
  schedule(start.href)
  for (const seed of seeds) schedule(seed)
}
const runStarted = Date.now()
await mkdir(output, { recursive: true })
if ((await readdir(output)).length) throw Error('Choose an empty output directory')
const browser = await launchBrowser()
try {
  const contextOptions = await timed('session', () => resolveSessionOptions(browser, start, viewport, { bootstrapUrl, storageStatePath }))
  const preparedAudit = await prepareAuditCapture(appRoot)
  const encoderContext = await browser.newContext({ viewport })
  thumbEncoder = await encoderContext.newPage()
  const scans = []
  const shellDedup = createShellDeduplicator(2)

  async function processRoute(route) {
    const routeContext = await captureContext(browser, start.origin, viewport, 1, { ...contextOptions, colorScheme: 'light' })
    try {
      const audit = await createAuditCapture(routeContext, appRoot, preparedAudit)
      const page = await routeContext.newPage()
      const observed = await open(page, route)
      const actual = flowRoute(new URL(page.url()))
      const targetRoute = actual
      if (actual !== route) {
        if (isAuthRoute(actual)) gaps.push({ route, reason: 'Redirected to ' + new URL(page.url()).pathname })
        if (claimedRoutes.has(actual)) return
        if (!scheduled.has(actual)) scheduled.set(actual, scheduled.get(route) ?? scheduled.size)
      }
      if (claimedRoutes.has(targetRoute)) return
      claimedRoutes.add(targetRoute)
      const storage = await page.evaluate(() => ({
        local: Object.entries(localStorage),
        session: Object.entries(sessionStorage),
      })).catch(() => null)
      const baseline = { surfaces: observed.surfaces, surfacesKey: JSON.stringify(observed.surfaces), theme: await readThemeFlags(page), storage }
      const base = await capture(page, targetRoute, observed.heading, [], observed.surfaces, observed.heading)
      frameForRoute.set(targetRoute, base.id)
      if (actual !== route && !isAuthRoute(actual)) frameForRoute.set(route, base.id)
      try {
        const scan = await timed('audit', () => audit(page, base, start.origin))
        if (!scan) throw Error('Page changed during audit')
        scans.push(scan)
      } catch (error) {
        gaps.push({ route: base.route, reason: 'Variables audit: ' + error.message.split('\n')[0] })
      }
      if (themes.length) {
        await timed('sweep', () => captureThemeSweeps(page, { base, route: targetRoute, origin: start.origin, themes, capture, audit, connections, scans }))
      }
      for (const link of observed.links) {
        const path = schedule(link.href)
        if (path && path !== targetRoute && link.label) pendingLinks.push({ from: base.id, route: path, action: link.label })
      }
      const distinct = new Map(observed.triggers.map(trigger => [trigger.role + ':' + trigger.label, trigger]))
      if (distinct.size > triggerLimit) gaps.push({ route: targetRoute, reason: 'Control budget reached', skipped: distinct.size - triggerLimit })
      const seenStates = new Set()
      let atBaseline = await matchesBaseline(page, targetRoute, baseline)
      for (const trigger of [...distinct.values()].slice(0, triggerLimit)) {
        if (shellDedup.shouldSkip(trigger)) continue
        try {
          const result = await timed('probe', () => observeInteraction(page, targetRoute, [trigger], base.id, seenStates, 1, baseline, atBaseline))
          if (result?.signature) shellDedup.record(trigger, targetRoute, result.signature)
          atBaseline = result?.opened ? await tryResetWithEscape(page, targetRoute, baseline) : false
        } catch {
          atBaseline = false
          gaps.push({ route: targetRoute, action: trigger.label, reason: 'Could not reopen the control' })
        }
      }
      if (edgeStates) {
        await timed('sweep', () => captureEdgeStates(page, { base, route: targetRoute, origin: start.origin, open, capture, connections }))
      }
    } catch (error) {
      gaps.push({ route, reason: error.message.split('\n')[0] })
    } finally {
      await routeContext.close()
    }
  }

  let visited = 0
  let seededStatic = Boolean(onlyRoutes?.length)
  while (visited < routeLimit) {
    if (!queue.length && !seededStatic) {
      seededStatic = true
      for (const path of candidates.filter(path => !path.includes('$'))) schedule(path)
    }
    if (!queue.length) break
    const batchSize = Math.min(concurrency, routeLimit - visited, queue.length)
    const batch = queue.splice(0, batchSize)
    visited += batch.length
    await Promise.all(batch.map(route => processRoute(route)))
  }

  if (stateRoute) {
    const stateContext = await captureContext(browser, start.origin, viewport, 1, { ...contextOptions, colorScheme: 'light' })
    try {
      const audit = await createAuditCapture(stateContext, appRoot, preparedAudit)
      const statePage = await stateContext.newPage()
      const address = new URL(stateRoute, start)
      const route = flowRoute(address)
      const base = frameForRoute.get(address.pathname.replace(/\/$/, '') || '/')
      if (address.origin !== start.origin || !base || !address.search || frameForRoute.has(route)) {
        throw Error('Expected a new query state for a mapped page')
      }
      const observed = await open(statePage, route)
      if (flowRoute(new URL(statePage.url())) !== route) throw Error('The requested state did not reopen')
      const frame = await capture(statePage, route, stateLabel, [], observed.surfaces, observed.heading)
      connections.push({ from: base, to: frame.id, action: stateLabel, observed: true })
      frameForRoute.set(route, frame.id)
      try {
        const scan = await timed('audit', () => audit(statePage, frame, start.origin))
        if (!scan) throw Error('Page changed during audit')
        scans.push(scan)
      } catch (error) {
        gaps.push({ route: frame.route, reason: 'Variables audit: ' + error.message.split('\n')[0] })
      }
    } finally {
      await stateContext.close()
    }
  }

  for (const link of pendingLinks) {
    const to = frameForRoute.get(link.route)
    if (to && !connections.some(edge => edge.from === link.from && edge.to === to && edge.action === link.action)) {
      connections.push({ from: link.from, to, action: link.action, observed: false })
    }
  }
  for (const route of queue) gaps.push({ route, reason: 'Route budget reached' })
  let projectName = basename(resolve(appRoot))
  try {
    const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8'))
    if (typeof pkg.name === 'string' && pkg.name.trim()) projectName = pkg.name.trim()
  } catch { /* The mapped project may have no package manifest. */ }
  const capturedPages = new Set(frames.map(frame => frame.route))
  const capturedStatic = topology.staticRoutes.filter(r => capturedPages.has(r.replace(/\/$/, '') || '/')).length
  const coverage = {
    router: topology.router, appRelative: workspace.appRelative,
    staticRoutesTotal: topology.staticRoutes.length, staticRoutesCaptured: capturedStatic,
    dynamicRoutesNeedingSeeds: topology.dynamicRoutes, staticSurfaceFiles: topology.surfaces.length,
    interactiveStatesCaptured: frames.filter(frame => frame.steps.length > 0).length,
    shellControlsDeduplicated: shellDedup.skippedCount,
    timingsMs: timings,
  }
  const orderOf = route => scheduled.get(route) ?? Number.MAX_SAFE_INTEGER
  frames.sort((a, b) => orderOf(a.route) - orderOf(b.route) || a.steps.length - b.steps.length || a.label.localeCompare(b.label))
  scans.sort((a, b) => orderOf(a.page.id) - orderOf(b.page.id))
  await writeAudit(output, scans)
  const map = { projectName, origin: start.origin, viewport, frames, connections, gaps, coverage }
  validateMap(map, { strict: true })
  await writeFile(join(output, 'map.json'), JSON.stringify(map, null, 2))
  await encoderContext.close()
  await timed('previews', () => capturePreviews(browser, output, map, { ...contextOptions, presets, concurrency }))
  timings.total = Date.now() - runStarted
  await writeFile(join(output, 'map.json'), JSON.stringify(map, null, 2))
  console.log('Mapped', frames.length, 'frames and', connections.length, 'connections. Gaps:', gaps.length, 'Timings(ms):', JSON.stringify(timings))
} finally {
  await browser.close()
}
