// Write counting for mapped frames. While the mapper clicks, every write the click triggers is
// blocked (or, in sandbox mode, answered by a stub) and counted, so a frame knows whether replaying
// it would send changes: `writeCount` on every frame, and `liveAllowed: false` when it is above 0.
// Counted: non-GET HTTP requests (a GraphQL POST without a mutation is a read; an unreadable one is
// a write), same-origin GETs to sign-out or destructive paths, and non-HMR WebSocket sends.
import { isBlockedPostClickGet, isWriteRequest } from './capture-context.mjs'

// 'write', 'destructive-get' or null for an ordinary read.
export function writeKind(request, origin) {
  const method = String(request.method()).toUpperCase()
  if (method === 'OPTIONS') return null
  if (method === 'GET') return isBlockedPostClickGet(request.url(), origin) ? 'destructive-get' : null
  if (method === 'HEAD') return null
  return isWriteRequest(request) ? 'write' : null
}

export const writeSignature = request => { const { pathname, search } = new URL(request.url()); return [request.method(), pathname + search, request.postData() ?? ''].join(' ') }

// Init script: counts WebSocket sends in the page, bundler HMR sockets excluded (kept aligned with
// isHotReloadSocket in capture-context.mjs). Playwright's routed sockets never emit frame events, so
// the count is taken where the app calls send().
export function countSocketSends() {
  const proto = window.WebSocket?.prototype
  if (!proto) return
  const hmrPath = /(?:^|\/)(?:hmr|vite-hmr|webpack-hmr|__webpack_hmr|webpack-dev-server|sockjs-node|__parcel_hmr)(?:\/|$)/i
  const isHmr = raw => {
    try {
      const target = new URL(String(raw), location.href)
      return hmrPath.test(target.pathname) || (target.pathname.endsWith('/') && /^\?token=[\w-]{12}$/.test(target.search))
    } catch { return false }
  }
  const send = proto.send
  let sends = 0
  Object.defineProperty(window, '__latheSocketSends', { get: () => sends, configurable: true })
  proto.send = function (...args) {
    if (!isHmr(this.url)) sends++
    return send.apply(this, args)
  }
}

const socketSends = page => page.evaluate(() => window.__latheSocketSends ?? 0).catch(() => 0)

// Starts counting before a click. `ignore` holds write signatures the page already made while
// loading (a polling heartbeat is not the click's doing). In sandbox mode stubs still answer
// non-GET writes; every destructive GET is refused either way.
export async function watchWrites(page, { origin, sandbox = false, ignore = new Set() } = {}) {
  let writes = 0
  const handler = route => {
    const request = route.request()
    const kind = writeKind(request, origin)
    if (!kind) return route.fallback().catch(() => {})
    if (!ignore.has(writeSignature(request))) writes++
    return (sandbox && kind === 'write' ? route.fallback() : route.abort()).catch(() => {})
  }
  const socketsBefore = await socketSends(page)
  await page.route('**/*', handler)
  const count = async () => writes + Math.max(0, (await socketSends(page)) - socketsBefore)
  return {
    count,
    async settled(since, quietMs = 2500) {
      while (Date.now() - since < quietMs) {
        if (await count()) break
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      return count()
    },
    async stop() { await page.unroute('**/*', handler).catch(() => {}) },
  }
}

// Replays that click a mapped frame's steps again (Pass 2 previews) refuse the same destructive
// GETs; the capture context already refuses every other write.
export async function refuseDestructiveGets(page, origin) {
  const handler = route => (writeKind(route.request(), origin) === 'destructive-get' ? route.abort() : route.fallback()).catch(() => {})
  await page.route('**/*', handler)
  return () => page.unroute('**/*', handler).catch(() => {})
}

export const writeFields = writeCount => writeCount > 0 ? { writeCount, liveAllowed: false } : { writeCount: 0 }
