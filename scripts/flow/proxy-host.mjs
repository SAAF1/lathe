import { createServer } from 'node:http'
import { helperClient } from './helper-client.mjs'
import { authority, createPassThrough, upstreamAddress } from './http-passthrough.mjs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serveWorkspaceAsset } from './workspace-assets.mjs'
import { flowPath } from './flow-path.mjs'
import { frameScript, workspaceCsp } from './sandbox-guard.mjs'

const PROXY_API_PATH = flowPath + 'proxy-api'
const BRIDGE_PATH = flowPath + 'proxy-bridge.mjs'
const SANDBOX_FRAME_PATH = flowPath + 'sandbox-frame.js'
const MAX_API_BODY = 64_000
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])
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

async function loadPinnedBinding(stateDir, targetHost, targetPort) {
  if (!stateDir) return null
  const bindings = JSON.parse(await readFile(join(stateDir, 'bindings.json'), 'utf8'))
  const candidates = [`http://127.0.0.1:${targetPort}`, `http://localhost:${targetPort}`, `http://${authority(targetHost, targetPort)}`]
  const matched = candidates.find(candidate => Object.hasOwn(bindings, candidate))
  const binding = matched && bindings[matched]
  if (!binding || !/^[a-f0-9-]{36}$/i.test(binding.id ?? '') || typeof binding.origin !== 'string' || typeof binding.source !== 'string') {
    throw Error(`No valid binding found in ${stateDir} for target port ${targetPort}`)
  }
  return binding
}

export async function startProxyHost(options = {}) {
  const {
    listenPort = 0, listenHost = 'localhost', targetPort, targetHost: requestedHost,
    stateDir, helperPort = 5188, allowDirectWrite = false, noAi = false, manualSave = false,
    serveAsset = defaultServeAsset, canvasRequest, blockedApi = [], sandbox = null,
  } = options
  if (!LOOPBACK_HOSTS.has(listenHost)) throw Error(`listenHost must be a loopback address, got: ${listenHost}`)
  if (requestedHost !== undefined && !LOOPBACK_HOSTS.has(requestedHost)) throw Error(`targetHost must be a loopback address, got: ${requestedHost}`)
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) throw Error('Expected a valid targetPort (1-65535)')
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) throw Error('Expected a valid listenPort (0-65535)')

  const targetHost = !requestedHost || requestedHost === 'localhost' ? await upstreamAddress(targetPort) : requestedHost
  const pinned = await loadPinnedBinding(stateDir, targetHost, targetPort)
  const forward = helperClient(stateDir, pinned, { helperPort, allowDirectWrite, noAi, manualSave })
  const stats = { httpRequests: 0, htmlInjections: 0, wsUpgrades: 0, wsFramesProxied: 0 }
  const transport = createPassThrough({ targetHost, targetPort, stats, canvas: Boolean(canvasRequest), blockedApi, sandbox })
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
    try {
      sendJson(res, 200, { ok: true, value: await forward(message) })
    } catch (error) {
      sendJson(res, error.status ?? 502, { ok: false, error: error.message, code: error.code })
    }
  }

  const server = createServer(async (req, res) => {
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) return sendJson(res, 400, { ok: false, error: 'Expected a local path' })
    if (req.headers.host !== publicHost && ['GET', 'HEAD'].includes(req.method) &&
        ['127.0.0.1', 'localhost'].some(host => req.headers.host === authority(host, server.address().port))) {
      if (canvasRequest && req.url === flowPath + 'map.json') res.setHeader('x-inspector-canonical-host', listenHost)
      return res.writeHead(307, { location: origin + req.url }).end()
    }
    if (req.headers.host !== publicHost) return sendJson(res, 403, { ok: false, error: 'Unexpected Host header' })
    stats.httpRequests++
    const address = URL.parse(req.url, origin)
    if (address?.origin !== origin) return sendJson(res, 400, { ok: false, error: 'Expected a local path' })
    const pathname = address.pathname
    if (pathname === PROXY_API_PATH) return handleProxyApi(req, res)
    if (sandbox && pathname.startsWith(flowPath)) {
      // Guardrail: see docs/decisions/sandbox-declarative.md
      res.setHeader('content-security-policy', workspaceCsp)
      if (pathname === SANDBOX_FRAME_PATH && req.method === 'GET') {
        return res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
          .end(await frameScript(sandbox))
      }
    }
    if (canvasRequest && pathname.startsWith(flowPath) && pathname !== BRIDGE_PATH) return canvasRequest(req, res)
    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith(flowPath)) {
      if (await serveAsset(pathname, res)) return
      return res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found')
    }
    transport.proxyHttp(req, res, origin)
  })

  server.on('upgrade', (req, socket, head) => transport.upgrade(req, socket, head, publicHost, origin))

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(listenPort, listenHost === 'localhost' ? '127.0.0.1' : listenHost, () => { server.off('error', reject); resolve() })
  })
  const actualListenPort = server.address().port
  publicHost = authority(listenHost, actualListenPort)
  origin = `http://${publicHost}`
  const close = () => new Promise(resolve => {
    transport.close()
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
