// Lathe UI workbench: serves Lathe's own Canvas, Inspector panel and Design System Sheet as an
// ordinary loopback app, so an outer Lathe can open it with Proxy-Canvas and edit Lathe's UI.
// Every request reads the source from disk, so a reload after `git pull` shows the new code.
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { inspectorModules } from '../../extension/inspector-modules.js'
import { assets } from '../flow/workspace-assets.mjs'
import { canvasMap, designSystemModule, designSystemPage, designSystemSheet, indexPage, inspectorFrameBootstrap,
  inspectorFramePage, inspectorPage, placeholderPage } from './fixtures.mjs'

const flowDir = new URL('../flow/', import.meta.url)
const extensionDir = new URL('../../extension/', import.meta.url)
const loopback = new Set(['127.0.0.1', 'localhost', '[::1]'])
const frameModules = inspectorModules.filter(file => file !== 'bridge.js')
const textType = /^text\/|javascript/

// Fixture adaptations applied to every inner text asset, never to the files on disk:
// - The inner Canvas dock is renamed, so Outer Lathe does not skip it as its own chrome.
// - Inner storage keys gain a workbench prefix. Inner and Outer Lathe share one origin through the proxy,
//   and must not overwrite each other's reload view, canvas background or sheet mode.
const adapt = text => text.replaceAll('localhost-inspector-dock', 'workbench-inspector-dock')
  .replace(/(['"])(inspector[A-Z]\w*:?|localhost-inspector\.(?:canvas-background|pending-destination))\1/g, '$1workbench.$2$1')

const headers = type => ({ 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
const send = (response, status, type, body) => response.writeHead(status, headers(type)).end(body)
const notFound = response => send(response, 404, 'text/plain', 'Not found')

async function sendFile(response, url, type, transform = text => text) {
  const data = await readFile(url)
  send(response, 200, type, textType.test(type) ? transform(adapt(data.toString('utf8'))) : data)
}

// Fixture adaptation: the inner map's origin is the page that asked for it, after a loopback check.
// Opened directly it is this server; opened through Outer Lathe's proxy it is the proxy's public origin.
function requestOrigin(request, host) {
  const referer = URL.parse(request.headers.referer ?? '')
  if (referer?.protocol === 'http:' && loopback.has(referer.hostname)) return referer.origin
  return 'http://' + host.host
}

const defaultCanvasView = html => html.replace('<meta charset="utf-8">',
  '<meta charset="utf-8"><script>if(!location.hash)history.replaceState(null,"",location.pathname+location.search+"#context=1&frame=home&view=canvas")</script>')

// Workspace files live under /canvas/ and /design-system/; never under Lathe's reserved flow path.
function serveWorkspaceFile(response, name, transform) {
  const asset = assets.get(name)
  return asset ? sendFile(response, new URL(asset[0], flowDir), asset[1], transform) : notFound(response)
}

async function handle(request, response) {
  const host = URL.parse('http://' + request.headers.host)
  if (!host || !loopback.has(host.hostname)) return send(response, 403, 'text/plain', 'Expected a loopback Host header')
  const { pathname } = new URL(request.url, 'http://' + host.host)
  if (pathname.startsWith('/__inspector-flow/')) return notFound(response)
  if (pathname === '/design-system/api/design-system') {
    if (request.method === 'GET') return send(response, 200, 'application/json', JSON.stringify({ ok: true, value: designSystemSheet }))
    return send(response, 405, 'application/json', JSON.stringify({ ok: false, error: 'The workbench sheet is read-only.' }))
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') return send(response, 405, 'text/plain', 'Method not allowed')
  if (pathname === '/') return send(response, 200, 'text/html', indexPage)
  if (pathname === '/canvas' || pathname === '/design-system') return response.writeHead(302, { location: pathname + '/' }).end()
  if (pathname === '/canvas/') return serveWorkspaceFile(response, '', defaultCanvasView)
  if (pathname === '/canvas/map.json') return send(response, 200, 'application/json', JSON.stringify(canvasMap(requestOrigin(request, host))))
  if (pathname === '/canvas/previews.json') return notFound(response)
  if (pathname === '/canvas/review-context') return send(response, 200, 'application/json', JSON.stringify({ ok: true, value: { sections: [], variants: [] } }))
  if (pathname.startsWith('/canvas/')) return serveWorkspaceFile(response, pathname.slice('/canvas/'.length))
  if (pathname === '/design-system/') return send(response, 200, 'text/html', designSystemPage)
  if (pathname === '/design-system/workbench-design-system.mjs') return send(response, 200, 'text/javascript', designSystemModule)
  if (pathname.startsWith('/design-system/')) return serveWorkspaceFile(response, pathname.slice('/design-system/'.length))
  if (pathname === '/inspector') return send(response, 200, 'text/html', inspectorPage)
  if (pathname === '/inspector-frame') return send(response, 200, 'text/html', inspectorFramePage(frameModules))
  if (pathname === '/inspector-assets/workbench-frame.js') return send(response, 200, 'text/javascript', '(' + inspectorFrameBootstrap + ')()\n')
  if (pathname === '/inspector-assets/inter-latin.woff2') return sendFile(response, new URL('assets/inter-latin.woff2', extensionDir), 'font/woff2')
  const module = pathname.slice('/inspector-assets/'.length)
  if (pathname.startsWith('/inspector-assets/') && frameModules.includes(module)) return sendFile(response, new URL(module, extensionDir), 'text/javascript')
  if (pathname.startsWith('/placeholder/')) {
    const body = placeholderPage(pathname.slice('/placeholder/'.length))
    return body ? send(response, 200, 'text/html', body) : notFound(response)
  }
  notFound(response)
}

export async function startWorkbench({ port = 5490 } = {}) {
  const server = createServer((request, response) => {
    handle(request, response).catch(error => {
      if (!response.headersSent) send(response, 500, 'text/plain', error.message)
      else response.destroy()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve() })
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  const close = () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()) })
  return { server, origin, port: server.address().port, close }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { port: { type: 'string' } } })
  const port = Number(values.port ?? process.env.PORT ?? 5490)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Supply a port between 0 and 65535')
  try {
    const workbench = await startWorkbench({ port })
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void workbench.close().then(() => process.exit(0)) })
    console.log(JSON.stringify({ ok: true, origin: workbench.origin, port: workbench.port }))
    process.send?.({ origin: workbench.origin, port: workbench.port })
  } catch (error) {
    console.error(error.code === 'EADDRINUSE' ? 'Port ' + port + ' is already in use. Choose another --port.' : error.message)
    process.exitCode = 1
  }
}
