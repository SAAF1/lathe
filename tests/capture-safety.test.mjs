import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { createPassThrough } from '../scripts/flow/http-passthrough.mjs'
import { withoutRedirectEcho } from '../scripts/flow/page-state.mjs'
import { createRouteQueue } from '../scripts/flow/route-queue.mjs'
import { prepareStreamingCanvas, settleInterruptedCapture } from '../scripts/flow/stream-canvas.mjs'

const exec = promisify(execFile)
const map = (...args) => exec(process.execPath, ['scripts/flow/map.mjs', ...args], { timeout: 30000 })

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'inspector-capture-safety-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = { INSPECTOR_STATE_DIR: join(root, 'state') }
  const app = join(root, 'app')
  await mkdir(join(app, '.git'), { recursive: true })
  await writeFile(join(app, 'index.html'), '<h1>App</h1>')
  return { root, app, env }
}

test('signed-in capture without a synthetic-data attestation is refused before any output', async t => {
  const { root, app } = await temporary(t)
  const storage = join(root, 'storage.json')
  await writeFile(storage, JSON.stringify({ cookies: [], origins: [] }))
  for (const flags of [['--storage-state', storage], ['--bootstrap-url', 'http://127.0.0.1:9/sign-in']]) {
    const output = join(root, 'out-' + flags[0].slice(2))
    await assert.rejects(map(app, 'http://127.0.0.1:9', output, ...flags), error => {
      assert.match(error.stderr, /Signed-in capture refused/)
      assert.match(error.stderr, /--data synthetic/)
      return true
    })
    assert.equal(await readdir(output).catch(() => null), null, 'no output directory was created')
  }
})

test('a refused --stream run settles its pending canvas cards instead of leaving them on Capturing…', async t => {
  const { root, app } = await temporary(t)
  const canvas = join(root, 'canvas')
  await mkdir(canvas)
  await prepareStreamingCanvas(app, 'http://127.0.0.1:9', canvas)
  await writeFile(join(canvas, 'paired-helper.local.json'), '{}')
  await assert.rejects(map(app, 'http://127.0.0.1:9', canvas, '--stream', '--into-canvas', '--bootstrap-url', 'http://127.0.0.1:9/sign-in'),
    /Signed-in capture refused/)
  const settled = JSON.parse(await readFile(join(canvas, 'map.json'), 'utf8'))
  assert.equal(settled.capturing, false)
  assert.deepEqual(settled.frames.map(frame => frame.status), ['gap'])

  // A real map that is not a pending scaffold is never rewritten.
  const real = { frames: [{ id: 'frame-1', route: '/', status: 'captured', steps: [], checkpoint: [] }], capturing: true }
  await writeFile(join(canvas, 'map.json'), JSON.stringify(real))
  assert.equal(await settleInterruptedCapture(canvas, 'stopped', { scaffoldOnly: true }), false)
  assert.deepEqual(JSON.parse(await readFile(join(canvas, 'map.json'), 'utf8')), real)
  // Plain batch runs without --stream --into-canvas still require an empty output folder.
  const nonEmpty = join(root, 'non-empty')
  await mkdir(nonEmpty)
  await writeFile(join(nonEmpty, 'README.md'), 'keep')
  await assert.rejects(map(app, 'http://127.0.0.1:9', nonEmpty), /Choose an empty output directory/)
})

test('synthetic Proxy-Canvas pass-through refuses declared backend paths (HTTP and WebSocket) and forwards everything else', async t => {
  const hits = []
  const upstream = createServer((request, response) => { hits.push(request.url); response.end('upstream ' + request.url) }).listen(0, '127.0.0.1')
  upstream.on('upgrade', (request, socket) => {
    hits.push('ws:' + request.url)
    socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  })
  await once(upstream, 'listening')
  t.after(() => new Promise(done => upstream.close(done)))
  const front = async blockedApi => {
    const transport = createPassThrough({ targetHost: '127.0.0.1', targetPort: upstream.address().port, stats: {}, blockedApi })
    const server = createServer((request, response) => transport.proxyHttp(request, response, 'http://127.0.0.1:' + server.address().port)).listen(0, '127.0.0.1')
    server.on('upgrade', (request, socket, head) => {
      const host = '127.0.0.1:' + server.address().port
      transport.upgrade(request, socket, head, host, 'http://' + host)
    })
    await once(server, 'listening')
    t.after(() => new Promise(done => server.close(done)))
    return 'http://127.0.0.1:' + server.address().port
  }
  const probeUpgrade = (origin, path) => new Promise((resolve, reject) => {
    const { port } = new URL(origin)
    const socket = connect(Number(port), '127.0.0.1', () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-Fetch-Dest: websocket\r\n\r\n`)
    })
    let data = ''
    socket.on('data', chunk => { data += chunk.toString('utf8'); if (data.includes('\r\n\r\n')) { socket.destroy(); resolve(data) } })
    socket.on('error', reject)
  })
  const synthetic = await front([{ prefix: '/api', source: 'api' }])
  const blocked = await fetch(synthetic + '/api/patients?page=1')
  assert.equal(blocked.status, 403)
  assert.match((await blocked.json()).error, /Synthetic data mode blocked an unmocked backend request to \/api\/patients/)
  assert.match(await probeUpgrade(synthetic, '/api/live'), /^HTTP\/1\.1 403 Forbidden/)
  assert.match(await probeUpgrade(synthetic, '/x/../api/live'), /^HTTP\/1\.1 403 Forbidden/)
  assert.match(await probeUpgrade(synthetic, '/ws'), /^HTTP\/1\.1 101 Switching Protocols/)
  assert.equal(await (await fetch(synthetic + '/assets/app.js')).text(), 'upstream /assets/app.js')
  assert.deepEqual(hits, ['ws:/ws', '/assets/app.js'], 'backend HTTP and WebSocket paths never reached upstream')

  const ordinary = await front([])
  assert.equal(await (await fetch(ordinary + '/api/patients')).text(), 'upstream /api/patients', 'non-synthetic mode is untouched')
})

test('redirect echoes collapse to one route while ordinary query parameters stay', () => {
  const landed = (url, requested) => {
    const address = withoutRedirectEcho(new URL(url), requested)
    return address.pathname + address.search
  }
  assert.equal(landed('http://127.0.0.1:5000/user/login?redirect=%2FAdmin', '/Admin'), '/user/login')
  assert.equal(landed('http://127.0.0.1:5000/user/login?redirect=%2FWelcome', '/Welcome'), '/user/login')
  assert.equal(landed('http://127.0.0.1:5000/login?next=http%3A%2F%2F127.0.0.1%3A5000%2Freports%3Fy%3D1&lang=en', '/reports?y=1'), '/login?lang=en')
  assert.equal(landed('http://127.0.0.1:5000/products?category=a', '/products?category=a'), '/products?category=a')
  assert.equal(landed('http://127.0.0.1:5000/products?category=b&from=%2Fshop', '/shop'), '/products?category=b')
  // The same page keeps its query, even when a value repeats the route.
  assert.equal(landed('http://127.0.0.1:5000/search?q=%2Fsearch', '/search'), '/search?q=%2Fsearch')
})

test('static route guesses wait behind linked routes until nothing else can link to more', () => {
  const routes = createRouteQueue()
  routes.add('/', { exact: true })
  routes.add('/guess-a', { defer: true })
  routes.add('/guess-b', { defer: true })
  assert.equal(routes.take({ deferred: false }), '/')
  routes.add('/linked')
  routes.add('/guess-b')
  assert.equal(routes.take({ deferred: false }), '/guess-b', 'a guess the app links to is promoted')
  assert.equal(routes.take({ deferred: false }), '/linked')
  assert.equal(routes.take({ deferred: false }), null, 'running pages may still link to better routes')
  assert.equal(routes.take(), '/guess-a')
})
