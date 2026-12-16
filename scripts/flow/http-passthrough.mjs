import { request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { flowPath } from './flow-path.mjs'
import { forwardedRule } from './proxy-paths.mjs'
import { credentialFreeHeaders, readBody, SANDBOX_HEADER, sandboxCsp } from './sandbox-guard.mjs'

const DECODERS = { gzip: gunzipSync, 'x-gzip': gunzipSync, deflate: inflateSync, br: brotliDecompressSync }

export const authority = (host, port) => (host === '::1' ? '[::1]' : host) + ':' + port

export async function upstreamAddress(port) {
  for (const host of ['127.0.0.1', '::1']) {
    try {
      await new Promise((resolve, reject) => {
        const socket = connect(port, host)
        socket.once('error', reject)
        socket.once('connect', () => { socket.destroy(); resolve() })
      })
      return host
    } catch (error) {
      if (host === '::1' || error.code !== 'ECONNREFUSED') throw error
    }
  }
}

function isBlockedByCsp(cspHeader, publicOrigin) {
  if (!cspHeader) return false
  const allowed = publicOrigin.toLowerCase()
  for (const header of Array.isArray(cspHeader) ? cspHeader : [cspHeader]) {
    for (const policy of String(header).split(',')) {
      const directives = new Map()
      for (const part of policy.split(';')) {
        const tokens = part.trim().split(/\s+/).filter(Boolean)
        if (tokens.length && !directives.has(tokens[0].toLowerCase())) directives.set(tokens[0].toLowerCase(), tokens.slice(1).map(t => t.toLowerCase()))
      }
      const sources = directives.get('script-src-elem') ?? directives.get('script-src') ?? directives.get('default-src')
      if (!sources) continue
      if (sources.includes("'none'") || sources.includes("'strict-dynamic'")) return true
      if (!sources.some(t => t === "'self'" || t === '*' || t === 'http:' || t === allowed || t === allowed + '/' || t === allowed + flowPath)) return true
    }
  }
  return false
}

// Mock-first apps may replace window.fetch. This classic script runs before any
// app script, so the Inspector keeps the browser's own fetch.
const NATIVE_FETCH_TAG = '<script src="' + flowPath + 'native-fetch.js"></script>'
const SANDBOX_FRAME_TAG = '<script src="' + flowPath + 'sandbox-frame.js"></script>'
// Runs before the app's own worker listeners, so a strict mock worker never
// answers or rejects the Inspector's own requests and event streams.
export const SERVICE_WORKER_BYPASS = "self.addEventListener('fetch', e => { if (new URL(e.request.url).pathname.startsWith(" +
  JSON.stringify(flowPath).replaceAll('"', "'") + ')) e.stopImmediatePropagation() })\n'

function afterTag(html, lower, name) {
  const match = new RegExp('<' + name + '(?:\\s[^>]*)?>').exec(lower)
  return match ? match.index + match[0].length : -1
}

export function injectBridge(html, canvas, sandbox = false) {
  const src = flowPath + 'proxy-bridge.mjs' + (canvas ? '?canvas' : '')
  const tag = '<script type="module" src="' + src + '"></script>'
  let lower = html.toLowerCase()
  const head = [afterTag(html, lower, 'head'), afterTag(html, lower, 'html'), afterTag(html, lower, '!doctype')].find(index => index >= 0) ?? 0
  html = html.slice(0, head) + NATIVE_FETCH_TAG + (sandbox ? SANDBOX_FRAME_TAG : '') + html.slice(head)
  lower = html.toLowerCase()
  const idx = lower.lastIndexOf('</body>') >= 0 ? lower.lastIndexOf('</body>') : lower.lastIndexOf('</head>')
  return idx >= 0 ? html.slice(0, idx) + tag + html.slice(idx) : html + tag
}

function decodeBody(raw, enc) {
  return Object.hasOwn(DECODERS, enc) ? DECODERS[enc](raw) : raw
}

function rewriteLocation(location, targetHost, targetPort, publicOrigin) {
  if (typeof location !== 'string') return location
  for (const prefix of [`http://${authority(targetHost, targetPort)}`, `http://127.0.0.1:${targetPort}`, `http://localhost:${targetPort}`]) {
    if (location === prefix) return publicOrigin
    if (location.startsWith(prefix) && '/?#'.includes(location[prefix.length])) return publicOrigin + location.slice(prefix.length)
  }
  return location
}

function buildUpgradeRequest(req, targetHost, targetPort, publicOrigin) {
  const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`]
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]
    let value = req.rawHeaders[i + 1]
    const lower = name.toLowerCase()
    if (lower === 'host') value = authority(targetHost, targetPort)
    else if (lower === 'origin' && value === publicOrigin) value = `http://${authority(targetHost, targetPort)}`
    lines.push(`${name}: ${value}`)
  }
  return lines.join('\r\n') + '\r\n\r\n'
}

function canvasFrameHeaders(headers) {
  if (/^deny$/i.test(headers['x-frame-options']?.trim())) headers['x-frame-options'] = 'SAMEORIGIN'
  const csp = headers['content-security-policy']
  if (csp) headers['content-security-policy'] = csp.replace(/(^|[;,])(\s*frame-ancestors\s+)'none'(?=\s*(?:[;,]|$))/gi, "$1$2'self'")
}

// Synthetic data only: a live request on a path the dev server forwards to a
// backend was not mocked by the app, so it is refused instead of sent upstream.
function blockedBackendPath(blockedApi, req, isUpgrade = false) {
  if (!blockedApi?.length) return null
  const pathname = URL.parse(req.url, 'http://upstream.invalid')?.pathname ?? req.url
  const dest = req.headers['sec-fetch-dest']
  const resourceType = isUpgrade ? 'websocket' : (!dest || dest === 'empty' ? 'fetch' : dest)
  return forwardedRule(blockedApi, pathname, resourceType) ? pathname : null
}

const sandboxJson = (res, status, headers, payload, head = false) => {
  const body = JSON.stringify(payload)
  res.writeHead(status, { ...headers, 'content-type': headers['content-type'] ?? 'application/json', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'content-length': Buffer.byteLength(body) }).end(head ? undefined : body)
}

export function createPassThrough({ targetHost, targetPort, stats, canvas, blockedApi = [], sandbox = null }) {
  const activeSockets = new Set()
  // Guardrail: see docs/decisions/sandbox-declarative.md
  // Sandbox mode: a stub answers, or the request is refused (every unstubbed write and API read), or a
  // credential-free GET/HEAD reaches the app server. Nothing else is ever forwarded.
  async function sandboxHttp(req, res, origin) {
    const pathname = URL.parse(req.url, 'http://upstream.invalid')?.pathname ?? req.url
    const body = ['GET', 'HEAD'].includes(req.method) ? '' : await readBody(req)
    if (body === null) return sandboxJson(res, 413, {}, { ok: false, error: 'Sandbox request body is too large' })
    const decision = await sandbox.decide({ method: req.method, pathname, dest: req.headers['sec-fetch-dest'], body,
      session: sandbox.verifyTag(req.headers[SANDBOX_HEADER]), serviceWorker: req.headers['service-worker'] === 'script' })
    if (decision.reply) {
      stats.sandboxReplies = (stats.sandboxReplies ?? 0) + 1
      return sandboxJson(res, decision.reply.status, decision.reply.headers, decision.reply.json, req.method === 'HEAD')
    }
    if (decision.refuse) {
      stats.sandboxRefusals = (stats.sandboxRefusals ?? 0) + 1
      return sandboxJson(res, 403, {}, { ok: false, error: decision.message, reason: decision.refuse })
    }
    forward(req, res, origin)
  }
  function proxyHttp(req, res, origin) {
    if (sandbox) return void sandboxHttp(req, res, origin).catch(() => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy() })
    forward(req, res, origin)
  }
  function forward(req, res, origin) {
    const blocked = blockedBackendPath(blockedApi, req)
    if (blocked) {
      stats.blockedBackendRequests = (stats.blockedBackendRequests ?? 0) + 1
      res.writeHead(403, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        .end(JSON.stringify({ ok: false, error: 'Synthetic data mode blocked an unmocked backend request to ' + blocked +
          '. Mock this path in the app, or open without --data synthetic.' }))
      return
    }
    const upstreamHeaders = { ...(sandbox ? credentialFreeHeaders(req.headers) : req.headers), host: authority(targetHost, targetPort) }
    if (upstreamHeaders.origin === origin) upstreamHeaders.origin = 'http://' + upstreamHeaders.host
    if (req.method === 'GET' && (req.headers['service-worker'] === 'script' || String(req.headers.accept ?? '').toLowerCase().includes('text/html'))) {
      upstreamHeaders['accept-encoding'] = 'identity'
      delete upstreamHeaders['if-none-match']
      delete upstreamHeaders['if-modified-since']
    }
    const proxyReq = httpRequest({ hostname: targetHost, port: targetPort, path: req.url, method: req.method, headers: upstreamHeaders }, proxyRes => {
      const resHeaders = { ...proxyRes.headers }
      if (canvas) canvasFrameHeaders(resHeaders)
      if (sandbox) {
        delete resHeaders['set-cookie']
        resHeaders['content-security-policy'] = [resHeaders['content-security-policy'], sandboxCsp].flat().filter(Boolean)
      }
      proxyRes.on('error', () => res.destroy())
      res.on('close', () => proxyRes.destroy())
      if (resHeaders.location) resHeaders.location = rewriteLocation(resHeaders.location, targetHost, targetPort, origin)
      // A sandboxed frame never follows the app server to another host.
      if (sandbox && resHeaders.location && URL.parse(resHeaders.location, origin)?.origin !== origin) {
        proxyRes.resume()
        stats.sandboxRefusals = (stats.sandboxRefusals ?? 0) + 1
        return sandboxJson(res, 403, {}, { ok: false, error: 'Sandbox mode refused a redirect to another host', reason: 'cross-host-redirect' })
      }
      if (req.method === 'GET' && req.headers['service-worker'] === 'script' && proxyRes.statusCode === 200) return prependWorker(proxyRes, res, resHeaders)
      const isHtml = req.method === 'GET' && String(resHeaders['content-type'] ?? '').toLowerCase().includes('text/html')
      if (!isHtml) {
        // Different dev servers or restarted Vite dep caches share one proxy port; never let
        // immutable browser disk cache pin stale chunk imports (Vite 504 Outdated Optimize Dep).
        if (/immutable|max-age\s*=\s*[1-9]\d{3,}/i.test(String(resHeaders['cache-control'] ?? ''))) {
          resHeaders['cache-control'] = 'no-cache'
        }
        res.writeHead(proxyRes.statusCode ?? 502, resHeaders); proxyRes.pipe(res); return
      }
      if (isBlockedByCsp(resHeaders['content-security-policy'], origin)) {
        resHeaders['x-inspector-proxy-injection'] = 'blocked-by-csp'
        res.writeHead(proxyRes.statusCode ?? 200, resHeaders); proxyRes.pipe(res); return
      }
      const enc = String(resHeaders['content-encoding'] ?? '').trim().toLowerCase()
      if (enc && enc !== 'identity' && !Object.hasOwn(DECODERS, enc)) {
        resHeaders['x-inspector-proxy-injection'] = 'skipped-encoding'
        res.writeHead(proxyRes.statusCode ?? 200, resHeaders); proxyRes.pipe(res); return
      }
      const chunks = []
      proxyRes.on('data', chunk => chunks.push(chunk))
      proxyRes.on('end', () => {
        const raw = Buffer.concat(chunks)
        let decoded = raw
        try { decoded = decodeBody(raw, enc) } catch {
          resHeaders['x-inspector-proxy-injection'] = 'decode-failed'
          res.writeHead(proxyRes.statusCode ?? 200, resHeaders).end(raw); return
        }
        const html = injectBridge(decoded.toString('utf8'), canvas, Boolean(sandbox))
        const body = Buffer.from(html, 'utf8')
        delete resHeaders['content-length']; delete resHeaders.etag; delete resHeaders['content-encoding']
        resHeaders['cache-control'] = 'no-store'
        stats.htmlInjections++
        res.writeHead(proxyRes.statusCode ?? 200, resHeaders).end(body)
      })
    })
    proxyReq.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }).end('Upstream unavailable'); else res.destroy() })
    req.on('aborted', () => proxyReq.destroy())
    req.pipe(proxyReq)
  }

  function prependWorker(proxyRes, res, resHeaders) {
    const enc = String(resHeaders['content-encoding'] ?? '').trim().toLowerCase()
    const chunks = []
    proxyRes.on('data', chunk => chunks.push(chunk))
    proxyRes.on('end', () => {
      let script
      try { script = decodeBody(Buffer.concat(chunks), enc === 'identity' ? '' : enc) } catch { script = null }
      if (!script || (enc && enc !== 'identity' && !Object.hasOwn(DECODERS, enc))) {
        // An undecodable worker cannot carry the bypass. Refuse it rather than let it intercept Inspector requests.
        res.writeHead(502, { 'content-type': 'text/plain' }).end('Service worker script could not be prepared')
        return
      }
      const body = Buffer.concat([Buffer.from(SERVICE_WORKER_BYPASS), script])
      delete resHeaders.etag; delete resHeaders['content-encoding']; delete resHeaders['transfer-encoding']
      resHeaders['content-length'] = String(body.length)
      stats.workerBypasses = (stats.workerBypasses ?? 0) + 1
      res.writeHead(200, resHeaders).end(body)
    })
  }

  function upgrade(req, clientSocket, head, publicHost, origin) {
    // Sandbox mode has no WebSocket stubs: every upgrade is refused, including bundler HMR.
    if (sandbox) stats.sandboxRefusals = (stats.sandboxRefusals ?? 0) + 1
    if (sandbox || req.headers.host !== publicHost || blockedBackendPath(blockedApi, req, true)) { clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return }
    const upstream = connect(targetPort, targetHost)
    activeSockets.add(clientSocket); activeSockets.add(upstream)
    let closed = false
    const teardown = () => {
      if (closed) return
      closed = true
      activeSockets.delete(clientSocket); activeSockets.delete(upstream)
      clientSocket.destroy(); upstream.destroy()
    }
    clientSocket.on('error', teardown); clientSocket.on('close', teardown); upstream.on('close', teardown)
    upstream.on('error', () => {
      if (!closed && !clientSocket.destroyed && clientSocket.writable) clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      teardown()
    })
    upstream.on('connect', () => {
      stats.wsUpgrades++
      upstream.write(buildUpgradeRequest(req, targetHost, targetPort, origin))
      if (head?.length) { upstream.write(head); stats.wsFramesProxied++ }
      let upgraded = false
      let headerTail = Buffer.alloc(0)
      upstream.on('data', chunk => {
        if (upgraded) { stats.wsFramesProxied++; return }
        const combined = headerTail.length ? Buffer.concat([headerTail, chunk]) : chunk
        const end = combined.indexOf('\r\n\r\n')
        if (end >= 0) {
          upgraded = true; headerTail = Buffer.alloc(0)
          if (end + 4 < combined.length) stats.wsFramesProxied++
        } else headerTail = combined.subarray(Math.max(0, combined.length - 3))
      })
      clientSocket.on('data', () => { stats.wsFramesProxied++ })
      upstream.pipe(clientSocket); clientSocket.pipe(upstream)
    })
  }
  return { proxyHttp, upgrade, close() { for (const socket of activeSockets) socket.destroy() } }
}
