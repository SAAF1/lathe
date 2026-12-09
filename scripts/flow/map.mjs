// biome-ignore-all lint/style/noExcessiveLinesPerFile: The mapper owns one crawl: warm tabs, base pass, probe pass, streaming writes and deferred previews.
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { basename, resolve, join } from 'node:path'
import { launchBrowser } from './browser-launch.mjs'
import { locateTrigger, observePage, routeTopology } from './discover.mjs'
import { captureContext, captureGuard, unmockedApis } from './capture-context.mjs'
import { coverageLedger } from './coverage-ledger.mjs'
import { capturePreviews, encodeWebpSizes } from './capture-previews.mjs'
import { claimFrameId, frameKey, sha256, stableFrameId } from './frame-id.mjs'
import { atomicWrite } from './json-merge.mjs'
import { validateMap, validateRoute } from './map-validate.mjs'
import { isAuthRoute } from './replay.mjs'
import { flowRoute, withoutRedirectEcho } from './page-state.mjs'
import { createAuditCapture, prepareAuditCapture, writeAudit } from './capture-variables.mjs'
import { captureEdgeStates, captureScenarios, captureThemeSweeps, resolveSessionOptions, signedInSession } from './map-sweeps.mjs'
import { loginWallWarning } from './map-health.mjs'
import { baseScreenIdentity, createCaptureRegistry, matchesBaseline, openedStateIdentity, readThemeFlags, tryResetWithEscape, waitForVisualReady } from './map-probe.mjs'
import { createRouteQueue } from './route-queue.mjs'
import { resolveWebAppRoot } from './setup.mjs'
import { isPendingScaffold, settleInterruptedCapture } from './stream-canvas.mjs'

function parseArgs(argv) {
  const positional = [], seeds = []
  let routeLimit = Number(process.env.INSPECTOR_ROUTE_LIMIT ?? 80)
  let triggerLimit = Number(process.env.INSPECTOR_TRIGGER_LIMIT ?? 24)
  let concurrency = Number(process.env.INSPECTOR_CONCURRENCY ?? 4)
  let maxDepth = Number(process.env.INSPECTOR_MAX_DEPTH ?? 2)
  let bootstrapUrl = null
  let storageStatePath = null
  let presets = null
  let themes = []
  let onlyRoutes = null
  let edgeStates = false
  let stream = false
  let intoCanvas = false
  let pass1Only = false
  let priorityRoutes = []
  let priorityFrames = []
  let data
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const list = () => argv[++i].split(',').map(s => s.trim()).filter(Boolean)
    if (arg === '--route-limit' && argv[i + 1]) routeLimit = Number(argv[++i])
    else if (arg === '--trigger-limit' && argv[i + 1]) triggerLimit = Number(argv[++i])
    else if (arg === '--concurrency' && argv[i + 1]) concurrency = Number(argv[++i])
    else if (arg === '--max-depth' && argv[i + 1]) maxDepth = Number(argv[++i])
    else if (arg === '--bootstrap-url' && argv[i + 1]) bootstrapUrl = argv[++i]
    else if (arg === '--storage-state' && argv[i + 1]) storageStatePath = argv[++i]
    else if (arg === '--presets' && argv[i + 1]) presets = list()
    else if (arg === '--themes' && argv[i + 1]) themes = list()
    else if (arg === '--routes' && argv[i + 1]) onlyRoutes = list()
    else if (arg === '--priority-routes' && argv[i + 1]) priorityRoutes = list()
    else if (arg === '--priority-frames' && argv[i + 1]) priorityFrames = list()
    else if (arg === '--edge-states') edgeStates = true
    else if (arg === '--stream') stream = true
    else if (arg === '--into-canvas') intoCanvas = true
    else if (arg === '--pass1-only') pass1Only = true
    else if (arg === '--seed' && argv[i + 1]) seeds.push(argv[++i])
    else if (arg === '--data' && argv[i + 1]) data = argv[++i]
    else positional.push(arg)
  }
  return {
    positional, seeds, bootstrapUrl, storageStatePath, presets, themes, onlyRoutes, edgeStates, stream, intoCanvas, pass1Only, priorityRoutes, priorityFrames, data,
    routeLimit: Math.max(1, Number.isFinite(routeLimit) ? routeLimit : 80),
    triggerLimit: Math.max(1, Number.isFinite(triggerLimit) ? triggerLimit : 24),
    concurrency: Math.max(1, Math.min(8, Number.isFinite(concurrency) ? concurrency : 4)),
    maxDepth: Math.max(1, Math.min(2, Number.isFinite(maxDepth) ? maxDepth : 2)),
  }
}

const options = parseArgs(process.argv.slice(2))
const { positional, seeds, bootstrapUrl, storageStatePath, presets, themes, onlyRoutes, edgeStates, stream, intoCanvas, pass1Only, routeLimit, triggerLimit, concurrency, maxDepth } = options
const [repo, url, destination, stateRoute, stateLabel] = positional
if (!repo || !url || !destination || Boolean(stateRoute) !== Boolean(stateLabel)) {
  throw Error('Usage: node scripts/flow/map.mjs REPO DISPOSABLE_LOCALHOST_URL OUTPUT_DIRECTORY [STATE_ROUTE STATE_LABEL] [--stream] [--pass1-only] [--concurrency N] [--priority-routes /a,/b] [--data synthetic]')
}
const start = new URL(url)
if (start.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(start.hostname) ||
    start.username || start.password) throw Error('Use a disposable localhost app over HTTP')
if (stateRoute?.startsWith('/')) validateRoute(stateRoute)
for (const route of [...(onlyRoutes ?? []), ...seeds, ...options.priorityRoutes]) if (route.startsWith('/')) validateRoute(route)
const output = resolve(destination)
const viewport = { width: 1440, height: 900 }
// A refusal before this run owns the output still ends the canvas's pending
// "Capturing…" cards, so a stream never waits on a capture that did not start.
async function refuseRun(error) {
  if (stream && intoCanvas) await settleInterruptedCapture(output, 'Capture did not start', { scaffoldOnly: true }).catch(() => {})
  throw error
}
let workspace, topology, guard, session
try {
  workspace = await resolveWebAppRoot(repo)
  topology = await routeTopology(workspace.appRoot)
  // Synthetic data is a private attestation. A refused one stops before any output.
  guard = await captureGuard(workspace.appRoot, start.origin, options.data ? { data: options.data } : {})
  // A flag or the private signIn setting; either is refused here without synthetic data.
  session = await signedInSession(workspace.appRoot, { bootstrapUrl, storageStatePath, data: options.data, guard })
} catch (error) { await refuseRun(error) }
const appRoot = workspace.appRoot
const candidates = topology.routes
const listedPages = new Set(candidates.map(path => path.replace(/\/$/, '') || '/'))
const routes = createRouteQueue()
const frames = []
const connections = []
const gaps = topology.dynamicRoutes.map(route => ({ route, reason: 'A concrete example URL is needed' }))
const frameForRoute = new Map()
// Routes whose screen repeats one already captured (same page content, or a
// fallback page), resolved to that screen's frame when links are joined.
const duplicateRoutes = new Map()
// Scheduled routes that landed on a sign-in route, for the login-wall health check.
const authLandings = new Map()
let healthWarning = null
const baseScreens = createCaptureRegistry()
const openedStates = createCaptureRegistry()
const claimedRoutes = new Set()
const pendingLinks = []
const takenIds = new Set()
const frameIds = new Set()
// Stream mode: one placeholder per scheduled route, flipped to a captured frame or a gap.
const placeholders = new Map()
// Default-scenario base pictures (in memory) and the base routes that requested each API path.
const baseShots = new Map()
const apiRoutes = new Map()
const sharedApiPaths = () => [...apiRoutes].filter(([, owners]) => owners.size > 1).map(([path]) => path)

const allowedRoutes = onlyRoutes?.length ? new Set(onlyRoutes.map(r => flowRoute(new URL(r, start)))) : null

// `defer` marks a static route guess, visited only after every linked route.
function schedule(targetUrl, exact = false, defer = false) {
  const address = new URL(targetUrl, start)
  if (address.origin !== start.origin || address.username || address.password ||
      /\/(?:api|logout|sign-out|delete|remove|reject|submit|purchase)(?:[\/_-]|$)/i.test(address.pathname) ||
      (/\/(?:approve|checkout|confirm)(?:[\/_-]|$)/i.test(address.pathname) && !listedPages.has(address.pathname.replace(/\/$/, '') || '/')) ||
      /\.[a-z\d]{2,6}$/i.test(address.pathname)) return null
  const route = flowRoute(address)
  if (address.hash && !route.endsWith(address.hash)) return null
  if (allowedRoutes && !allowedRoutes.has(route)) return null
  const added = routes.add(route, { exact, defer })
  if (added === 'collapsed') return null
  if (added === 'added' && stream) {
    const key = frameKey({ route })
    placeholders.set(route, { id: stableFrameId(key), frameKey: key, route, label: route, steps: [], checkpoint: [], status: 'pending' })
    writeMapSoon()
  }
  return route
}

function settlePlaceholder(route, reason) {
  const placeholder = placeholders.get(route)
  if (!placeholder || placeholder.status !== 'pending') return
  if (reason) Object.assign(placeholder, { status: 'gap', gapReason: reason })
  else placeholders.delete(route)
  writeMapSoon()
}

const timings = { session: 0, open: 0, probe: 0, sweep: 0, screenshot: 0, audit: 0, previews: 0 }
const timed = async (key, fn) => { const t = Date.now(); try { return await fn() } finally { timings[key] += Date.now() - t } }
let thumbEncoder = null

// One crisp 1x desktop screenshot becomes the 1440px WebP and the 640px thumb.
async function writeFrameImages(id, png) {
  try {
    const [desktop, thumb] = (await encodeWebpSizes(thumbEncoder, png, [
      { maxWidth: viewport.width, quality: .94 }, { maxWidth: 640, quality: .84 },
    ])).map(encoded => Buffer.from(encoded, 'base64'))
    await Promise.all([atomicWrite(join(output, id + '-desktop.webp'), desktop), atomicWrite(join(output, id + '-thumb.webp'), thumb)])
    return { image: id + '-desktop.webp', thumb: id + '-thumb.webp', imageHash: sha256(desktop), thumbHash: sha256(thumb) }
  } catch {
    // Keep a verified picture when the encoder page is unavailable.
    await atomicWrite(join(output, id + '.png'), png)
    return { image: id + '.png', imageHash: sha256(png) }
  }
}

async function capture(page, route, label, steps = [], checkpoint = [], heading, extra = {}) {
  const { png: shot, ...fields } = extra
  const cleanSteps = steps.map(step => ({ ...step }))
  const key = frameKey({ scenario: fields.scenario, route, steps: cleanSteps, theme: fields.theme, state: fields.edgeState })
  // A retried probe (after a tab crash) reuses the screen it already captured.
  const existing = frames.find(frame => frame.frameKey === key)
  if (existing) return existing
  const png = shot ?? await timed('screenshot', () => page.screenshot({ animations: 'disabled', timeout: 5000 }))
  const id = claimFrameId(key, takenIds)
  const files = await timed('screenshot', () => writeFrameImages(id, png))
  if (!cleanSteps.length && !fields.theme && !fields.edgeState && !fields.scenario) baseShots.set(id, sha256(png))
  const frame = { id, frameKey: key, route, label, steps: cleanSteps, checkpoint, checkpointVersion: 2, heading, status: 'captured', ...files, ...fields }
  frames.push(frame)
  frameIds.add(id)
  writeMapSoon()
  return frame
}

let warmed = false
async function open(page, route) {
  return timed('open', async () => {
    const target = new URL(route, start)
    const current = new URL(page.url())
    if (current.origin === target.origin && current.pathname === target.pathname &&
        current.search === target.search && current.hash !== target.hash) {
      await page.goto('about:blank')
    }
    const navTimeout = warmed ? 12000 : 25000
    const bodyTimeout = warmed ? 10000 : 25000
    const response = await page.goto(target.href, { timeout: navTimeout, waitUntil: 'domcontentloaded' })
    if (response && !response.ok()) throw Error('HTTP ' + response.status())
    if (new URL(page.url()).origin !== start.origin) throw Error('Left the mapped app')
    await page.waitForFunction(() => Boolean(document.body.innerText.trim()), undefined, { timeout: bodyTimeout })
    warmed = true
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

async function observeInteraction(page, { route, steps, parentId, seenStates, depth, baseline, routeSurfaces, reuseCurrent = false, startStep = 0 }) {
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
        // A deeper step must open something the base page does not already show:
        // closing a menu can un-hide the page's own surfaces.
        const additions = depth > 1 ? delta.additions.filter(surface => !routeSurfaces.some(old =>
          old.role === surface.role && old.label === surface.label)) : delta.additions
        if (!additions.length) return { opened: false }
        signature = JSON.stringify(additions)
        if (seenStates.has(signature)) return { opened: true, signature }
        seenStates.add(signature)
        const identity = await openedStateIdentity(page, trigger, additions)
        // Checked and reserved in one synchronous step, before the screenshot.
        if (identity && openedStates.claim(identity, route)) {
          writeMapSoon()
          return { opened: true, signature }
        }
        try { capturedFrame = await capture(page, route, trigger.label, steps, additions) } catch (error) {
          if (identity) openedStates.release(identity)
          throw error
        }
        if (identity) openedStates.settle(identity, capturedFrame)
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
        await observeInteraction(page, { route, steps: nextSteps, parentId: capturedFrame.id, seenStates, depth: depth + 1,
          baseline: canReuseOpen ? { surfaces: surfacesAfterCapture } : baseline, routeSurfaces,
          reuseCurrent: canReuseOpen, startStep: canReuseOpen ? nextSteps.length - 1 : 0 })
      } catch { /* Skip secondary triggers that fail to reopen cleanly. */ }
    }
  }
  return { opened: Boolean(signature), signature }
}

// Batched atomic map.json writes while streaming into an open canvas.
let writeTimer = null
let writing = Promise.resolve()
let capturing = stream
let outputReady = false
function writeMapSoon() {
  if (!stream || !outputReady || writeTimer) return
  writeTimer = setTimeout(() => { writeTimer = null; void writeMap().catch(() => {}) }, 200)
}
function writeMap(extra = {}) {
  const snapshot = currentMap(extra)
  writing = writing.catch(() => {}).then(() => atomicWrite(join(output, 'map.json'), JSON.stringify(snapshot, null, 2)))
  return writing
}
let projectName = basename(resolve(appRoot))
let coverage = {}
let ledger = null
function currentMap(extra) {
  const orderOf = route => routes.orderOf(route)
  const pending = [...placeholders.values()].filter(item => !frameIds.has(item.id))
  const listed = [...frames, ...pending]
    .sort((a, b) => orderOf(a.route) - orderOf(b.route) || a.steps.length - b.steps.length || a.label.localeCompare(b.label))
  return { projectName, origin: start.origin, viewport, frames: listed, connections, gaps, coverage, ...(ledger ? { coverageLedger: ledger } : {}),
    ...(guard ? { stillMissing: { unmockedApis: unmockedApis(guard) } } : {}), ...(healthWarning ? { healthWarning } : {}), ...(stream ? { capturing } : {}), ...extra }
}

function refreshPriority() {
  const visible = options.priorityFrames.map(id => [...placeholders.values(), ...frames].find(frame => frame.id === id)?.route).filter(Boolean)
  routes.setPriority({ viewport: visible, core: options.priorityRoutes.map(route => flowRoute(new URL(route, start))) })
}
// A canvas or agent may name the screens in view while a stream is running.
async function readPriorityFile() {
  const saved = await readFile(join(output, 'capture-priority.json'), 'utf8').then(JSON.parse).catch(() => null)
  if (!saved) return
  if (Array.isArray(saved.frames)) options.priorityFrames = saved.frames.filter(id => typeof id === 'string')
  if (Array.isArray(saved.routes)) options.priorityRoutes = saved.routes.filter(route => typeof route === 'string' && route.startsWith('/'))
  refreshPriority()
}

if (onlyRoutes?.length) {
  for (const r of onlyRoutes) schedule(r, true)
} else {
  schedule(start.href, true)
  for (const seed of seeds) schedule(seed, true)
  for (const route of options.priorityRoutes) schedule(route, true)
  // Stream mode lists static guesses as pending cards now, but visits them after linked routes, as below.
  if (stream) for (const path of candidates.filter(path => !path.includes('$'))) schedule(path, false, true)
}
refreshPriority()
const runStarted = Date.now()
// Refuse a non-empty folder on plain batch runs. Under --stream --into-canvas,
// canvas files (helper pairing, sketches, edits, locks) may sit beside a pending
// scaffold that this run fills; only an earlier capture is refused.
async function checkOutputDirectory() {
  await mkdir(output, { recursive: true })
  const entries = await readdir(output)
  if (!(stream && intoCanvas)) {
    if (entries.length) throw Error('Choose an empty output directory')
    return
  }
  const earlier = entries.find(name => /^frame-/.test(name) || /^component-previews/.test(name) || ['audit.json', 'previews.json'].includes(name))
  if (earlier) throw Error('Choose an output directory without an earlier capture (found ' + earlier + ')')
  if (!entries.includes('map.json')) return
  const prior = await readFile(join(output, 'map.json'), 'utf8').then(JSON.parse).catch(() => null)
  if (!isPendingScaffold(prior)) throw Error('Choose an output directory without an earlier capture (found map.json)')
}
try { await checkOutputDirectory() } catch (error) { await refuseRun(error) }
outputReady = true
try {
  const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8'))
  if (typeof pkg.name === 'string' && pkg.name.trim()) projectName = pkg.name.trim()
} catch { /* The mapped project may have no package manifest. */ }
let browser
try {
  if (stream) await writeMap()
  browser = await launchBrowser()
  const contextOptions = await timed('session', () => resolveSessionOptions(browser, start, viewport, { ...session, guard }))
  const freshContext = () => captureContext(browser, start.origin, viewport, 1, { ...contextOptions, colorScheme: 'light' })
  const initialStorage = contextOptions.storageState?.origins?.find(entry => entry.origin === start.origin)?.localStorage ?? []
  const preparedAudit = await prepareAuditCapture(appRoot)
  const encoderContext = await browser.newContext({ viewport })
  thumbEncoder = await encoderContext.newPage()
  const scans = []
  const probeTargets = []

  // Warm tabs: one reused context per worker, recycled periodically or after a crash.
  async function openTab(tab = {}) {
    await tab.context?.close().catch(() => {})
    const context = await freshContext()
    const audit = await createAuditCapture(context, appRoot, preparedAudit)
    const page = await context.newPage()
    Object.assign(tab, { context, audit, page, uses: 0, crashed: false })
    page.on('crash', () => { if (tab.page === page) tab.crashed = true })
    return tab
  }
  const brokenTab = error => /Target (?:page, context or browser )?(?:has been )?closed|crash/i.test(error?.message ?? '')
  async function withTab(tab, work) {
    if (tab.crashed || tab.uses >= 75) await openTab(tab)
    tab.uses++
    try { return await work(tab) } catch (error) {
      if (!tab.crashed && !brokenTab(error)) throw error
      await openTab(tab)
      return work(tab)
    }
  }
  // Each base visit starts from the session's saved storage, as a fresh context would.
  async function resetStorage(page) {
    if (new URL(page.url()).origin !== start.origin) return
    await page.evaluate(entries => {
      try {
        localStorage.clear()
        sessionStorage.clear()
        for (const { name, value } of entries) localStorage.setItem(name, value)
      } catch { /* Opaque or restricted storage. */ }
    }, initialStorage).catch(() => {})
  }
  async function openVerified(page, route) {
    try { return await open(page, route) } catch (error) {
      if (/^HTTP \d|Left the mapped app/.test(error.message)) throw error
      // Same-tab reload: a warm tab can carry a stuck SPA transition.
      await page.goto('about:blank').catch(() => {})
      return open(page, route)
    }
  }

  async function captureBase(tab, route) {
    const { page, audit } = tab
    await resetStorage(page)
    const requested = new Set()
    const noteApi = request => {
      const address = new URL(request.url())
      if (address.origin === start.origin && ['fetch', 'xhr'].includes(request.resourceType())) requested.add(address.pathname)
    }
    page.on('request', noteApi)
    let observed
    try { observed = await openVerified(page, route) } finally { page.off('request', noteApi) }
    const landed = withoutRedirectEcho(new URL(page.url()), route)
    const actual = flowRoute(landed)
    const targetRoute = actual
    if (isAuthRoute(actual)) authLandings.set(route, landed.pathname)
    if (actual !== route) {
      const auth = isAuthRoute(actual)
      if (auth) gaps.push({ route, reason: 'Redirected to ' + landed.pathname })
      // Drop non-auth redirect placeholders so the destination card stands cleanly on its own.
      settlePlaceholder(route, auth ? 'Redirected to ' + actual : null)
      if (claimedRoutes.has(actual)) return
      routes.alias(actual, route)
    }
    if (claimedRoutes.has(targetRoute)) return
    claimedRoutes.add(targetRoute)
    // A route showing exactly the content of a screen already captured (an SPA
    // fallback, a repeated sign-in wall) adds no card and no probes. Re-check
    // briefly first so slow-loading pages sharing a shell/sidebar are not dropped.
    let screenIdentity = await baseScreenIdentity(page)
    if (screenIdentity && baseScreens.has(screenIdentity)) {
      const deadline = Date.now() + 3000
      while (Date.now() < deadline && screenIdentity && baseScreens.has(screenIdentity)) {
        await new Promise(resolve => setTimeout(resolve, 150))
        screenIdentity = await baseScreenIdentity(page)
      }
      if (!screenIdentity || !baseScreens.has(screenIdentity)) observed = await page.evaluate(observePage)
    }
    const sameScreen = screenIdentity && baseScreens.claim(screenIdentity, targetRoute)
    if (sameScreen) {
      duplicateRoutes.set(targetRoute, sameScreen)
      if (actual !== route && !isAuthRoute(actual)) duplicateRoutes.set(route, sameScreen)
      gaps.push({ route: targetRoute, reason: 'Same screen as ' + sameScreen.route })
      settlePlaceholder(targetRoute)
      writeMapSoon()
      return
    }
    for (const path of requested) apiRoutes.set(path, (apiRoutes.get(path) ?? new Set()).add(targetRoute))
    const storage = await page.evaluate(() => ({
      local: Object.entries(localStorage),
      session: Object.entries(sessionStorage),
    })).catch(() => null)
    const baseline = { surfaces: observed.surfaces, surfacesKey: JSON.stringify(observed.surfaces), theme: await readThemeFlags(page), storage }
    let base
    try { base = await capture(page, targetRoute, observed.heading, [], observed.surfaces, observed.heading) } catch (error) {
      if (screenIdentity) baseScreens.release(screenIdentity)
      throw error
    }
    if (screenIdentity) baseScreens.settle(screenIdentity, base)
    settlePlaceholder(targetRoute)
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
    // <main> only orders controls before the budget cut; shell controls still get probed when they fit.
    const ordered = [...distinct.values()].sort((a, b) => Number(b.inMain) - Number(a.inMain))
    probeTargets.push({ route: targetRoute, base, baseline, triggers: ordered.slice(0, triggerLimit) })
  }

  // Probing runs after every known base screen is on disk, so later screens never wait behind Screen 1's clicks.
  async function probeRoute(tab, { route, base, baseline, triggers }) {
    const { page } = tab
    await resetStorage(page)
    try {
      await openVerified(page, route)
      const seenStates = new Set()
      let atBaseline = await matchesBaseline(page, route, baseline)
      for (const trigger of triggers) {
        try {
          const result = await timed('probe', () => observeInteraction(page, { route, steps: [trigger], parentId: base.id, seenStates, depth: 1,
            baseline, routeSurfaces: baseline.surfaces, reuseCurrent: atBaseline }))
          atBaseline = result?.opened ? await tryResetWithEscape(page, route, baseline) : false
        } catch (error) {
          if (brokenTab(error)) throw error
          atBaseline = false
          gaps.push({ route, action: trigger.label, reason: 'Could not reopen the control' })
        }
      }
    } finally {
      // Probed clicks can set cookies, storage, IndexedDB or in-memory mock writes.
      // A fresh context drops them all before the tab moves to another route.
      await openTab(tab)
    }
    if (edgeStates) {
      await timed('sweep', () => captureEdgeStates({ newContext: freshContext, base, route, open, capture, connections,
        sharedPaths: sharedApiPaths(), isAuthRoute, flowRoute }))
    }
  }

  let visited = 0
  let seededStatic = Boolean(onlyRoutes?.length) || stream
  const tabs = []
  async function runPool(nextTask, runTask) {
    let active = 0
    let wake = null
    const settle = () => { wake?.(); wake = null }
    async function worker(tab) {
      for (;;) {
        const task = await nextTask(() => active)
        if (task === null) {
          if (!active) return settle()
          await new Promise(resolve => { const prior = wake; wake = () => { prior?.(); resolve() } })
          continue
        }
        active++
        try { await withTab(tab, current => runTask(current, task)) } catch (error) {
          // A tab that fails again after a fresh restart loses only this task.
          const route = typeof task === 'string' ? task : task.route
          gaps.push({ route, reason: 'Browser tab failed: ' + error.message.split('\n')[0] })
          settlePlaceholder(route, 'Browser tab failed')
          await openTab(tab).catch(() => {})
        } finally { active--; settle() }
      }
    }
    while (tabs.length < concurrency) tabs.push(await openTab())
    await Promise.all(tabs.map(worker))
  }
  const nextBase = async activeCount => {
    if (stream) await readPriorityFile()
    if (visited >= routeLimit) return null
    if (!routes.size && !seededStatic && !activeCount()) {
      seededStatic = true
      for (const path of candidates.filter(path => !path.includes('$'))) schedule(path)
    }
    // Static guesses wait while running pages may still link to real routes.
    const route = routes.take({ deferred: !activeCount() })
    if (route) visited++
    return route
  }
  const runBase = (tab, route) => captureBase(tab, route).catch(error => {
    if (brokenTab(error)) throw error
    gaps.push({ route, reason: error.message.split('\n')[0] })
    settlePlaceholder(route, error.message.split('\n')[0])
  })
  // Warm the dev server on route 1 alone so cold bundling finishes once before parallel tabs fan out.
  const firstRoute = await nextBase(() => 0)
  if (firstRoute !== null) {
    tabs.push(await openTab())
    try { await withTab(tabs[0], tab => runBase(tab, firstRoute)) } catch (error) {
      gaps.push({ route: firstRoute, reason: 'Browser tab failed: ' + error.message.split('\n')[0] })
      settlePlaceholder(firstRoute, 'Browser tab failed')
      await openTab(tabs[0]).catch(() => {})
    }
  }
  // Base routes first; probes may discover more routes, which get their base pass next.
  do {
    await runPool(nextBase, runBase)
    const batch = probeTargets.splice(0)
    if (!batch.length) break
    await runPool(async () => batch.shift() ?? null, (tab, target) => probeRoute(tab, target).catch(error => {
      if (brokenTab(error)) throw error
      gaps.push({ route: target.route, reason: 'Probe: ' + error.message.split('\n')[0] })
    }))
  } while (routes.size && visited < routeLimit)
  await Promise.all(tabs.map(tab => tab.context.close().catch(() => {})))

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

  if (guard && Object.keys(guard.scenarios).length) {
    const bases = frames.filter(frame => !frame.steps.length && !frame.theme && !frame.edgeState && !frame.scenario && baseShots.has(frame.id))
    await timed('sweep', () => captureScenarios({ scenarios: guard.scenarios, newContext: freshContext, bases, baseShots, open, capture, connections, flowRoute, sha256 }))
  }

  for (const link of pendingLinks) {
    const to = frameForRoute.get(link.route) ?? duplicateRoutes.get(link.route)?.frame?.id
    if (to && !connections.some(edge => edge.from === link.from && edge.to === to && edge.action === link.action)) {
      connections.push({ from: link.from, to, action: link.action, observed: false })
    }
  }
  for (const route of routes.remaining()) {
    gaps.push({ route, reason: 'Route budget reached' })
    settlePlaceholder(route, 'Route budget reached')
  }
  for (const route of placeholders.keys()) settlePlaceholder(route, 'Not captured')
  gaps.push(...routes.collapsedGaps())
  const capturedPages = new Set(frames.map(frame => frame.route))
  const capturedStatic = topology.staticRoutes.filter(r => capturedPages.has(r.replace(/\/$/, '') || '/')).length
  coverage = {
    router: topology.router, appRelative: workspace.appRelative,
    staticRoutesTotal: topology.staticRoutes.length, staticRoutesCaptured: capturedStatic,
    dynamicRoutesNeedingSeeds: topology.dynamicRoutes, staticSurfaceFiles: topology.surfaces.length,
    interactiveStatesCaptured: frames.filter(frame => frame.steps.length > 0).length,
    duplicateStatesSkipped: openedStates.duplicates,
    duplicateScreensSkipped: baseScreens.duplicates,
    timingsMs: timings,
  }
  ledger = coverageLedger({ topology, frames, unmockedApis: unmockedApis(guard) })
  healthWarning = loginWallWarning({ visited, authLandings, duplicateRoutes })
  if (healthWarning) console.log('Warning: ' + healthWarning + '. Run npm run open -- <repo> --check to see what to set.')
  const orderOf = route => routes.orderOf(route)
  scans.sort((a, b) => orderOf(a.page.id) - orderOf(b.page.id))
  await writeAudit(output, scans)
  clearTimeout(writeTimer)
  writeTimer = null
  const map = currentMap({})
  validateMap(map, { strict: true })
  capturing = stream && !pass1Only
  await writeMap()
  await encoderContext.close()
  if (!pass1Only) {
    // Pass 2: 2x desktop, hug, component photos, then authentic tablet and phone loads.
    // 2x pages are heavier than warm 1x tabs; keep the earlier default of 2 unless asked.
    const previewConcurrency = process.argv.includes('--concurrency') || process.env.INSPECTOR_CONCURRENCY ? concurrency : 2
    await timed('previews', () => capturePreviews(browser, output, map, { ...contextOptions, presets, concurrency: previewConcurrency, priorityFrames: options.priorityFrames }))
    // Pass 2 re-encodes the 1x desktop picture and thumb from its 2x shot; keep the content hashes true.
    for (let i = 0; i < frames.length; i += 16) {
      await Promise.all(frames.slice(i, i + 16).map(async frame => {
        const [image, thumb] = await Promise.all([frame.image, frame.thumb].map(file => file && readFile(join(output, file)).catch(() => null)))
        if (image) frame.imageHash = sha256(image)
        if (thumb) frame.thumbHash = sha256(thumb)
      }))
    }
  }
  timings.total = Date.now() - runStarted
  // Pass 2 may have met more unmocked API calls.
  ledger = coverageLedger({ topology, frames, unmockedApis: unmockedApis(guard) })
  capturing = false
  await writeMap()
  console.log('Mapped', frames.length, 'frames and', connections.length, 'connections. Gaps:', gaps.length, 'Timings(ms):', JSON.stringify(timings))
} finally {
  clearTimeout(writeTimer)
  if (capturing) {
    // A failed run still ends: cards still waiting become visible gaps.
    capturing = false
    for (const placeholder of placeholders.values()) {
      if (placeholder.status === 'pending') Object.assign(placeholder, { status: 'gap', gapReason: 'Capture stopped before this screen' })
    }
    await writeMap().catch(() => {})
  }
  clearTimeout(writeTimer)
  await browser?.close()
}
