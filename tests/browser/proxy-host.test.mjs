import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { chromium } from 'playwright'
import { applyJournalOperation, journalSnapshot, requireRevision } from '../../journal-operations.mjs'
import { journalValidators } from '../../journal-records.mjs'
import { startProxyHost } from '../../scripts/flow/proxy-host.mjs'
import { fixture } from './fixture.mjs'

const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

function encodeWsTextFrame(text) {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length >= 126) throw Error('Test WS frame helper only supports <126 byte messages')
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
}

function attachWsEchoServer(server, onUpgrade) {
  const sockets = new Set()
  server.on('upgrade', (req, socket) => {
    onUpgrade?.(req)
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1').update(key + WS_MAGIC).digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => sockets.delete(socket))
    let buf = Buffer.alloc(0)
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f
        const masked = Boolean(buf[1] & 0x80)
        const len = buf[1] & 0x7f
        const offset = 2 + (masked ? 4 : 0)
        if (len >= 126 || buf.length < offset + len) break
        const payload = Buffer.alloc(len)
        if (masked) {
          const mask = buf.subarray(2, 6)
          for (let i = 0; i < len; i++) payload[i] = buf[offset + i] ^ mask[i % 4]
        } else {
          buf.copy(payload, 0, offset, offset + len)
        }
        buf = buf.subarray(offset + len)
        if (opcode === 0x8) { socket.end(); break }
        if (opcode === 0x1) socket.write(encodeWsTextFrame('hmr-ack:' + payload.toString('utf8')))
      }
    })
  })
  return () => { for (const s of sockets) s.destroy(); sockets.clear() }
}

async function createTestEnv(proxyOptions = {}) {
  const wsRequests = []
  const uploadedRequests = []
  const upstream = createServer(async (req, res) => {
    if (req.url === '/') {
      const html = `<!doctype html><html><head><title>App</title></head><body>${fixture.replace(/^<!doctype html>/i, '')}</body></html>`
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', etag: '"v1"', 'content-length': String(Buffer.byteLength(html)) })
      res.end(html)
      return
    }
    if (req.url === '/signin') {
      res.writeHead(401, { 'content-type': 'text/html' }).end('<h1>Sign in</h1>')
      return
    }
    if (req.url === '/gzip') {
      const html = '<!doctype html><html><head></head><body><main id="gz">Gzipped</main></body></html>'
      const gz = gzipSync(Buffer.from(html, 'utf8'))
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', etag: '"gz1"', 'content-length': String(gz.length) })
      res.end(gz)
      return
    }
    if (req.url === '/csp-none') {
      const html = '<!doctype html><html><body><p>Strict CSP</p></body></html>'
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "script-src 'none'",
        etag: '"csp1"',
        'content-length': String(Buffer.byteLength(html)),
      })
      res.end(html)
      return
    }
    if (req.url === '/csp-nonce') {
      const html = '<!doctype html><html><body><p>Nonce CSP</p></body></html>'
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "script-src 'nonce-abc123'",
      })
      res.end(html)
      return
    }
    if (req.url === '/redirect') {
      res.writeHead(302, {
        location: `http://127.0.0.1:${upstream.address().port}/after?ok=1`,
        'set-cookie': ['session=abc; Path=/', 'theme=dark; Path=/'],
      })
      res.end()
      return
    }
    if (req.url === '/api/upload' && req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      uploadedRequests.push({
        method: req.method,
        contentType: req.headers['content-type'],
        token: req.headers['x-upload-token'],
        body,
      })
      res.writeHead(201, { 'content-type': 'application/json', 'x-upstream-echo': 'raw-ok' })
      res.end(JSON.stringify({ receivedBytes: body.length, sha256: createHash('sha256').update(body).digest('hex') }))
      return
    }
    if (req.url === '/vite-dep.js') {
      res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'max-age=31536000,immutable' })
      res.end('export const dep = 1\n')
      return
    }
    res.writeHead(404).end('Not found')
  })
  const closeWsSockets = attachWsEchoServer(upstream, req => wsRequests.push({ url: req.url, host: req.headers.host, origin: req.headers.origin }))
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const targetPort = upstream.address().port
  const upstreamOrigin = `http://127.0.0.1:${targetPort}`

  const stateDir = await mkdtemp(join(tmpdir(), 'proxy-host-test-'))
  const pairingKey = 'secret-pairing-key-' + randomUUID()
  const bindingId = randomUUID()
  await writeFile(join(stateDir, 'pairing-key'), pairingKey + '\n', { mode: 0o600 })
  await writeFile(join(stateDir, 'bindings.json'), JSON.stringify({
    [upstreamOrigin]: { id: bindingId, origin: upstreamOrigin, source: stateDir },
  }))

  const helperRequests = []
  const journal = { version: 2, revision: 0, edits: [] }
  const routeKey = route => route
  const validators = journalValidators(routeKey)
  const helper = createServer(async (req, res) => {
    const reply = (status, data) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
    if (req.headers.authorization !== 'Bearer ' + pairingKey) return reply(403, { error: 'Pairing required' })
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    helperRequests.push(msg)
    if (msg.type === 'ping') return reply(200, { value: true })
    if (msg.type === 'check') return reply(200, { value: { id: bindingId, visualEvidence: true } })
    if (msg.type === 'colorCatalog' || msg.type === 'spacingCatalog' || msg.type === 'textStyleCatalog') return reply(200, { value: null })
    if (msg.type === 'fontFamilyCatalog') return reply(200, { value: [] })
    if (msg.type === 'variablesCatalog') return reply(200, { value: { colors: [], spacing: [], fontFamilies: [], textStyles: [], components: [] } })
    if (msg.type === 'applyStatus') return reply(200, { value: { status: 'idle', supported: true, autoSave: proxyOptions.helperAutoSave ?? true, appliedIds: [], snapshots: [], skipped: [], error: null } })
    if (msg.type === 'applyToSource' || msg.type === 'applyComponentProp') {
      return reply(200, { value: { status: 'applied', appliedIds: [], file: '/secret/path.json', visualEvidence: true, allowAiFallback: msg.allowAiFallback } })
    }
    if (msg.type === 'load') return reply(200, { value: journalSnapshot(msg, journal, routeKey, null) })
    try {
      requireRevision(msg, journal)
      const { value } = await applyJournalOperation(msg, journal, { validators, journalRoute: routeKey })
      return reply(200, { value: { file: '/secret/journal.json', visualEvidence: true, ...value } })
    } catch (error) {
      return reply(409, { error: error.message, code: error.code ?? 'WRITE_REJECTED' })
    }
  })
  await new Promise(resolve => helper.listen(0, '127.0.0.1', resolve))
  const helperPort = helper.address().port

  const proxy = await startProxyHost({
    listenPort: 0,
    listenHost: 'localhost',
    targetPort,
    targetHost: '127.0.0.1',
    stateDir,
    helperPort,
    ...proxyOptions,
  })

  const close = async () => {
    await proxy.close()
    closeWsSockets()
    await Promise.all([
      new Promise(resolve => { upstream.closeAllConnections?.(); upstream.close(resolve) }),
      new Promise(resolve => { helper.closeAllConnections?.(); helper.close(resolve) }),
    ])
    await rm(stateDir, { recursive: true, force: true })
  }

  return { proxy, targetPort, upstreamOrigin, bindingId, pairingKey, helperRequests, wsRequests, uploadedRequests, journal, close }
}

function rawHttpRequest({ host, port, method = 'GET', path = '/', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: host, port, method, path, headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (body) req.write(body)
    req.end()
  })
}

test('HTML injection strips stale headers, handles gzipped HTML, and rewrites redirects', async () => {
  const env = await createTestEnv()
  try {
    const htmlRes = await fetch(env.proxy.origin + '/', { headers: { accept: 'text/html' } })
    assert.equal(htmlRes.status, 200)
    assert.equal(htmlRes.headers.get('etag'), null)
    assert.equal(htmlRes.headers.get('content-length'), null)
    const html = await htmlRes.text()
    assert.match(html, /<script type="module" src="\/__inspector-flow\/proxy-bridge\.mjs"><\/script><\/body>/)
    assert.equal(html.includes(env.pairingKey), false)

    const gzRes = await fetch(env.proxy.origin + '/gzip', { headers: { accept: 'text/html' } })
    assert.equal(gzRes.status, 200)
    assert.equal(gzRes.headers.get('content-encoding'), null)
    assert.equal(gzRes.headers.get('etag'), null)
    const gzHtml = await gzRes.text()
    assert.match(gzHtml, /Gzipped/)
    assert.match(gzHtml, /<script type="module" src="\/__inspector-flow\/proxy-bridge\.mjs"><\/script><\/body>/)

    const redirRes = await fetch(env.proxy.origin + '/redirect', { redirect: 'manual' })
    assert.equal(redirRes.status, 302)
    assert.equal(redirRes.headers.get('location'), `${env.proxy.origin}/after?ok=1`)
    assert.deepEqual(redirRes.headers.getSetCookie(), ['session=abc; Path=/', 'theme=dark; Path=/'])
    const depRes = await fetch(env.proxy.origin + '/vite-dep.js')
    assert.equal(depRes.status, 200)
    assert.equal(depRes.headers.get('cache-control'), 'no-cache')
    assert.equal(env.proxy.getStats().htmlInjections, 2)
  } finally { await env.close() }
})

test('streaming POST /api/upload forwards raw binary body and headers untouched', async () => {
  const env = await createTestEnv()
  try {
    const payload = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x10, 0x20, ...Buffer.from('raw-stream-payload-12345')])
    const expectedSha = createHash('sha256').update(payload).digest('hex')
    const res = await fetch(env.proxy.origin + '/api/upload', {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'x-upload-token': 'tok-987' },
      body: payload,
    })
    assert.equal(res.status, 201)
    assert.equal(res.headers.get('x-upstream-echo'), 'raw-ok')
    assert.deepEqual(await res.json(), { receivedBytes: payload.length, sha256: expectedSha })
    assert.equal(env.uploadedRequests.length, 1)
    assert.equal(env.uploadedRequests[0].contentType, 'application/octet-stream')
    assert.equal(env.uploadedRequests[0].token, 'tok-987')
    assert.deepEqual(env.uploadedRequests[0].body, payload)
  } finally { await env.close() }
})

test('strict CSP is preserved untouched and skips script injection with diagnostic header', async () => {
  const env = await createTestEnv()
  try {
    const noneRes = await fetch(env.proxy.origin + '/csp-none', { headers: { accept: 'text/html' } })
    assert.equal(noneRes.status, 200)
    assert.equal(noneRes.headers.get('content-security-policy'), "script-src 'none'")
    assert.equal(noneRes.headers.get('x-inspector-proxy-injection'), 'blocked-by-csp')
    assert.equal(noneRes.headers.get('etag'), '"csp1"')
    const noneHtml = await noneRes.text()
    assert.equal(noneHtml, '<!doctype html><html><body><p>Strict CSP</p></body></html>')
    assert.equal(noneHtml.includes('proxy-bridge.mjs'), false)

    const nonceRes = await fetch(env.proxy.origin + '/csp-nonce', { headers: { accept: 'text/html' } })
    assert.equal(nonceRes.headers.get('content-security-policy'), "script-src 'nonce-abc123'")
    assert.equal(nonceRes.headers.get('x-inspector-proxy-injection'), 'blocked-by-csp')
    assert.equal((await nonceRes.text()).includes('proxy-bridge.mjs'), false)
    assert.equal(env.proxy.getStats().htmlInjections, 0)
  } finally { await env.close() }
})

test('proxy-host rejects non-loopback hosts and preserves helper --manual-save opt-out', async () => {
  await assert.rejects(startProxyHost({ listenHost: '0.0.0.0', targetPort: 1235 }), /loopback/)
  await assert.rejects(startProxyHost({ targetHost: '192.168.1.5', targetPort: 1235 }), /loopback/)

  const env = await createTestEnv({ allowDirectWrite: true, manualSave: false, helperAutoSave: false })
  try {
    const res = await fetch(env.proxy.origin + '/__inspector-flow/proxy-api', {
      method: 'POST',
      headers: { origin: env.proxy.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'applyStatus' }),
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.value.autoSave, false)
  } finally { await env.close() }
})

test('proxy-api enforces Origin, Host, size, allowlist, direct-write opt-in, and pins binding', async () => {
  const env = await createTestEnv()
  try {
    const apiUrl = env.proxy.origin + '/__inspector-flow/proxy-api'

    const badOrigin = await fetch(apiUrl, {
      method: 'POST',
      headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'ping' }),
    })
    assert.equal(badOrigin.status, 403)

    const badHost = await rawHttpRequest({
      host: 'localhost',
      port: env.proxy.listenPort,
      method: 'POST',
      path: '/__inspector-flow/proxy-api',
      headers: { host: 'evil.localhost:9999', origin: env.proxy.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'ping' }),
    })
    assert.equal(badHost.status, 403)

    const oversized = await fetch(apiUrl, {
      method: 'POST',
      headers: { origin: env.proxy.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'ping', pad: 'x'.repeat(65_000) }),
    })
    assert.equal(oversized.status, 413)

    for (const deniedType of ['complete', 'saveEvidence', 'setTokenVerdicts', 'arbitraryOp']) {
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: { origin: env.proxy.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ type: deniedType }),
      })
      assert.equal(res.status, 403, `Expected 403 for ${deniedType}`)
    }

    for (const writeOp of ['applyToSource', 'undoSourceSnapshot', 'applyComponentProp']) {
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: { origin: env.proxy.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ type: writeOp }),
      })
      assert.equal(res.status, 403, `Expected 403 for ${writeOp} by default`)
      assert.match((await res.json()).error, /Direct source writes require --allow-direct-write/)
    }

    const statusRes = await fetch(apiUrl, {
      method: 'POST',
      headers: { origin: env.proxy.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'applyStatus', origin: 'http://spoofed:9999', expectedBindingId: 'spoofed' }),
    })
    assert.equal(statusRes.status, 200)
    const statusJson = await statusRes.json()
    assert.equal(statusJson.value.supported, false)
    assert.equal(statusJson.value.allowDirectWrite, false)
    assert.equal(statusJson.value.autoSave, true)
    assert.equal(env.helperRequests.at(-1).origin, env.upstreamOrigin)
    assert.equal(env.helperRequests.at(-1).expectedBindingId, env.bindingId)

    const bridgeText = await (await fetch(env.proxy.origin + '/__inspector-flow/proxy-bridge.mjs')).text()
    assert.equal(bridgeText.includes(env.pairingKey), false)
    assert.equal(JSON.stringify(statusJson).includes(env.pairingKey), false)
  } finally { await env.close() }

  const writeEnv = await createTestEnv({ allowDirectWrite: true, noAi: true, manualSave: true })
  try {
    const apiUrl = writeEnv.proxy.origin + '/__inspector-flow/proxy-api'
    const applyRes = await fetch(apiUrl, {
      method: 'POST',
      headers: { origin: writeEnv.proxy.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'applyToSource', origin: 'http://spoofed:1234', expectedBindingId: 'fake', allowAiFallback: true }),
    })
    assert.equal(applyRes.status, 200)
    const applyJson = await applyRes.json()
    assert.equal(applyJson.value.file, undefined)
    assert.equal(applyJson.value.visualEvidence, undefined)
    assert.equal(writeEnv.helperRequests.at(-1).origin, writeEnv.upstreamOrigin)
    assert.equal(writeEnv.helperRequests.at(-1).expectedBindingId, writeEnv.bindingId)
    assert.equal(writeEnv.helperRequests.at(-1).allowAiFallback, false)

    const statusRes = await fetch(apiUrl, {
      method: 'POST',
      headers: { origin: writeEnv.proxy.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'applyStatus' }),
    })
    const statusJson = await statusRes.json()
    assert.equal(statusJson.value.supported, true)
    assert.equal(statusJson.value.allowDirectWrite, true)
    assert.equal(statusJson.value.autoSave, false)
  } finally { await writeEnv.close() }
})

test('browser WebSocket HMR upgrade and end-to-end Inspector mount + edit through proxy', async () => {
  const env = await createTestEnv()
  let browser
  try {
    browser = await chromium.launch({
      headless: true,
      ...(process.env.INSPECTOR_BROWSER ? { executablePath: process.env.INSPECTOR_BROWSER } : {}),
    })
    const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } })
    const pageErrors = []
    page.on('pageerror', err => pageErrors.push(err.message))
    await page.addInitScript(() => {
      const attachShadow = Element.prototype.attachShadow
      Element.prototype.attachShadow = function (init) {
        return attachShadow.call(this, this.id === 'localhost-inspector' ? { ...init, mode: 'open' } : init)
      }
    })

    await page.goto(env.proxy.origin + '/')
    await page.waitForFunction(() => Boolean(window.phaseAInspectorReady))
    await page.evaluate(() => window.phaseAInspectorReady)

    // Verify pairing key never reaches browser page state
    const leaked = await page.evaluate(secret =>
      document.documentElement.outerHTML.includes(secret) ||
      Object.keys(window).some(k => { try { return String(window[k]).includes(secret) } catch { return false } }),
    env.pairingKey)
    assert.equal(leaked, false)

    // Verify real browser WebSocket HMR connection through the proxy
    const wsReplies = await page.evaluate(url => new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      const replies = []
      ws.addEventListener('error', () => reject(Error('WebSocket failed')))
      ws.addEventListener('open', () => ws.send('hmr-ping-1'))
      ws.addEventListener('message', event => {
        replies.push(event.data)
        if (replies.length === 1) ws.send('hmr-ping-2')
        else { ws.close(); resolve(replies) }
      })
    }), `ws://localhost:${env.proxy.listenPort}/hmr`)

    assert.deepEqual(wsReplies, ['hmr-ack:hmr-ping-1', 'hmr-ack:hmr-ping-2'])
    assert.equal(env.wsRequests.length, 1)
    assert.equal(env.wsRequests[0].host, `127.0.0.1:${env.targetPort}`)
    const stats = env.proxy.getStats()
    assert.ok(stats.wsUpgrades >= 1, `Expected wsUpgrades >= 1, got ${stats.wsUpgrades}`)
    assert.ok(stats.wsFramesProxied >= 2, `Expected wsFramesProxied >= 2, got ${stats.wsFramesProxied}`)

    // Verify Command-click selects #target, opens Inspector panel, and saves through proxy-api to mock helper
    const host = page.locator('#localhost-inspector')
    await host.waitFor({ state: 'attached' })
    await page.evaluate(() => window.LocalhostInspector.fontReady)
    assert.equal(await host.getAttribute('data-font-state'), 'loaded')
    await page.locator('#target').click({ modifiers: ['Meta'], position: { x: 5, y: 5 } })
    await host.locator('#inspector-panel').waitFor({ state: 'visible' })

    const gapField = host.getByRole('spinbutton', { name: 'Gap', exact: true })
    await gapField.waitFor({ state: 'visible' })
    await gapField.fill('20')
    await gapField.press('Enter')

    await host.locator('#inspector-panel:not([aria-busy="true"])').waitFor({ state: 'attached' })
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#target')).gap === '20px')
    const saveCalls = env.helperRequests.filter(req => req.type === 'saveGap' || req.type === 'save')
    assert.ok(saveCalls.length >= 1, 'Expected at least one save call to mock helper')
    assert.equal(saveCalls.at(-1).origin, env.upstreamOrigin)
    assert.equal(saveCalls.at(-1).expectedBindingId, env.bindingId)
    assert.deepEqual(pageErrors, [])
  } finally {
    await browser?.close()
    await env.close()
  }
})

test('doctor selects on the live proxy and distinguishes CSP, sign-in and unreachable hosts', async () => {
  const env = await createTestEnv()
  const doctor = path => promisify(execFile)(process.execPath, ['scripts/flow/doctor.mjs', env.proxy.origin + path])
  try {
    const { stdout } = await doctor('/')
    const result = JSON.parse(stdout)
    assert.equal(result.ok, true)
    assert.equal(result.mode, 'proxy')
    assert.ok(result.checks.selection)
    assert.equal(env.journal.revision, 0)
    for (const [path, message] of [['/csp-none', 'csp-blocked'], ['/signin', 'sign-in-required']]) {
      await assert.rejects(doctor(path), error => error.code === 1 && JSON.parse(error.stdout).errors.includes(message))
    }
  } finally { await env.close() }
  await assert.rejects(doctor('/'), error => error.code === 1 && JSON.parse(error.stdout).errors.includes('unreachable'))
})
