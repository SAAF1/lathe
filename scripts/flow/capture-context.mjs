// One isolated, read-only browser context for capturing a localhost app.
// Pass-through: same-origin GET/HEAD only; every other request and socket is closed.
import { forwardedPaths, forwardedRule } from './proxy-paths.mjs'
import { captureDataSettings } from './repo-config.mjs'

export async function hasMockServiceWorker(origin) {
  try {
    const response = await fetch(new URL('/mockServiceWorker.js', origin), { redirect: 'manual', signal: AbortSignal.timeout(4000) })
    await response.body?.cancel()
    return response.status === 200 && /javascript/i.test(response.headers.get('content-type') ?? '')
  } catch { return false }
}

// Null means ordinary capture: service workers stay blocked. Synthetic capture
// needs a private attestation; workers run only when the app serves an MSW worker.
export async function captureGuard(appRoot, origin, cli = {}) {
  if (!appRoot) return null
  const settings = await captureDataSettings(appRoot, cli)
  if (settings.data !== 'synthetic') return null
  const { rules } = await forwardedPaths(appRoot, { api: settings.api })
  const mockWorker = await hasMockServiceWorker(origin)
  return { synthetic: true, mockWorker, serviceWorkers: mockWorker ? 'allow' : 'block', rules, scenarios: settings.scenarios, unmocked: new Map() }
}

export const unmockedApis = guard => [...(guard?.unmocked?.values() ?? [])].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))

function recordUnmocked(guard, method, path, source) {
  const key = method + ' ' + path
  const entry = guard.unmocked.get(key) ?? { method, path, source, count: 0 }
  entry.count++
  guard.unmocked.set(key, entry)
}

// Under synthetic data, a request still reaching the network on a path the dev
// server forwards to a backend was not mocked: block it and record it.
export function blocksForwarded(guard, request, origin) {
  const url = new URL(request.url())
  if (!guard?.synthetic || url.origin !== origin) return false
  const rule = forwardedRule(guard.rules, url.pathname, request.resourceType())
  if (rule) recordUnmocked(guard, request.method(), url.pathname, rule.source)
  return Boolean(rule)
}

// Same-origin GET/HEAD only, minus unmocked forwarded paths.
export function guardedRequest(guard, request, origin) {
  if (blocksForwarded(guard, request, origin)) return false
  const sameOrigin = new URL(request.url()).origin === origin
  const read = ['GET', 'HEAD'].includes(request.method())
  if (!read && sameOrigin && guard?.synthetic && ['fetch', 'xhr'].includes(request.resourceType()))
    recordUnmocked(guard, request.method(), new URL(request.url()).pathname, 'write')
  return sameOrigin && read
}

export async function captureContext(browser, origin, viewport, deviceScaleFactor = 1, options = {}) {
  const { storageState, allowSameOriginWebSocket = false, colorScheme = 'light', guard = null } = options
  const context = await browser.newContext({ viewport, deviceScaleFactor, colorScheme, reducedMotion: 'reduce',
    serviceWorkers: guard?.serviceWorkers ?? 'block', acceptDownloads: false, ...(storageState ? { storageState } : {}) })
  await context.route('**/*', async entry => {
    await (guardedRequest(guard, entry.request(), origin) ? entry.continue() : entry.abort()).catch(() => {})
  })
  // Intercept blocked sockets with a silent handler instead of calling socket.close():
  // no upgrade packet ever leaves the browser, and Vite 8's HMR client stays quiet
  // instead of spinning in a tight ws.send() error loop that can OOM warm-tab Chromium.
  if (!allowSameOriginWebSocket) {
    await context.routeWebSocket('**/*', () => {})
  } else {
    const wsOrigin = origin.replace(/^http/, 'ws')
    await context.routeWebSocket('**/*', socket => {
      if (new URL(socket.url()).origin === wsOrigin) socket.connectToServer()
    })
  }
  return context
}
