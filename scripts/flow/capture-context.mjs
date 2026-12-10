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
  const { rules } = await forwardedPaths(appRoot, { api: settings.api, syntheticApi: settings.syntheticApi })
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

const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
const effectivePort = url => url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80')
function sameServer(target, origin, expectedProtocol) {
  const base = new URL(origin)
  if (target.protocol !== (expectedProtocol ?? base.protocol)) return false
  if (target.origin === (expectedProtocol ? origin.replace(/^http/, 'ws') : origin)) return true
  return loopbackHosts.has(target.hostname) && loopbackHosts.has(base.hostname) && effectivePort(target) === effectivePort(base)
}

// Under synthetic data, a request still reaching the network on a path the dev
// server forwards to a backend was not mocked: block it and record it.
export function blocksForwarded(guard, request, origin) {
  const url = new URL(request.url())
  if (!guard?.synthetic || !sameServer(url, origin)) return false
  const rule = forwardedRule(guard.rules, url.pathname, request.resourceType())
  if (rule) recordUnmocked(guard, request.method(), url.pathname, rule.source)
  return Boolean(rule)
}

// A same-origin socket on a forwarded path would reach the backend behind the dev
// proxy just like a request, so synthetic data blocks it unless syntheticApi allows it.
export function blocksForwardedSocket(guard, url, origin) {
  const target = new URL(url)
  const wsProtocol = origin.startsWith('https:') ? 'wss:' : 'ws:'
  if (!guard?.synthetic || !sameServer(target, origin, wsProtocol)) return false
  const rule = forwardedRule(guard.rules, target.pathname, 'websocket')
  if (rule) recordUnmocked(guard, 'WEBSOCKET', target.pathname, rule.source)
  return Boolean(rule)
}

// Sign-in and bootstrap browsers pass other sockets through; capture keeps only same-origin ones.
export async function guardWebSockets(context, guard, origin, { sameOriginOnly = true, onBlocked = null } = {}) {
  const wsOrigin = origin.replace(/^http/, 'ws')
  // A socket left unconnected is answered by nothing: no upgrade packet leaves the browser.
  await context.routeWebSocket('**/*', socket => {
    if (blocksForwardedSocket(guard, socket.url(), origin)) {
      if (onBlocked) {
        const { pathname } = new URL(socket.url())
        const rule = forwardedRule(guard.rules, pathname, 'websocket')
        onBlocked(pathname, rule)
      }
      return
    }
    if (!sameOriginOnly || new URL(socket.url()).origin === wsOrigin) socket.connectToServer()
  })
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
    await guardWebSockets(context, guard, origin)
  }
  return context
}
