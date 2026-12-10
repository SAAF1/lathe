import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { project as inspectorRoot } from '../../scripts/check-modules.mjs'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { captureContext, captureGuard, unmockedApis } from '../../scripts/flow/capture-context.mjs'
import { privateRepoState } from '../../scripts/flow/repo-config.mjs'
import { fixture } from './fixtures/proxy-project.mjs'

const exec = promisify(execFile)
const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

async function syntheticRepo(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-synthetic-backend-')))
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  t.after(async () => {
    if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  const app = join(root, 'app')
  await mkdir(join(app, '.git'), { recursive: true })
  await writeFile(join(app, 'index.html'), '')
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state') }
  const setPrivate = async config => {
    await mkdir(privateRepoState(app), { recursive: true })
    await writeFile(join(privateRepoState(app), 'config.json'), JSON.stringify(config))
  }
  return { root, app, env, setPrivate }
}

// The page opens a socket on a forwarded path (/ws) and one the dev server owns (/hmr).
function socketApp(upgrades) {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><body><script>' +
      'for (const path of ["/ws/feed", "/hmr"]) new WebSocket("ws://" + location.host + path)</script></body>')
  })
  // Upgraded sockets leave the HTTP server's books, so teardown destroys them itself.
  server.sockets = new Set()
  server.on('upgrade', (request, socket) => {
    upgrades.push(request.url)
    server.sockets.add(socket)
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    socket.on('error', () => socket.destroy())
  })
  return server
}

test('synthetic capture blocks a forwarded same-origin WebSocket unless a private syntheticApi attests a literal loopback target', { timeout: 60000 }, async t => {
  const { app, setPrivate } = await syntheticRepo(t)
  const upgrades = []
  const server = socketApp(upgrades)
  const origin = await listen(server)
  t.after(() => {
    for (const socket of server.sockets) socket.destroy()
    server.closeAllConnections()
    return new Promise(done => server.close(done))
  })
  await writeFile(join(app, '.proxyrc.json'), JSON.stringify({ '/ws': { target: 'ws://localhost:4999', ws: true } }))
  const browser = await launchBrowser()
  t.after(() => browser.close())
  async function sockets(config) {
    await setPrivate(config)
    upgrades.length = 0
    const guard = await captureGuard(app, origin)
    const context = await captureContext(browser, origin, { width: 800, height: 600 }, 1, { allowSameOriginWebSocket: true, guard })
    try {
      const page = await context.newPage()
      await page.goto(origin + '/')
      await page.waitForFunction(() => performance.getEntriesByType('navigation')[0]?.loadEventEnd > 0)
      // The /hmr upgrade always arrives; give the forwarded one the same chance.
      for (let i = 0; i < 40 && !upgrades.includes('/hmr'); i++) await new Promise(done => setTimeout(done, 50))
      await new Promise(done => setTimeout(done, 300))
      return { upgrades: [...upgrades].sort(), unmocked: unmockedApis(guard).map(row => row.method + ' ' + row.path) }
    } finally { await context.close() }
  }
  assert.deepEqual(await sockets({ data: 'synthetic' }), { upgrades: ['/hmr'], unmocked: ['WEBSOCKET /ws/feed'] })
  assert.deepEqual(await sockets({ data: 'synthetic', syntheticApi: ['/ws'] }), { upgrades: ['/hmr', '/ws/feed'], unmocked: [] })
  await writeFile(join(app, '.proxyrc.json'), JSON.stringify({ '/ws': { target: 'wss://realtime.example.com', ws: true } }))
  await setPrivate({ data: 'synthetic', syntheticApi: ['/ws'] })
  await assert.rejects(captureGuard(app, origin), /syntheticApi refused: \/ws is forwarded by \/ws \(\.proxyrc\.json\)/)
})

test('--sign-in stops at once when the app\'s sign-in call is blocked, and lists other blocked calls on timeout', { timeout: 60000 }, async t => {
  const { app, env, setPrivate } = await syntheticRepo(t)
  const server = createServer((request, response) => {
    const call = request.url === '/auth-page' ? '/api/auth/login' : '/api/telemetry'
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><h1>Sign in</h1><input type="password">' +
      '<script>fetch("' + call + '", { method: "POST" }).catch(() => {})</script>')
  })
  const origin = await listen(server)
  t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)) })
  await writeFile(join(app, '.proxyrc.json'), JSON.stringify({ '/api': { target: 'https://staging.example.com' } }))
  await setPrivate({ data: 'synthetic' })
  const signIn = (path, timeout) => exec(process.execPath, [join(inspectorRoot, 'scripts/flow/sign-in.mjs'), app, origin + path, '--headless', '--timeout', String(timeout)], { env, timeout: 45000 })
  const started = Date.now()
  await assert.rejects(signIn('/auth-page', 120), error => {
    assert.match(error.stdout, /Blocked POST \/api\/auth\/login \(\.proxyrc\.json\)/)
    assert.match(error.stderr, /Sign-in stopped: the app's sign-in call POST \/api\/auth\/login was blocked .*set syntheticApi '\["\/api"\]'/)
    return true
  })
  assert.ok(Date.now() - started < 30000, 'a blocked sign-in call fails fast instead of waiting out the timeout')
  await assert.rejects(signIn('/telemetry-page', 2), error => {
    assert.equal(error.stdout.match(/Blocked POST \/api\/telemetry/g)?.length, 1, 'each blocked path is printed once')
    assert.match(error.stderr, /Sign-in did not finish within 2 seconds\. Nothing was saved\. Blocked backend calls seen: POST \/api\/telemetry \(\.proxyrc\.json\)/)
    return true
  })
})

const post = (url, headers, method = 'POST') => new Promise((resolve, reject) => {
  const request = httpRequest(url, { method, headers }, response => {
    const chunks = []
    response.on('data', chunk => chunks.push(chunk))
    response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString() }))
  })
  request.on('error', reject)
  request.end(method === 'POST' ? '{}' : undefined)
})

test('Proxy-Canvas shares the saved synthetic sign-in once after an auth redirect, behind strict same-origin checks', { timeout: 120000 }, async t => {
  const { root, origin, target, create, open } = await fixture(t)
  const { repo } = await create('signed', { appFile: './signin-proxy-app.mjs' })
  const state = join(root, 'state', 'projects', createHash('sha256').update(repo).digest('hex').slice(0, 16))
  await mkdir(state, { recursive: true })
  const saveSession = value => writeFile(join(state, 'storage-state.json'), JSON.stringify({
    // The sign-in ran on the upstream 127.0.0.1 address; Proxy-Canvas serves the app on localhost.
    cookies: [{ name: 'session', value, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' },
      { name: 'ads', value: 'x', domain: '.ads.example.com', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
    origins: [{ origin: target, localStorage: [{ name: 'profile', value: 'Sample User' }] }],
  }))
  await saveSession('sample')
  await writeFile(join(state, 'config.json'), JSON.stringify({ data: 'synthetic', signIn: { storageState: 'storage-state.json' } }))
  const canvas = join(root, 'canvas')
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: target, connections: [], viewport: { width: 900, height: 600 },
    frames: [{ id: 'home', route: '/', label: 'Home', heading: 'Home', steps: [], checkpoint: [], checkpointVersion: 2 },
      { id: 'account', route: '/account', label: 'Account', heading: 'Account', steps: [], checkpoint: [], checkpointVersion: 2 }] }))
  const launcher = await open(repo, ['--approve-commands', '--canvas', canvas])
  assert.equal(launcher.ready.mode, 'proxy-canvas')
  const endpoint = origin + '/__inspector-flow/saved-sign-in'
  const good = { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json; charset=utf-8' }
  assert.equal((await post(endpoint, good, 'GET')).status, 404)
  assert.equal((await post(endpoint, { ...good, origin: 'http://evil.example' })).status, 403)
  assert.equal((await post(endpoint, { ...good, 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await post(endpoint, { origin, 'content-type': 'application/json' })).status, 403, 'Sec-Fetch-Site is required')
  assert.equal((await post(endpoint, { ...good, 'content-type': 'text/plain' })).status, 403)
  const shared = await post(endpoint, good)
  assert.equal(shared.status, 200)
  assert.equal(shared.headers['cache-control'], 'no-store')
  assert.deepEqual(shared.headers['set-cookie'], ['session=sample; Path=/; HttpOnly; Secure; SameSite=Lax'], 'host-only, loopback only')
  assert.deepEqual(JSON.parse(shared.body), { ok: true, cookiesApplied: 1, localStorage: [{ name: 'profile', value: 'Sample User' }] })

  const browser = await launchBrowser()
  t.after(() => browser.close())
  async function openAccount() {
    const context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const posts = []
    page.on('request', request => { if (request.url().endsWith('/saved-sign-in')) posts.push(request.method()) })
    await page.goto(origin + '/__inspector-flow/')
    await page.locator('#flow-toggle').click()
    await page.locator('[data-frame="account"]').press('Enter')
    return { context, page, errors, posts }
  }
  const signedIn = await openAccount()
  try {
    const frame = signedIn.page.frameLocator('#app-preview')
    await frame.getByRole('heading', { name: 'Account' }).waitFor()
    await frame.getByText('Profile: Sample User').waitFor()
    assert.deepEqual(signedIn.posts, ['POST'], 'the saved sign-in is requested once')
    assert.deepEqual((await signedIn.context.cookies(origin)).map(cookie => [cookie.name, cookie.domain, cookie.secure]), [['session', 'localhost', true]])
    assert.deepEqual(signedIn.errors, [])
  } finally { await signedIn.context.close() }

  // A saved session the app no longer accepts is tried once, then reported.
  await saveSession('expired')
  const stale = await openAccount()
  try {
    await stale.page.locator('#notice').filter({ hasText: 'Saved sign-in expired — rerun --sign-in' }).waitFor()
    await stale.page.locator('#notice .notice-action').filter({ hasText: 'Open App to sign in' }).waitFor()
    assert.deepEqual(stale.posts, ['POST'])
  } finally { await stale.context.close() }

  await rm(join(state, 'storage-state.json'))
  assert.equal((await post(endpoint, good)).status, 404, 'no saved session, nothing to share')
})
