import { request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import { flowPath } from '../../extension/flow-attachment.js'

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

function injectBridge(html, canvas) {
  const src = flowPath + 'proxy-bridge.mjs' + (canvas ? '?canvas' : '')
  const tag = '<script type="module" src="' + src + '"></script>'
  const lower = html.toLowerCase()
  const idx = lower.lastIndexOf('</body>') >= 0 ? lower.lastIndexOf('</body>') : lower.lastIndexOf('</head>')
  return idx >= 0 ? html.slice(0, idx) + tag + html.slice(idx) : html + tag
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

export function createPassThrough({ targetHost, targetPort, stats, canvas }) {
  const activeSockets = new Set()
  function proxyHttp(req, res, origin) {
    const upstreamHeaders = { ...req.headers, host: authority(targetHost, targetPort) }
    if (upstreamHeaders.origin === origin) upstreamHeaders.origin = 'http://' + upstreamHeaders.host
    if (req.method === 'GET' && String(req.headers.accept ?? '').toLowerCase().includes('text/html')) upstreamHeaders['accept-encoding'] = 'identity'
    const proxyReq = httpRequest({ hostname: targetHost, port: targetPort, path: req.url, method: req.method, headers: upstreamHeaders }, proxyRes => {
      const resHeaders = { ...proxyRes.headers }
      if (canvas) canvasFrameHeaders(resHeaders)
      proxyRes.on('error', () => res.destroy())
      res.on('close', () => proxyRes.destroy())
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
      proxyRes.on('end', () => {
        const raw = Buffer.concat(chunks)
        let decoded = raw
        try { if (Object.hasOwn(DECODERS, enc)) decoded = DECODERS[enc](raw) } catch {
          resHeaders['x-inspector-proxy-injection'] = 'decode-failed'
          res.writeHead(proxyRes.statusCode ?? 200, resHeaders).end(raw); return
        }
        const body = Buffer.from(injectBridge(decoded.toString('utf8'), canvas), 'utf8')
        delete resHeaders['content-length']; delete resHeaders.etag; delete resHeaders['content-encoding']
        stats.htmlInjections++
        res.writeHead(proxyRes.statusCode ?? 200, resHeaders).end(body)
      })
    })
    proxyReq.on('error', () => { if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' }).end('Upstream unavailable'); else res.destroy() })
    req.on('aborted', () => proxyReq.destroy())
    req.pipe(proxyReq)
  }

  function upgrade(req, clientSocket, head, publicHost, origin) {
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
  }
  return { proxyHttp, upgrade, close() { for (const socket of activeSockets) socket.destroy() } }
}
