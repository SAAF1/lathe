// biome-ignore-all lint/style/noExcessiveLinesPerFile: This entry point owns both HTTP routing and the Vite host lifecycle.
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, watch } from 'node:fs'
import { createReviewApi, readJsonBody, reply } from './review-api.mjs'
import { createComponentPreviews } from './design-system-previews.mjs'
import { componentSheetSource } from './kitchen-sink.mjs'
import { sketchAssetStore, sketchStore } from './sketch-store.mjs'
import { claudeHookStatus, voiceFeedbackStartupLine } from './prompt-dropbox.mjs'
import { startPromptWatcher } from './prompt-watcher.mjs'
import { queueVariantCapture } from './variant-capture-queue.mjs'
import { createServer } from 'node:http'
import { readFile, realpath } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { serveWorkspaceAsset, servePreviewAsset } from './workspace-assets.mjs'
import { canvasRecordedFlows, recordedTestsPath, serveCanvasRecording, serveRecordedTestAsset } from './recorded-test-assets.mjs'
import { flowPath, innerOpenShadow, innerPublicOrigin } from './flow-path.mjs'

import { handleVariantInspector, variantJournal } from './variant-journal.mjs'
import { validateMap } from './map-validate.mjs'
import { recaptureFrame } from './recapture-frame.mjs'
import { streamFrameEvents } from './frame-events.mjs'
import { SERVICE_WORKER_BYPASS } from './http-passthrough.mjs'
import { forwardedPaths, withoutViteProxy } from './proxy-paths.mjs'
import { captureDataSettings, privateRepoState } from './repo-config.mjs'
import { readSavedSignIn } from './saved-sign-in.mjs'
import { canvasActivity, activityFile } from './canvas-activity.mjs'
import { canvasHelper } from './canvas-helper.mjs'
import { variantCatalogs } from './variant-catalogs.mjs'
import { canvasProject, canvasVariants, invalidateCanvasCatalog, linkedCanvas } from './canvas.mjs'
import { readBuiltAsset, savedPreviewFrames, types } from './canvas-preview.mjs'

const args = process.argv.slice(2)
// An optional loopback Storybook supplies story previews for Design System Sheet components.
const storybookFlag = args.indexOf('--storybook')
const storybookUrl = storybookFlag >= 0 ? args.splice(storybookFlag, 2)[1] : JSON.parse(process.env.INSPECTOR_STORYBOOK_URLS || 'null') || process.env.INSPECTOR_STORYBOOK_URL || null
const proxyMode = args[0] === '--proxy'
const sourceMode = args[0] === '--source'
const journeyMode = args[0] === '--journey'
const suiteMode = args[0] === '--suite'
const recordedMode = journeyMode || suiteMode
const [builtApp, port, mapDirectory, compareFlag, otherPort, ...extra] = args.slice(proxyMode || sourceMode || recordedMode ? 1 : 0)
if (!builtApp || !/^\d+$/.test(port ?? '') || (recordedMode && mapDirectory) || (storybookFlag >= 0 && !storybookUrl)) {
  throw Error('Usage: node scripts/flow/serve.mjs [--source] APP_DIRECTORY PORT [MAP_DIRECTORY] [--storybook URL] or --journey|--suite DIRECTORY PORT')
}
const comparison = compareFlag && {
  role: compareFlag === '--original-port' ? 'proposal' : 'original',
  otherOrigin: 'http://127.0.0.1:' + otherPort,
}
if (comparison && (!['--original-port', '--proposal-port'].includes(compareFlag) || !mapDirectory ||
    !/^\d+$/.test(otherPort ?? '') || Number(otherPort) < 1 || Number(otherPort) > 65535 ||
    Number(port) === Number(otherPort) || extra.length)) {
  throw Error('Expected MAP_DIRECTORY followed by --proposal-port PORT or --original-port PORT.')
}
const proxyOrigin = proxyMode ? new URL(process.env.INSPECTOR_PROXY_URL) : null
if (proxyMode && (!process.env.INSPECTOR_CANVAS_HELPER_STATE || !process.env.INSPECTOR_HELPER_PORT ||
    proxyOrigin.protocol !== 'http:' || proxyOrigin.port !== port || !process.env.INSPECTOR_UPSTREAM_PORT))
  throw Error('Use npm run open to start a paired Proxy-Canvas with its configured public and upstream ports.')
const upstreamPort = proxyMode && Number(process.env.INSPECTOR_UPSTREAM_PORT)
const helperOptions = {
  helperPort: Number(process.env.INSPECTOR_HELPER_PORT || 5188),
  // Guardrail: see docs/decisions/ai-on-by-default.md
  noAi: process.env.INSPECTOR_NO_AI === '1',
  allowDirectWrite: process.env.INSPECTOR_ALLOW_DIRECT_WRITE === '1',
}
const appRoot = resolve(builtApp)
const mapRoot = recordedMode ? null : mapDirectory ? resolve(mapDirectory) : await linkedCanvas(appRoot)
const durableCanvas = !recordedMode && await canvasProject(mapRoot)
if (proxyMode && !durableCanvas) throw Error('Proxy-Canvas requires an initialized canvas')
const sourceProjectId = (sourceMode || proxyMode) && createHash('sha256').update(await realpath(appRoot)).digest('hex')
const canvasId = mapRoot && createHash('sha256').update(mapRoot).digest('hex')
let warnedLegacyRoutes = false
const previewOriginSession = randomUUID()
const activityListeners = new Set()
const reviewUpdateListeners = new Set()
function refreshOpenCanvases() {
  for (const notify of activityListeners) notify()
}
function notifyReviewUpdated() {
  for (const notify of reviewUpdateListeners) notify()
}
const queueCapture = durableCanvas && process.env.INSPECTOR_SKIP_CAPTURE !== '1' && queueVariantCapture(mapRoot, refreshOpenCanvases)
const mergeSavedFrames = durableCanvas && savedPreviewFrames(mapRoot, id => {
  if (queueCapture) queueCapture(id, 'edit')
  refreshOpenCanvases()
})
let seenVariants
function queueNewVariantPreviews(variants) {
  if (!queueCapture) return
  if (!seenVariants) {
    seenVariants = new Set(variants.map(item => item.id))
    return
  }
  for (const item of variants) {
    // Gathered screens reuse map photos and have no preview to capture.
    if (!seenVariants.has(item.id) && !item.snapshot && !item.sourceFrame) queueCapture(item.id, 'publish')
    seenVariants.add(item.id)
  }
}
const editor = durableCanvas && comparison?.role !== 'proposal' && (await canvasHelper(mapRoot, appRoot, 'http://127.0.0.1:' + (upstreamPort || port), process.env.INSPECTOR_CANVAS_HELPER_STATE, helperOptions) || variantJournal(mapRoot, 'original', {
  seed: 'inspector-state.json', catalogs: variantCatalogs(mapRoot, { canvas: mapRoot, sourceRoot: appRoot }), sourceRoot: sourceMode ? appRoot : undefined,
}))

const sketches = editor && sketchStore(mapRoot)
const sketchAssets = editor && sketchAssetStore(mapRoot)
let variantsWatcher
let reviewCatalog
let knownOwners = new Set()
function reviewRows() {
  if (!variantsWatcher) return canvasVariants(mapRoot)
  if (!reviewCatalog) {
    const read = canvasVariants(mapRoot).then(rows => {
      if (reviewCatalog === read) knownOwners = new Set(rows.map(row => row.id.split('~')[0]))
      return rows.map(({ id, anchor, section }) => ({ id, anchor, section }))
    }).catch(error => {
      if (reviewCatalog === read) reviewCatalog = null
      throw error
    })
    reviewCatalog = read
  }
  return reviewCatalog
}
// Set once the --source Vite server knows the project's component matrix.
let matrixSpec = null
const reviewApi = durableCanvas && comparison?.role !== 'proposal' && createReviewApi(mapRoot, reviewRows, appRoot, {
  attachPreviews: createComponentPreviews({ appRoot, storybookUrl, specimenSpec: () => matrixSpec,
    componentSheet: componentSheetSource({ appRoot, componentsUrl: process.env.INSPECTOR_COMPONENTS_URL || null, upstreamPort }) }),
})
if (reviewApi) {
  watchVariants()
  // The first map and review requests share the canonical manifests. Prepare
  // the small membership index once, before advertising the listening server.
  await reviewRows().catch(() => {})
  if (editor && process.env.INSPECTOR_SKIP_PROMPT_WATCH !== '1') {
    const allowAi = !helperOptions.noAi
    const temporary = process.env.INSPECTOR_TEMPORARY_CANVAS === '1'
    startPromptWatcher({
      canvasDir: mapRoot,
      appRoot,
      allowAi,
      onUpdated: notifyReviewUpdated,
    })
    void claudeHookStatus().then(status => {
      console.error(voiceFeedbackStartupLine({ status, allowAi, temporary }))
    }).catch(() => {})
  }
}

async function comparisonForOriginal(origin) {
  try {
    const link = JSON.parse(await readFile(join(mapRoot, 'proposal-preview.json'), 'utf8'))
    const other = new URL(link.proposalOrigin)
    if (link.originalOrigin === origin && other.origin !== origin && link.proposalOrigin === other.origin &&
        other.protocol === 'http:' && other.hostname === '127.0.0.1' && other.port) {
      return { role: 'original', otherOrigin: other.origin, context: link.context }
    }
  } catch { /* No active proposal in this map. */ }
  return null
}

// Hash the same ordered rows on the map and stream paths without retaining a
// second complete serialized catalog. JSON strings escape literal newlines.
function activityVersion(variants, activity) {
  const hash = createHash('sha256').update(previewOriginSession)
  for (const row of variants) hash.update(JSON.stringify(row)).update('\n')
  hash.update('\0')
  for (const row of activity) hash.update(JSON.stringify(row)).update('\n')
  return hash.digest('hex')
}

function watchVariants() {
  if (variantsWatcher || !durableCanvas) return
  variantsWatcher = watch(join(mapRoot, 'variants'), { recursive: true }, (event, name) => {
    if (name) {
      const match = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})(?:[/\\]frame\.json)?$/.exec(name)
      if (!match) return
      const owner = match[1]
      if (name === owner) {
        const entry = lstatSync(join(mapRoot, 'variants', owner), { throwIfNoEntry: false })
        if (entry?.isDirectory()) {
          if (event !== 'rename' && knownOwners.has(owner)) return
          knownOwners.add(owner)
        } else if (!knownOwners.delete(owner)) return
      }
      invalidateCanvasCatalog(mapRoot, owner)
    } else invalidateCanvasCatalog(mapRoot)
    reviewCatalog = null
    refreshOpenCanvases()
  })
  variantsWatcher.on('error', () => {
    variantsWatcher.close()
    variantsWatcher = null
    reviewCatalog = null
    invalidateCanvasCatalog(mapRoot)
    refreshOpenCanvases()
  })
}

function streamProposalLink(origin, response, deferOrigins, knownVersion) {
  const watcher = watch(mapRoot, (_, name) => {
    if (!name || name === 'proposal-preview.json') void publish()
    // A single-screen recapture rewrites previews.json; gathered screens show those photos.
    if (!name || name === 'map.json' || name === 'previews.json' || name === activityFile || name === activityFile + '-journal') scheduleActivity()
  })
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  let revision = 0
  async function publish() {
    const current = ++revision
    const comparison = await comparisonForOriginal(origin)
    if (current === revision && !response.destroyed) response.write('data: ' + JSON.stringify(comparison) + '\n\n')
  }
  let activityRevision = 0
  let activityTimer
  let firstCatalog = true
  async function publishActivity(sendOrigins = false) {
    const current = ++activityRevision
    try {
      const map = JSON.parse(await readFile(join(mapRoot, 'map.json'), 'utf8'))
      const useOnDemand = mergeSavedFrames && await mergeSavedFrames(map, deferOrigins)
      if (current !== activityRevision || response.destroyed) return
      const variants = map.variants ?? []
      if (deferOrigins !== 'probe') queueNewVariantPreviews(variants)
      const activity = canvasActivity(mapRoot, variants)
      if (knownVersion) {
        const version = activityVersion(variants, activity)
        if (version !== knownVersion) {
          const payload = { session: previewOriginSession, variants, activity }
          response.write('id: ' + version + '\nevent: catalog\ndata: ' + JSON.stringify(payload) + '\n\n')
          knownVersion = version
        } else if (firstCatalog) {
          response.write('id: ' + version + '\nevent: catalog-current\ndata: {}\n\n')
        }
        firstCatalog = false
        return
      }
      if (sendOrigins && mergeSavedFrames) {
        const entries = variants.map(({ id, origin, deferredOrigin, editable, hasEdits }) => ({ id, origin, deferredOrigin, editable, hasEdits }))
        const payload = useOnDemand ? { session: previewOriginSession, variants: entries } : entries
        response.write('event: preview-origins\ndata: ' + JSON.stringify(payload) + '\n\n')
      }
      response.write('event: activity\ndata: ' + JSON.stringify({ activity, variants }) + '\n\n')
    } catch { if (!response.destroyed) response.end() }
  }
  function scheduleActivity() {
    clearTimeout(activityTimer)
    activityTimer = setTimeout(publishActivity, 30)
  }
  const publishReviewUpdate = () => {
    if (!response.destroyed) response.write('event: review-updated\ndata: {}\n\n')
  }
  watcher.on('error', () => response.end())
  activityListeners.add(scheduleActivity)
  reviewUpdateListeners.add(publishReviewUpdate)
  watchVariants()
  response.on('close', () => {
    activityListeners.delete(scheduleActivity)
    reviewUpdateListeners.delete(publishReviewUpdate)
    watcher.close()
    if (!reviewApi && !activityListeners.size) { variantsWatcher?.close(); variantsWatcher = null }
    clearTimeout(activityTimer)
  })
  void publish().then(() => publishActivity(true))
}

// Proxy-Canvas under synthetic data only (set at startup, the same gate as blockedApi).
let proxySynthetic = false
// Either live host under a synthetic-data attestation: form recipes may replay live there.
let liveSynthetic = false
// Only declarative sandbox mode gives every Canvas session its own disposable store; write-capable frames replay live only there.
let liveSandbox = false
const jsonType = /^application\/json\s*(?:;.*)?$/i

// The person's browser asks once, after an auth redirect, for the saved fake-data
// sign-in. Strict same-origin checks keep other sites from planting the session.
async function savedSignInRoute(request, response, origin) {
  if (!proxyMode || !proxySynthetic || request.method !== 'POST') return response.writeHead(404).end()
  if (request.headers.origin !== origin || request.headers['sec-fetch-site'] !== 'same-origin' ||
      !jsonType.test(request.headers['content-type'] ?? '')) return response.writeHead(403, { 'cache-control': 'no-store' }).end()
  await readJsonBody(request).catch(() => null)
  const { root, data, signIn } = await captureDataSettings(appRoot, { data: process.env.INSPECTOR_DATA || undefined })
  const saved = data === 'synthetic' && signIn?.storageStatePath &&
    await readSavedSignIn(signIn.storageStatePath, privateRepoState(root), Date.now(), { preferredPort: upstreamPort })
  if (!saved) return response.writeHead(404, { 'cache-control': 'no-store' }).end()
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    ...(saved.cookies.length ? { 'set-cookie': saved.cookies } : {}) })
    .end(JSON.stringify({ ok: true, cookiesApplied: saved.cookies.length, localStorage: saved.localStorage }))
}

function sameOriginGet(request, origin) {
  const site = request.headers['sec-fetch-site']
  const source = request.headers.origin
  return (!site || site === 'same-origin') && (!source || source === origin) && (site === 'same-origin' || source === origin)
}

// Workspace modules are frozen at startup. Keep their content validators for
// the same lifetime; HTML still uses the editor-specific response path.
const assetTags = new Map()
function workspaceAsset(path, request, response) {
  if (!mapRoot) return servePreviewAsset(path, response)
  if (!/\.(?:m?js|css|woff2)$/.test(path)) return serveWorkspaceAsset(path, response, Boolean(editor))
  return serveWorkspaceAsset(path, {
    writeHead(status, headers) {
      return {
        end(bytes) {
          const etag = assetTags.get(path) ?? '"' + createHash('sha256').update(bytes).digest('base64url') + '"'
          assetTags.set(path, etag)
          const validation = { etag, 'cache-control': 'no-cache' }
          if (request.headers['if-none-match'] === etag) response.writeHead(304, validation).end()
          else response.writeHead(status, { ...headers, ...validation }).end(bytes)
        },
      }
    },
  })
}

async function serve(request, response) {
  const origin = proxyOrigin?.origin || 'http://127.0.0.1:' + port
  if (request.headers.host !== new URL(origin).host) {
    if (request.headers.host === 'localhost:' + port && request.url === flowPath + 'map.json')
      response.setHeader('X-Inspector-Canonical-Host', '127.0.0.1')
    response.writeHead(404).end()
    return
  }
  const url = new URL(request.url, origin)
  const path = decodeURIComponent(url.pathname)
  if (path === flowPath + 'saved-sign-in') return savedSignInRoute(request, response, origin)
  if (sketches && path === flowPath + 'sketches.json') return sketches(request, response, origin)
  if (sketchAssets && path === flowPath + 'sketch-assets') return sketchAssets(request, response, origin)
  if (sketchAssets && path.startsWith(flowPath + 'sketch-assets/')) return sketchAssets(request, response, origin, path.slice((flowPath + 'sketch-assets/').length))
  if (reviewApi && (path === flowPath + 'review-context' || path === flowPath + 'marks-trail' || path.startsWith(flowPath + 'api/design-system'))) {
    return reviewApi(request, response, origin, path.slice(flowPath.length), url)
  }
  if (editor && reviewApi && path === flowPath + 'marks') {
    return reviewApi(request, response, origin, 'marks', url)
  }
  if (editor && path === flowPath + 'workspace-inspector') return handleVariantInspector(request, response, new URL(origin), editor)
  if (mapRoot && comparison?.role !== 'proposal') {
    if (path === flowPath + 'release-preview-origin' && request.method === 'POST') {
      if (request.headers.origin !== origin) return response.writeHead(403).end()
      try {
        const body = await readJsonBody(request)
        const client = typeof body?.client === 'string' && body.client.length <= 128 ? body.client : undefined
        if (body?.releaseAll && client) {
          const closed = await mergeSavedFrames?.releaseClient?.(client)
          return reply(response, 200, { ok: true, released: Number(closed ?? 0) > 0, activeCount: mergeSavedFrames?.activeOriginCount?.() ?? 0 })
        }
        const id = body?.id
        if (typeof id !== 'string' || !id) return reply(response, 400, { ok: false, error: 'Expected preview ID' })
        const released = await mergeSavedFrames?.releaseOrigin?.(id, client)
        return reply(response, 200, { ok: true, released: Boolean(released), activeCount: mergeSavedFrames?.activeOriginCount?.() ?? 0 })
      } catch (error) { return reply(response, error.status ?? 400, { ok: false, error: error.message }) }
    }
    if (path === flowPath + 'preview-origin-stats' && request.method === 'GET') {
      if (!sameOriginGet(request, origin)) return response.writeHead(403).end()
      return reply(response, 200, { ok: true, activeCount: mergeSavedFrames?.activeOriginCount?.() ?? 0 })
    }
  }
  if (editor && mapRoot && path === flowPath + 'recapture-frame' && request.method === 'POST') {
    if (request.headers.origin !== origin) { response.writeHead(403).end(); return }
    let body = ''
    for await (const chunk of request) body += chunk
    try {
      const { frameId, route } = JSON.parse(body || '{}')
      const frameIds = await recaptureFrame({ origin, mapRoot, frameId, route, appRoot: recordedMode ? null : appRoot, data: process.env.INSPECTOR_DATA || undefined })
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ ok: true, frameIds }))
    } catch {
      response.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ ok: false, frameIds: [] }))
    }
    return
  }
  if (request.method !== 'GET') { response.writeHead(404).end(); return }
  if (recordedMode) {
    const relative = path.startsWith(flowPath) ? path.slice(flowPath.length) : null
    return serveRecordedTestAsset(response, appRoot, relative, suiteMode)
  }
  if (path.startsWith(recordedTestsPath)) {
    if (!editor) return response.writeHead(404).end()
    return serveCanvasRecording(response, mapRoot, path.slice(recordedTestsPath.length))
  }
  let data
  let type
  if (path.startsWith(flowPath)) {
    const relative = path.slice(flowPath.length)
    const deferOrigins = request.headers['x-inspector-probe'] === '1' ? 'probe' : url.searchParams.get('previewOrigins') === 'on-demand' ||
      request.headers['x-inspector-preview-origins'] === 'on-demand'
    if (mergeSavedFrames && comparison?.role !== 'proposal' && relative === 'preview-origin') {
      if (!sameOriginGet(request, origin)) {
        response.writeHead(403).end()
        return
      }
      const id = url.searchParams.get('id')
      const client = request.headers['x-inspector-client'] || url.searchParams.get('client')
      const preview = await mergeSavedFrames.resolveOrigin(id, typeof client === 'string' && client.length <= 128 ? client : undefined)
      if (!preview) { response.writeHead(404).end(); return }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        .end(JSON.stringify({ id, origin: preview }))
      return
    }
    if (mapRoot && relative === 'frame-events' && comparison?.role !== 'proposal') {
      if (!sameOriginGet(request, origin)) return response.writeHead(403).end()
      streamFrameEvents(mapRoot, response)
      return
    }
    if (mapRoot && relative === 'proposal-events' && comparison?.role !== 'proposal') {
      const knownVersion = deferOrigins && (request.headers['last-event-id'] || url.searchParams.get('knownVersion'))
      streamProposalLink(origin, response, deferOrigins, knownVersion)
      return
    }
    if (durableCanvas && relative === 'variant-previews/overview.json') {
      const file = join(await realpath(mapRoot), relative)
      if (await realpath(file).catch(() => null) !== file) { response.writeHead(404).end(); return }
      const bytes = await readFile(file)
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(bytes)
      return
    }
    if (durableCanvas && /^variant-previews\/[0-9a-f]{64}\.webp$/.test(relative)) {
      const root = await realpath(mapRoot)
      const file = join(root, relative)
      if (await realpath(file) !== file) { response.writeHead(404).end(); return }
      const bytes = await readFile(file)
      response.writeHead(200, { 'content-type': 'image/webp', 'cache-control': 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff' }).end(bytes)
      return
    }
    if (workspaceAsset(path, request, response)) return
    if (mapRoot && /^((map|previews|audit)\.json|frame-\d+(\.png|-thumb\.webp|-(desktop|tablet|phone)(-hug)?(-2x)?\.webp))$/.test(relative)) {
      // Candidate screenshots and inventories must never come from the original.
      if (comparison?.role === 'proposal' && relative !== 'map.json') {
        response.writeHead(404).end()
        return
      }
      data = await readFile(resolve(mapRoot, relative))
      if (relative === 'map.json') {
        const map = JSON.parse(data)
        if (validateMap(map) && !warnedLegacyRoutes) {
          console.error('[serve] Legacy map contains non-canonical routes')
          warnedLegacyRoutes = true
        }
        const link = comparison || await comparisonForOriginal(origin)
        const originalOrigin = link?.role === 'proposal' ? link.otherOrigin : origin
        if (!durableCanvas && map.origin !== originalOrigin) throw Error('Map belongs to another app')
        if (mergeSavedFrames && link?.role !== 'proposal') {
          if (await mergeSavedFrames(map, deferOrigins)) {
            map.previewOrigins = 'on-demand'
            map.previewOriginSession = previewOriginSession
          }
        }
        if (link?.role !== 'proposal') {
          if (deferOrigins !== 'probe') queueNewVariantPreviews(map.variants ?? [])
          map.activity = canvasActivity(mapRoot, map.variants ?? [])
        }
        if (map.previewOriginSession === previewOriginSession) {
          map.activityVersion = activityVersion(map.variants, map.activity)
        }
        if (editor) map.canvasId = canvasId
        if (deferOrigins) {
          response.setHeader('X-Inspector-Host', proxyMode ? 'proxy-canvas' : sourceMode ? 'vite-canvas' : 'built-canvas')
          response.setHeader('X-Inspector-Canvas', canvasId)
          if (sourceProjectId) response.setHeader('X-Inspector-Project', sourceProjectId)
          response.setHeader('X-Inspector-AI', process.env.INSPECTOR_NO_AI === '1' ? 'disabled' : 'allowed')
        }
        if (editor) map.recordedFlows = await canvasRecordedFlows(mapRoot).catch(() => [])
        else delete map.recordedFlows
        // Inner Lathe is opened through Outer Lathe's proxy, at the exact origin the workbench pinned.
        map.origin = innerPublicOrigin ?? origin
        map.comparison = link
        map.proposalEvents = comparison?.role !== 'proposal'
        map.designSystem = Boolean(reviewApi)
        // A photo card can turn into its live component only where the app itself runs on this origin.
        map.livePhotoInspect = Boolean(editor && reviewApi && (proxyMode || sourceMode))
        map.syntheticData = liveSynthetic
        map.sandboxActive = liveSandbox
        if (link?.role === 'proposal') {
          for (const frame of map.frames) delete frame.image
        }
        data = JSON.stringify(map)
      }
      type = data[0] === 0x89 && data[1] === 0x50 ? 'image/png' : types[extname(relative)]
    } else {
      response.writeHead(404).end()
      return
    }
  } else {
    const asset = await readBuiltAsset(appRoot, path)
    data = asset.data
    type = asset.type
  }
  const isFrameImage = mapRoot && /^frame-\d+(\.png|-thumb\.webp|-(desktop|tablet|phone)(-hug)?(-2x)?\.webp)$/.test(path.slice(flowPath.length))
  if (isFrameImage) {
    const etag = '"' + createHash('sha1').update(data).digest('hex').slice(0, 16) + '"'
    if (request.headers['if-none-match'] === etag) {
      response.writeHead(304, { 'cache-control': 'no-cache', etag, 'x-content-type-options': 'nosniff' }).end()
      return
    }
    response.writeHead(200, {
      'content-type': type,
      'cache-control': 'no-cache',
      etag,
      'x-content-type-options': 'nosniff',
    }).end(data)
    return
  }
  response.writeHead(200, {
    'content-type': type + (type.startsWith('text/') ? '; charset=utf-8' : ''),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  }).end(data)
}

function handleRequest(request, response) {
  void serve(request, response).catch(error => {
    const missing = error?.code === 'ENOENT'
    if (!missing) {
      // Parser snippets, arbitrary exception messages and asset paths can contain private data.
      const pathname = URL.parse(request.url, 'http://localhost')?.pathname
      const publicPath = pathname?.startsWith(flowPath) && /^[a-zA-Z0-9_.-]*$/.test(pathname.slice(flowPath.length)) ? pathname : null
      const message = ['Map belongs to another app', 'Invalid asset'].includes(error.message) ? error.message
        : error instanceof SyntaxError ? 'Invalid JSON' : error instanceof URIError ? 'Invalid request path' : 'Unexpected server error'
      console.error('[serve] ' + request.method + ' ' + (publicPath ?? '/[asset]') + ': ' + message)
    }
    if (!response.headersSent) response.writeHead(missing ? 404 : error?.status ?? 500).end()
    else response.end()
  })
}

if (sourceMode) {
  // Use the project's own Vite configuration, aliases, React version and file watcher.
  const launchCwd = process.cwd()
  process.chdir(appRoot)
  const { loadVite } = await import('./load-vite.mjs')
  const { createServer: createViteServer } = await loadVite(appRoot)
  const { componentPreviewSites } = await import('./component-preview-sites.mjs')
  const { tableRenderSites } = await import('./table-render-sites.mjs')
  const { buildComponentMatrixSpec, componentMatrixPlugin } = await import('./component-matrix.mjs')
  const { inspectorSourceTaggerPlugin } = await import('../../vite-source-tagger.mjs')
  matrixSpec = await buildComponentMatrixSpec(appRoot).catch(() => null)
  const workspace = {
    name: 'localhost-inspector-workspace',
    enforce: 'pre',
    transformIndexHtml() {
      return [{ tag: 'script', attrs: { src: flowPath + 'native-fetch.js' }, injectTo: 'head-prepend' },
        { tag: 'script', attrs: { type: 'module', src: flowPath + 'preview-wheel.mjs' }, injectTo: 'head' }]
    },
    configureServer(server) {
      // A public-folder service worker (such as MSW) gets the Inspector bypass first, as in Proxy-Canvas.
      server.middlewares.use((request, response, next) => {
        if (request.method !== 'GET' || request.headers['service-worker'] !== 'script') return next()
        const file = resolve(server.config.publicDir, '.' + decodeURIComponent(request.url.split('?')[0]))
        if (!server.config.publicDir || !file.startsWith(resolve(server.config.publicDir) + sep)) return next()
        readFile(file).then(script => response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' })
          .end(Buffer.concat([Buffer.from(SERVICE_WORKER_BYPASS), script])), () => next())
      })
      server.middlewares.use((request, response, next) => {
        const [pathname, query] = request.url?.split(/\?(.*)/s) ?? []
        // Inner Lathe's Outer canvas frame route is the canonical /__inspector-flow.
        if (innerOpenShadow && pathname === flowPath.slice(0, -1)) return response.writeHead(307, { location: flowPath + (query ? '?' + query : '') }).end()
        if (pathname?.startsWith(flowPath)) handleRequest(request, response)
        else next()
      })
    },
  }
  // Only a private synthetic-data attestation stops the project's dev proxy from reaching real backends;
  // entries a private syntheticApi attests as local fake-data backends stay.
  const { data, api, syntheticApi } = await captureDataSettings(appRoot, { data: process.env.INSPECTOR_DATA || undefined })
  const keepViteKeys = data === 'synthetic' && syntheticApi.length ? (await forwardedPaths(appRoot, { api, syntheticApi })).keepViteKeys : []
  liveSynthetic = data === 'synthetic'
  const server = await createViteServer({
    root: appRoot,
    ...(comparison?.role === 'proposal' ? { cacheDir: resolve(appRoot, '../vite-cache') } : innerOpenShadow ? { cacheDir: resolve(appRoot, 'node_modules/.vite-workbench') } : {}),
    plugins: [workspace, ...(innerOpenShadow ? [{ name: 'lathe-workbench-deps-v1' }] : []), ...(data === 'synthetic' ? [withoutViteProxy(keepViteKeys)] : []), inspectorSourceTaggerPlugin({ root: appRoot }), ...(matrixSpec?.groups.length ? [componentMatrixPlugin(matrixSpec)] : []), componentPreviewSites(appRoot), tableRenderSites(appRoot)],
    server: { host: '127.0.0.1', port: Number(port), strictPort: true, open: false },
  })
  await server.listen()
  // Inner Lathe: the helper of the Outer Lathe that opens this server checks the listener's working
  // directory against the app it binds (the master repository), not the sample app.
  if (innerOpenShadow) process.chdir(launchCwd)
  console.log('Inspector project preview listening on ' + port)
} else if (proxyMode) {
  const { startProxyHost } = await import('./proxy-host.mjs')
  // Under a synthetic-data attestation, live backend paths stay closed, as during capture.
  const { root, data, api, syntheticApi, sandbox: sandboxMode } = await captureDataSettings(appRoot, { data: process.env.INSPECTOR_DATA || undefined })
  const blockedApi = data === 'synthetic' ? (await forwardedPaths(appRoot, { api, syntheticApi })).rules : []
  proxySynthetic = data === 'synthetic'
  liveSandbox = sandboxMode === 'declarative'
  liveSynthetic = proxySynthetic || liveSandbox
  // Private sandbox mode answers API calls from declarative stubs and never forwards a write or credential.
  const sandbox = sandboxMode === 'declarative' ? await (await import('./sandbox-guard.mjs'))
    .loadSandbox({ root, appRoot, api, upstreamOrigin: 'http://127.0.0.1:' + upstreamPort }) : null
  const proxy = await startProxyHost({ listenHost: proxyOrigin.hostname, listenPort: Number(port),
    targetPort: upstreamPort, stateDir: process.env.INSPECTOR_CANVAS_HELPER_STATE,
    canvasRequest: handleRequest, blockedApi, sandbox, ...helperOptions })
  process.send?.({ origin: proxy.origin })
  console.log('Inspector proxy canvas listening on ' + proxy.origin)
} else {
  createServer(handleRequest).listen(Number(port), '127.0.0.1', () => console.log((recordedMode ? 'Recorded tests' : 'Flow fixture') + ' listening on ' + port))
}
