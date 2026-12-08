import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serveWorkspaceAsset } from './workspace-assets.mjs'
import { flowPath } from '../../extension/flow-attachment.js'

const PROXY_API_PATH = flowPath + 'proxy-api'
const BRIDGE_PATH = flowPath + 'proxy-bridge.mjs'
const INJECT_TAG = '<script type="module" src="/__inspector-flow/proxy-bridge.mjs"></script>'
const MAX_API_BODY = 64_000
const ALWAYS_ALLOWED = new Set('ping load check colorCatalog spacingCatalog textStyleCatalog fontFamilyCatalog variablesCatalog inspectComponentCallSite save saveTextStyleDefinition saveButtonSize saveComponentProperty saveSharedPadding savePairedPadding saveSelectionPaint saveStroke saveTextStyle saveCornerRadii saveFlexLayout saveGap setPreviewVisibility removeEdit undo reset resetAll applyStatus'.split(' '))
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])
const DIRECT_WRITE_OPS = new Set(['applyToSource', 'undoSourceSnapshot', 'applyComponentProp'])
const DECODERS = { gzip: gunzipSync, 'x-gzip': gunzipSync, deflate: inflateSync, br: brotliDecompressSync }
const JSON_HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
const sendJson = (res, status, payload) => res.writeHead(status, JSON_HEADERS).end(JSON.stringify(payload))

let cachedBridgeAsset = null
async function defaultServeAsset(pathname, res) {
  if (serveWorkspaceAsset(pathname, res)) return true
  if (pathname !== BRIDGE_PATH) return false
  cachedBridgeAsset ??= await readFile(new URL('./proxy-bridge.mjs', import.meta.url))
  res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(cachedBridgeAsset)
  return true
}

const authority = (host, port) => (host === '::1' ? '[::1]' : host) + ':' + port

async function upstreamAddress(port) {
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

async function loadPinnedBinding(stateDir, targetHost, targetPort) {
  if (!stateDir) return null
  const bindings = JSON.parse(await readFile(join(stateDir, 'bindings.json'), 'utf8'))
  const candidates = [`http://127.0.0.1:${targetPort}`, `http://localhost:${targetPort}`, `http://${authority(targetHost, targetPort)}`]
  const matched = candidates.find(candidate => Object.hasOwn(bindings, candidate))
  const binding = matched && bindings[matched]
  if (!binding || !/^[a-f0-9-]{36}$/i.test(binding.id ?? '') || typeof binding.origin !== 'string' || typeof binding.source !== 'string') {
    throw Error(`No valid binding found in ${stateDir} for target port ${targetPort}`)
  }
  return { bindingId: binding.id, upstreamOrigin: binding.origin, sourceRoot: binding.source }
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

function injectBridge(html) {
  const lower = html.toLowerCase()
  const idx = lower.lastIndexOf('</body>') >= 0 ? lower.lastIndexOf('</body>') : lower.lastIndexOf('</head>')
  return idx >= 0 ? html.slice(0, idx) + INJECT_TAG + html.slice(idx) : html + INJECT_TAG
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

export async function startProxyHost(options = {}) {
  const {
    listenPort = 0, listenHost = 'localhost', targetPort, targetHost: requestedHost,
    stateDir, helperPort = 5188, allowDirectWrite = false, noAi = false, manualSave = false,
    serveAsset = defaultServeAsset,
  } = options
  if (!LOOPBACK_HOSTS.has(listenHost)) throw Error(`listenHost must be a loopback address, got: ${listenHost}`)
  if (requestedHost !== undefined && !LOOPBACK_HOSTS.has(requestedHost)) throw Error(`targetHost must be a loopback address, got: ${requestedHost}`)
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw Error('Expected a valid targetPort (1-65535)')
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) throw Error('Expected a valid listenPort (0-65535)')

  const targetHost = !requestedHost || requestedHost === 'localhost' ? await upstreamAddress(targetPort) : requestedHost
  const pinned = await loadPinnedBinding(stateDir, targetHost, targetPort)
  const stats = { httpRequests: 0, htmlInjections: 0, wsUpgrades: 0, wsFramesProxied: 0 }
  const activeSockets = new Set()
  let publicHost = ''
  let origin = ''

  async function handleProxyApi(req, res) {
    const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
    if (req.method !== 'POST' || req.headers.host !== publicHost || req.headers.origin !== origin || contentType !== 'application/json') {
      return sendJson(res, 403, { ok: false, error: 'Expected a same-origin proxy API request' })
    }
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_API_BODY) return sendJson(res, 413, { ok: false, error: 'Request too large' })
      chunks.push(chunk)
    }
    let message
    try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return sendJson(res, 400, { ok: false, error: 'Expected valid JSON' }) }
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') return sendJson(res, 400, { ok: false, error: 'Expected an Inspector operation' })
    if (DIRECT_WRITE_OPS.has(message.type)) {
      if (!allowDirectWrite) return sendJson(res, 403, { ok: false, error: 'Direct source writes require --allow-direct-write', code: 'DIRECT_WRITE_DISABLED' })
    } else if (!ALWAYS_ALLOWED.has(message.type)) return sendJson(res, 403, { ok: false, error: 'Unsupported proxy operation', code: 'OPERATION_DENIED' })
    if (!pinned) return sendJson(res, 503, { ok: false, error: 'Helper state directory not configured', code: 'HELPER_UNCONFIGURED' })
    let key
    try { key = (await readFile(join(stateDir, 'pairing-key'), 'utf8')).trim() } catch { return sendJson(res, 502, { ok: false, error: 'The paired Inspector helper pairing key is unavailable.', code: 'HELPER_OFFLINE' }) }
    const forwarded = { ...message, origin: pinned.upstreamOrigin, expectedBindingId: pinned.bindingId, ...(noAi ? { allowAiFallback: false } : {}) }
    let helperRes
    try {
      helperRes = await fetch(`http://127.0.0.1:${helperPort}/inspector`, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify(forwarded),
        signal: AbortSignal.timeout(DIRECT_WRITE_OPS.has(message.type) ? 50_000 : 10_000),
      })
    } catch {
      return sendJson(res, 502, { ok: false, error: 'The paired Inspector helper is offline. Restart it and reload to edit.', code: 'HELPER_OFFLINE' })
    }
    const result = await helperRes.json().catch(() => ({}))
    if (!helperRes.ok) return sendJson(res, helperRes.status, { ok: false, error: result.error || 'The paired Inspector rejected this change', code: result.code })
    let value = result.value
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      value = { ...value }
      delete value.file
      delete value.visualEvidence
      if (message.type === 'applyStatus') {
        value = {
          ...value,
          autoSave: Boolean(value.autoSave !== false && !manualSave),
          allowAiFallback: Boolean(value.allowAiFallback !== false && !noAi),
          allowDirectWrite: Boolean(allowDirectWrite),
          supported: Boolean(allowDirectWrite && value.supported),
        }
      }
    }
    sendJson(res, 200, { ok: true, value })
  }

  function proxyHttp(req, res) {
    const upstreamHeaders = { ...req.headers, host: authority(targetHost, targetPort) }
    if (req.method === 'GET' && String(req.headers.accept ?? '').toLowerCase().includes('text/html')) upstreamHeaders['accept-encoding'] = 'identity'
    const proxyReq = httpRequest({ hostname: targetHost, port: targetPort, path: req.url, method: req.method, headers: upstreamHeaders }, proxyRes => {
      const resHeaders = { ...proxyRes.headers }
      if (resHeaders.location) resHeaders.location = rewriteLocation(resHeaders.location, targetHost, targetPort, origin)
      const isHtml = req.method === 'GET' && String(resHeaders['content-type'] ?? '').toLowerCase().includes('text/html')
      if (!isHtml) { res.writeHead(proxyRes.statusCode ?? 502, resHeaders); proxyRes.pipe(res); return }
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
      proxyRes.on('error', () => res.destroy())
      proxyRes.on('end', () => {
        const raw = Buffer.concat(chunks)
        let decoded = raw
        try { if (Object.hasOwn(DECODERS, enc)) decoded = DECODERS[enc](raw) } catch {
          resHeaders['x-inspector-proxy-injection'] = 'decode-failed'
          res.writeHead(proxyRes.statusCode ?? 200, resHeaders).end(raw); return
        }
        const body = Buffer.from(injectBridge(decoded.toString('utf8')), 'utf8')
        delete resHeaders['content-length']; delete resHeaders.etag; delete resHeaders['content-encoding']
        stats.htmlInjections++
        res.writeHead(proxyRes.statusCode ?? 200, resHeaders).end(body)
      })
    })
    proxyReq.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }).end('Upstream unavailable'); else res.destroy() })
    req.on('aborted', () => proxyReq.destroy())
    req.pipe(proxyReq)
  }

  const server = createServer(async (req, res) => {
    if (req.headers.host !== publicHost) return sendJson(res, 403, { ok: false, error: 'Unexpected Host header' })
    stats.httpRequests++
    const pathname = new URL(req.url || '/', origin).pathname
    if (pathname === PROXY_API_PATH) return handleProxyApi(req, res)
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith(flowPath)) {
      if (await serveAsset(pathname, res)) return
      return res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found')
    }
    proxyHttp(req, res)
  })

  server.on('upgrade', (req, clientSocket, head) => {
    if (req.headers.host !== publicHost) { clientSocket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return }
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
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(listenPort, listenHost, () => { server.off('error', reject); resolve() })
  })
  const actualListenPort = server.address().port
  publicHost = authority(listenHost, actualListenPort)
  origin = `http://${publicHost}`
  const close = () => new Promise(resolve => {
    for (const socket of activeSockets) socket.destroy()
    activeSockets.clear()
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
  return { server, origin, listenPort: actualListenPort, targetPort, close, getStats: () => ({ ...stats }) }
}

function parseCliArgs(argv) {
  const opts = {}
  const valueFlags = { '--listen': ['listenPort', Number], '--listen-host': ['listenHost', String], '--target': ['targetPort', Number], '--target-host': ['targetHost', String], '--state': ['stateDir', String], '--helper-port': ['helperPort', Number] }
  const boolFlags = { '--allow-direct-write': 'allowDirectWrite', '--no-ai': 'noAi', '--manual-save': 'manualSave' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (Object.hasOwn(valueFlags, arg)) { const [key, cast] = valueFlags[arg]; opts[key] = cast(argv[++i]) }
    else if (Object.hasOwn(boolFlags, arg)) opts[boolFlags[arg]] = true
    else throw Error(`Unknown argument: ${arg}`)
  }
  return opts
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = parseCliArgs(process.argv.slice(2))
  try {
    const proxy = await startProxyHost(options)
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void proxy.close().then(() => process.exit(0)) })
    console.log(`Inspector proxy listening on ${proxy.origin}`)
    process.send?.({ origin: proxy.origin })
  } catch (error) {
    console.error(error.code === 'EADDRINUSE' ? 'Port ' + options.listenPort + ' is already in use. Choose another --port.' : error.message)
    process.exitCode = 1
  }
}
