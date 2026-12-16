// One isolated, read-only browser context for capturing a localhost app.
// Pass-through: same-origin GET/HEAD only; every other request and socket is closed.
import { randomUUID } from 'node:crypto'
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
  if (settings.sandbox === 'declarative') {
    const { loadSandbox } = await import('./sandbox-guard.mjs')
    const sandbox = await loadSandbox({ root: settings.root, appRoot, api: settings.api, upstreamOrigin: origin, persist: false })
    return { synthetic: settings.data === 'synthetic', sandbox, mockWorker: false, serviceWorkers: 'block', rules: sandbox.rules,
      scenarios: settings.scenarios, unmocked: new Map() }
  }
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

// Request classification shared by capture, recipe verification and the write gate. Each accepts a Playwright
// request or a plain { method, url, body } object, and answers "write" whenever it cannot be sure.
// Guardrail: see docs/decisions/recipes-and-live-replay.md
const requestField = (request, name) => {
  try { return typeof request?.[name] === 'function' ? request[name]() : request?.[name] } catch { return undefined }
}
const requestBody = request => {
  try { return typeof request?.postData === 'function' ? request.postData() : request?.body ?? request?.postData } catch { return undefined }
}

// Removes comments and string literals (block strings included), so `mutation` inside them never counts.
function graphQlTokens(document) {
  return document.replace(/"""(?:\\"""|[^"\\]|\\(?!""")|"(?!""))*"""|"(?:[^"\\\n]|\\.)*"|#[^\n\r]*/g, ' ')
}

// A GraphQL document reads when every top-level operation is a query (`query ...` or the `{ ... }` shorthand)
// and its braces balance. A mutation, a subscription or anything unparsed is not a read.
function graphQlDocumentReads(document, requireBraces) {
  if (typeof document !== 'string' || !document.trim()) return false
  const text = graphQlTokens(document)
  if (/"/.test(text)) return false
  let depth = 0, sawOperation = false
  for (const match of text.matchAll(/[{}()]|[_A-Za-z][_0-9A-Za-z]*/g)) {
    const token = match[0]
    if (token === '{' || token === '(') { if (token === '{' && depth === 0) sawOperation = true; depth++; continue }
    if (token === '}' || token === ')') { if (--depth < 0) return false; continue }
    if (depth === 0 && (token === 'mutation' || token === 'subscription')) return false
  }
  if (depth !== 0) return false
  return requireBraces ? sawOperation && /^\s*(?:query\b|fragment\b|\{)/.test(text) : sawOperation
}

export function isGraphQlRead(request) {
  if (String(requestField(request, 'method') ?? '').toUpperCase() !== 'POST') return false
  const url = URL.parse(String(requestField(request, 'url') ?? ''), 'http://localhost')
  if (!url || !/(?:^|\/)(?:graphql|gql)(?:\/|$)/i.test(url.pathname)) return false
  let payload
  try { payload = JSON.parse(requestBody(request)) } catch { return false }
  const operations = Array.isArray(payload) ? payload : [payload]
  if (!operations.length) return false
  return operations.every(operation => operation && typeof operation === 'object' &&
    graphQlDocumentReads(operation.query, false))
}

export function isWriteRequest(request) {
  const method = String(requestField(request, 'method') ?? '').toUpperCase()
  if (method === 'GET' || method === 'HEAD') return false
  return !isGraphQlRead(request)
}

// A GET that ends a session or changes data by visiting it (aligned with the mapper's skipped routes).
const DESTRUCTIVE_GET_PATH = /\/(?:logout|log-out|logoff|log-off|signout|sign-out|delete|remove|destroy|reset|clear|reject|submit|purchase|unsubscribe)(?:[\/_.-]|$)/i
const DESTRUCTIVE_GET_CAMEL = /\/(?:logout|signout|delete|remove|destroy|reset|clear)[A-Z]/
const SAFE_AUTH_PAGE = /\/reset-password(?:\/|$)/i
const DESTRUCTIVE_GET_QUERY = /(?:^|[?&])(?:action|op|cmd|method)=(?:logout|signout|delete|remove|destroy|reset|clear)(?:&|$)/i
export function isBlockedPostClickGet(url, origin) {
  const target = URL.parse(String(url), origin)
  if (!target || !/^https?:$/.test(target.protocol) || !sameServer(target, origin)) return false
  if (DESTRUCTIVE_GET_QUERY.test(target.search)) return true
  if (SAFE_AUTH_PAGE.test(target.pathname)) return false
  return DESTRUCTIVE_GET_PATH.test(target.pathname) || DESTRUCTIVE_GET_CAMEL.test(target.pathname)
}

// Bundler hot-reload sockets may connect during guarded runs; every other socket is the app's own.
// Vite connects at its base path with a 12-character ?token=; Next, webpack and Parcel use named paths.
const HOT_RELOAD_PATH = /(?:^|\/)(?:hmr|vite-hmr|webpack-hmr|__webpack_hmr|webpack-dev-server|sockjs-node|__parcel_hmr)(?:\/|$)/i
export function isHotReloadSocket(url) {
  const target = URL.parse(String(url))
  if (!target) return false
  return HOT_RELOAD_PATH.test(target.pathname) || (target.pathname.endsWith('/') && /^\?token=[\w-]{12}$/.test(target.search))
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

const DESTINATIONS = { document: 'document', script: 'script', stylesheet: 'style', image: 'image', font: 'font', media: 'video', manifest: 'manifest' }
const DROPPED_RESPONSE = new Set(['set-cookie', 'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'location'])
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5

// A followed document redirect is served at the URL the browser asked for; this moves the address bar to
// the final same-origin URL before any app script runs, so routing and relative URLs match.
function atFinalUrl(html, url) {
  const script = '<script>history.replaceState(history.state, "", ' + JSON.stringify(url.pathname + url.search + url.hash).replaceAll('<', '\\u003c') + ')</script>'
  const head = /<head(?:\s[^>]*)?>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html)
  const at = head ? head.index + head[0].length : 0
  return html.slice(0, at) + script + html.slice(at)
}

// Guardrail: see docs/decisions/sandbox-declarative.md
// Sandbox capture: stubs answer from this context's own session; every other request is refused unless it is a
// same-server GET/HEAD the sandbox lets through, which Node fetches itself without cookies or Authorization.
// Playwright's route.continue() would attach the context's cookies, so it is never used here. Nor is a raw 3xx
// ever fulfilled: Playwright does not route the browser's follow-up hop, which would carry the context's cookies.
// Node follows same-server redirects itself, deciding every hop again; another host or an API path is refused.
export async function sandboxRoute(guard, route, origin, session) {
  const request = route.request()
  let url = new URL(request.url())
  if (!sameServer(url, origin)) return route.abort()
  const method = request.method()
  const dest = DESTINATIONS[request.resourceType()] ?? 'empty'
  const refuse = (reason, message) => {
    recordUnmocked(guard, method, url.pathname, 'sandbox')
    return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ ok: false, error: message, reason }) })
  }
  const { credentialFreeHeaders, MAX_SANDBOX_BODY } = await import('./sandbox-guard.mjs')
  const body = request.postData() ?? ''
  if (Buffer.byteLength(body) > MAX_SANDBOX_BODY) return route.fulfill({ status: 413, contentType: 'application/json', body: '{"ok":false,"error":"Sandbox request body is too large"}' })
  const headers = { ...credentialFreeHeaders(request.headers()), 'sec-fetch-dest': dest }
  delete headers.host
  for (let hop = 0; ; hop++) {
    const decision = await guard.sandbox.decide({ method, pathname: url.pathname, dest, session, body: hop ? '' : body, serviceWorker: false })
    if (decision.reply) return route.fulfill({ status: decision.reply.status, headers: { ...decision.reply.headers, 'cache-control': 'no-store' }, body: JSON.stringify(decision.reply.json) })
    if (decision.refuse) return refuse(decision.refuse, decision.message)
    if (hop && forwardedRule(guard.rules, url.pathname, 'fetch')) return refuse('redirect-to-api', 'Sandbox mode refused a redirect to an API path ' + url.pathname)
    const response = await fetch(url, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) })
    const location = REDIRECTS.has(response.status) ? response.headers.get('location') : null
    if (location) {
      await response.body?.cancel()
      const next = URL.parse(location, url)
      if (!next || !sameServer(next, origin)) return refuse('cross-host-redirect', 'Sandbox mode refused a redirect to another host')
      if (hop >= MAX_REDIRECTS) return refuse('redirect-loop', 'Sandbox mode refused more than ' + MAX_REDIRECTS + ' redirects')
      url = next
      continue
    }
    let payload = method === 'HEAD' ? undefined : Buffer.from(await response.arrayBuffer())
    if (payload && hop && dest === 'document' && /text\/html/i.test(response.headers.get('content-type') ?? ''))
      payload = Buffer.from(atFinalUrl(payload.toString('utf8'), url))
    return route.fulfill({ status: response.status, body: payload, headers: Object.fromEntries([...response.headers].filter(([name]) => !DROPPED_RESPONSE.has(name))) })
  }
}

export async function captureContext(browser, origin, viewport, deviceScaleFactor = 1, options = {}) {
  const { storageState, allowSameOriginWebSocket = false, colorScheme = 'light', guard = null } = options
  const context = await browser.newContext({ viewport, deviceScaleFactor, colorScheme, reducedMotion: 'reduce',
    serviceWorkers: guard?.serviceWorkers ?? 'block', acceptDownloads: false, ...(storageState ? { storageState } : {}) })
  if (guard?.sandbox) {
    const session = randomUUID()
    await context.route('**/*', entry => sandboxRoute(guard, entry, origin, session).catch(() => entry.abort().catch(() => {})))
    await context.routeWebSocket('**/*', () => {})
    return context
  }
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
