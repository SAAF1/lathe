import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { startProxyHost } from '../scripts/flow/proxy-host.mjs'
import { loadSandbox, SANDBOX_HEADER, stubFilePath } from '../scripts/flow/sandbox-guard.mjs'

const STUBS = { version: 1, collections: { items: { seed: [{ id: 1, name: 'Sample' }] } }, routes: [
  { method: 'GET', path: '/api/v1/items', collection: 'items', op: 'list' },
  { method: 'POST', path: '/api/v1/items', collection: 'items', op: 'create', fields: ['name'] },
] }

async function sandboxProxy(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-sandbox-proxy-')))
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  const upstreamHits = []
  const upstream = createServer((request, response) => {
    upstreamHits.push({ method: request.method, url: request.url, cookie: request.headers.cookie, authorization: request.headers.authorization, tag: request.headers[SANDBOX_HEADER] })
    if (request.url === '/') return response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=upstream; Path=/' })
      .end('<!doctype html><html><head><script>window.inline = 1</script></head><body><script src="/app.js"></script></body></html>')
    if (request.url === '/away') return response.writeHead(302, { location: 'http://example.invalid/collect' }).end()
    if (request.url === '/home') return response.writeHead(302, { location: '/' }).end()
    response.writeHead(request.url === '/mockServiceWorker.js' ? 404 : 200, { 'content-type': 'text/javascript', 'set-cookie': 'other=1' }).end('/* asset */')
  })
  const upgrades = []
  upstream.on('upgrade', (request, socket) => { upgrades.push(request.url); socket.destroy() })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const app = join(root, 'app')
  await mkdir(join(app, '.git'), { recursive: true })
  await writeFile(join(app, 'index.html'), '')
  await mkdir(join(stubFilePath(app), '..'), { recursive: true })
  await writeFile(stubFilePath(app), JSON.stringify(STUBS))
  const sandbox = await loadSandbox({ root: app, appRoot: app, api: ['/api'], upstreamOrigin: 'http://127.0.0.1:' + upstream.address().port, persist: false })
  const proxy = await startProxyHost({ targetPort: upstream.address().port, sandbox })
  assert.deepEqual(upstreamHits.splice(0).map(hit => hit.url), ['/mockServiceWorker.js'], 'startup checks for an MSW worker')
  t.after(async () => {
    await proxy.close()
    upstream.close()
    if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  const send = (method, path, headers = {}, body) => fetch(proxy.origin + path, { method, headers, body, redirect: 'manual' })
  return { proxy, sandbox, upstreamHits, upgrades, send }
}

test('sandbox HTML loses credentials upstream, gains a same-origin CSP and the frame tag script', async t => {
  const { upstreamHits, send } = await sandboxProxy(t)
  const response = await send('GET', '/', { cookie: 'sid=browser', authorization: 'Bearer token', accept: 'text/html', 'sec-fetch-dest': 'document', [SANDBOX_HEADER]: 'x' })
  const html = await response.text()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('set-cookie'), null)
  const csp = response.headers.get('content-security-policy')
  for (const directive of ["script-src 'self' 'unsafe-inline' 'unsafe-eval'", "connect-src 'self'", "form-action 'self'", "img-src 'self' data: blob:", "frame-src 'self'"]) assert.ok(csp.includes(directive), directive)
  assert.doesNotMatch(csp, /'nonce-/, 'sandbox CSP uses host-based script-src without nonces so inline scripts cannot propagate nonces to remote module imports')
  assert.ok(html.includes('<script>window.inline = 1</script>'), 'inline scripts are left untouched without nonce rewriting')
  assert.ok(html.indexOf('sandbox-frame.js') < html.indexOf('window.inline'), 'the frame script runs before app scripts')
  assert.deepEqual(upstreamHits.map(hit => [hit.cookie, hit.authorization, hit.tag]), [[undefined, undefined, undefined]])
})

test('every unstubbed write, API read, service worker, WebSocket and cross-host redirect is refused', async t => {
  const { upstreamHits, upgrades, send, proxy } = await sandboxProxy(t)
  const script = await (await send('GET', '/__inspector-flow/sandbox-frame.js')).text()
  const tag = /'(ls1\.[^']+)'/.exec(script)[1]
  const refused = [
    ['POST', '/auth/login', { [SANDBOX_HEADER]: tag }, '{}'],
    ['POST', '/graphql', { [SANDBOX_HEADER]: tag }, '{"operationName":"Drop"}'],
    ['DELETE', '/trpc/user.delete', { [SANDBOX_HEADER]: tag }],
    ['PUT', '/anything', {}, 'x'],
    ['POST', '/api/v1/items', {}, '{"name":"untagged"}'],
    ['GET', '/api/v1/secret-billing', { 'sec-fetch-dest': 'empty' }],
    ['GET', '/api/v1/secret-billing', { 'sec-fetch-dest': 'image' }],
    ['GET', '/session', { 'sec-fetch-dest': 'empty' }],
    ['GET', '/sw.js', { 'service-worker': 'script', 'sec-fetch-dest': 'serviceworker' }],
  ]
  for (const [method, path, headers, body] of refused) assert.equal((await send(method, path, headers, body)).status, 403, method + ' ' + path)
  assert.deepEqual(upstreamHits, [])
  const socket = connect(proxy.listenPort, '127.0.0.1')
  socket.write('GET /ws HTTP/1.1\r\nHost: localhost:' + proxy.listenPort + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
  const [reply] = await once(socket, 'data')
  socket.destroy()
  assert.match(String(reply), /^HTTP\/1\.1 403/)
  assert.deepEqual(upgrades, [])
  assert.equal((await send('GET', '/app.js', { 'sec-fetch-dest': 'script' })).status, 200)
  assert.equal((await send('GET', '/data.json', { 'sec-fetch-dest': 'empty' })).status, 200)
  assert.equal((await send('GET', '/away', { 'sec-fetch-dest': 'document' })).status, 403)
  assert.equal((await send('GET', '/home', { 'sec-fetch-dest': 'document' })).status, 302)
  assert.deepEqual(upstreamHits.map(hit => hit.url), ['/app.js', '/data.json', '/away', '/home'])
})

test('tagged frames write to their own store; the frame script and workspace pages carry a same-origin CSP', async t => {
  const { send, sandbox } = await sandboxProxy(t)
  const frame = await send('GET', '/__inspector-flow/sandbox-frame.js')
  assert.match(frame.headers.get('content-security-policy'), /connect-src 'self'/)
  const tag = /'(ls1\.[^']+)'/.exec(await frame.text())[1]
  assert.ok(sandbox.verifyTag(tag))
  assert.equal(sandbox.verifyTag(tag.slice(0, -2) + 'AA'), null)
  const created = await send('POST', '/api/v1/items', { [SANDBOX_HEADER]: tag, 'content-type': 'application/json' }, '{"name":"Mine","admin":true}')
  assert.equal(created.status, 201)
  assert.deepEqual(await created.json(), { name: 'Mine', id: 2 })
  assert.equal((await (await send('GET', '/api/v1/items', { [SANDBOX_HEADER]: tag })).json()).length, 2)
  assert.equal((await (await send('GET', '/api/v1/items')).json()).length, 1)
})

test('dotted API paths are not static files: /trpc/user.list is refused, never reaches the app server and is recorded', async t => {
  const { upstreamHits, send, sandbox } = await sandboxProxy(t)
  for (const path of ['/trpc/user.list?input=1', '/trpc/user.get', '/rpc/user.delete', '/graphql/schema.json'])
    assert.equal((await send('GET', path, { 'sec-fetch-dest': 'empty' })).status, 403, path)
  assert.deepEqual(upstreamHits, [])
  assert.ok(sandbox.report().unstubbed.some(entry => entry.method === 'GET' && entry.path === '/trpc/user.list'))
  assert.equal((await send('GET', '/locales/en.json', { 'sec-fetch-dest': 'empty' })).status, 200)
})
