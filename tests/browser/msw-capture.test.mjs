import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { captureContext, captureGuard, unmockedApis } from '../../scripts/flow/capture-context.mjs'
import { privateRepoState } from '../../scripts/flow/repo-config.mjs'
import { project } from '../../scripts/check-modules.mjs'
import { createMswApp } from './fixtures/msw-app.mjs'
import { freePort } from './fixtures/proxy-project.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)
const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}

async function syntheticProject(t, privateConfig) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-msw-')))
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  const hits = []
  const backend = createServer((request, response) => { hits.push(request.method + ' ' + request.url); response.writeHead(200, { 'content-type': 'application/json' }).end('{"real":true}') })
  const backendUrl = await listen(backend)
  const { server, seen } = createMswApp({ backend: backendUrl })
  const origin = await listen(server)
  t.after(async () => {
    if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = previous
    server.closeAllConnections(); backend.closeAllConnections()
    await Promise.all([new Promise(done => server.close(done)), new Promise(done => backend.close(done))])
    await rm(root, { recursive: true, force: true })
  })
  const app = join(root, 'app')
  const put = async (path, text) => {
    await mkdir(join(app, path, '..'), { recursive: true })
    await writeFile(join(app, path), text)
  }
  await put('.git/HEAD', 'ref: refs/heads/main\n')
  await put('package.json', '{"name":"mock-first-app"}')
  await put('.proxyrc.json', JSON.stringify({ '/api': { target: backendUrl }, '/graphql': { target: backendUrl } }))
  await put('src/routes.jsx', ['/', '/about', '/items', '/graph'].map(path => '<Route path="' + path + '"/>').join('\n'))
  await put('src/NewItem.jsx', 'export const NewItem = () => <Dialog><p>Item added</p></Dialog>')
  await put('src/Items.jsx', 'export const Items = ({ isError, items }) => isError ? <ErrorState /> : items.length ? null : <p>No items yet</p>')
  await mkdir(privateRepoState(app), { recursive: true })
  await writeFile(join(privateRepoState(app), 'config.json'), JSON.stringify(privateConfig))
  return { root, app, origin, hits, seen, backendUrl }
}

test('pinned Playwright 1.65: worker pass-through requests are blocked, so unmocked GET and POST reach the backend 0 times', { timeout: 60000 }, async t => {
  const { app, origin, hits, backendUrl } = await syntheticProject(t, { data: 'synthetic' })
  const guard = await captureGuard(app, origin)
  assert.equal(guard.serviceWorkers, 'allow')
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await captureContext(browser, origin, { width: 900, height: 600 }, 1, { guard })
  const fromWorker = []
  context.on('request', request => { if (request.serviceWorker()) fromWorker.push(request.method() + ' ' + new URL(request.url()).pathname) })
  const page = await context.newPage()
  await page.goto(origin + '/about')
  await page.locator('body[data-ready]').waitFor()
  const results = await page.evaluate(async () => ({
    mocked: await fetch('/api/items').then(response => response.json()).then(body => body.items.length),
    get: await fetch('/api/unmocked?second=1').then(() => 'reached', () => 'blocked'),
    post: await fetch('/api/unmocked-write', { method: 'POST', body: '{}' }).then(() => 'reached', () => 'blocked'),
  }))
  assert.deepEqual(results, { mocked: 2, get: 'blocked', post: 'blocked' })
  assert.ok(fromWorker.includes('GET /api/unmocked') && fromWorker.includes('POST /api/unmocked-write'),
    'Playwright still routes requests a service worker makes: ' + JSON.stringify(fromWorker))
  assert.deepEqual(hits, [], 'no unmocked request reached the backend')
  assert.deepEqual(unmockedApis(guard).map(row => row.method + ' ' + row.path), ['GET /api/unmocked', 'POST /api/unmocked-write'])
  await context.close()

  // Control: the same app without the guard does reach the backend.
  const open = await browser.newContext({ serviceWorkers: 'allow' })
  const plain = await open.newPage()
  await plain.goto(origin + '/about')
  await plain.locator('body[data-ready]').waitFor()
  await plain.evaluate(() => fetch('/api/unmocked?control=1'))
  assert.ok(hits.includes('GET /api/unmocked?control=1'), 'the fixture forwards to ' + backendUrl)
  await open.close()
})

test('synthetic map: mocked writes stay in their route, in-page Empty and Error keep envelopes, scenarios and a coverage ledger', { timeout: 150000 }, async t => {
  const { root, app, origin, hits, seen } = await syntheticProject(t, {
    data: 'synthetic', scenarios: { empty: { localStorage: { 'mock-scenario': 'empty' } } },
  })
  const output = join(root, 'map')
  await exec(process.execPath, [join(project, 'scripts/flow/map.mjs'), app, origin, output, '--routes', '/,/about,/items,/graph',
    '--edge-states', '--concurrency', '1', '--presets', 'desktop'], { timeout: 140000, env: process.env })
  const map = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
  const { frames, stillMissing, coverageLedger } = map
  assert.deepEqual(hits, [], 'synthetic capture never reached the backend')
  assert.deepEqual(stillMissing.unmockedApis.map(row => row.method + ' ' + row.path), ['GET /api/unmocked', 'POST /api/unmocked-write'])

  // Both "Add item" probes ran; neither route's later loads saw the other's mocked write.
  // The dialog is identical on both routes, so one frame lists the other route in alsoOn.
  const added = frames.filter(frame => frame.steps[0]?.label === 'Add item')
  assert.equal(added.length, 1)
  assert.deepEqual([added[0].route, ...(added[0].alsoOn ?? [])].sort(), ['/', '/about'])
  const leaks = seen.filter(row => row.added && row.added !== row.route)
  assert.deepEqual(leaks, [], 'a warm tab carried a mocked write into another route')

  const edge = (route, state) => frames.find(frame => frame.route === route && frame.edgeState === state)
  for (const route of ['/items', '/graph']) {
    assert.equal(edge(route, 'empty')?.heading, 'No items yet', route + ' Empty keeps the response envelope')
    assert.equal(edge(route, 'error')?.heading, 'Could not load items', route + ' Error waits out the retries')
    assert.equal(edge(route, 'empty').reopenable, false)
  }
  assert.equal(frames.filter(frame => frame.edgeState && ['/', '/about'].includes(frame.route)).length, 0, 'pages without data calls add no edge states')
  assert.ok(!frames.some(frame => frame.route === '/login'), 'auth stayed untouched: no login bounce')

  const scenarioFrames = frames.filter(frame => frame.scenario)
  assert.deepEqual(scenarioFrames.map(frame => [frame.route, frame.scenario, frame.reopenable]), [['/items', 'empty', false]],
    'only screens that differ under the secondary scenario are saved')
  assert.match(scenarioFrames[0].frameKey, /^\["empty","\/items"/)

  assert.deepEqual(coverageLedger.routes, { total: 4, captured: 4, missing: [], needingSeeds: [] })
  assert.deepEqual(coverageLedger.surfaceSources, { dialog: ['src/NewItem.jsx'], drawer: [], tab: [] })
  assert.deepEqual(coverageLedger.edgeStateSources, {
    empty: [{ source: 'src/Items.jsx', status: 'notConfirmedRendered' }],
    error: [{ source: 'src/Items.jsx', status: 'notConfirmedRendered' }],
  })
  assert.deepEqual(coverageLedger.edgeStateFrames, { empty: 2, error: 2 })
  assert.deepEqual(coverageLedger.unmockedApis, stillMissing.unmockedApis)
})

test('the Vite canvas keeps server.proxy in normal mode, removes it under synthetic data, and keeps only attested loopback syntheticApi entries', { timeout: 90000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-vite-proxy-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const hits = []
  const backend = createServer((request, response) => { hits.push(request.url); response.end('real') })
  const backendUrl = await listen(backend)
  t.after(() => new Promise(done => backend.close(done)))
  const app = join(root, 'app')
  await mkdir(join(app, '.git'), { recursive: true })
  await writeFile(join(app, 'package.json'), '{"name":"vite-proxy-app","type":"module"}')
  await writeFile(join(app, 'index.html'), '<!doctype html><html><head><title>App</title></head><body><h1>App</h1></body></html>')
  await writeFile(join(app, 'vite.config.js'), "export default { server: { proxy: { '/api': '" + backendUrl + "' } } }")
  await symlink(join(project, 'node_modules'), join(app, 'node_modules'))
  for (const mode of ['normal', 'synthetic', 'attested']) {
    const port = await freePort()
    const env = { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state'), ...(mode === 'synthetic' ? { INSPECTOR_DATA: 'synthetic' } : {}) }
    if (mode === 'attested') {
      // A private attestation that /api reaches a local fake-data backend keeps that one entry.
      const state = join(root, 'state', 'projects', createHash('sha256').update(await realpath(app)).digest('hex').slice(0, 16))
      await mkdir(state, { recursive: true })
      await writeFile(join(state, 'config.json'), JSON.stringify({ data: 'synthetic', syntheticApi: ['/api'] }))
    }
    const child = spawn(process.execPath, [join(project, 'scripts/flow/serve.mjs'), '--source', app, String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = once(child, 'exit')
    try {
      let output = ''
      await new Promise((resolve, reject) => {
        child.stdout.on('data', chunk => { output += chunk; if (output.includes('listening on')) resolve() })
        child.stderr.on('data', chunk => { output += chunk })
        exited.then(([code]) => reject(Error('serve.mjs exited ' + code + ': ' + output)))
      })
      const response = await fetch('http://127.0.0.1:' + port + '/api/check-' + mode)
      assert.equal(await response.text() === 'real', mode !== 'synthetic', mode)
      const page = await (await fetch('http://127.0.0.1:' + port + '/')).text()
      assert.match(page, /<head>\s*<script src="\/__inspector-flow\/native-fetch\.js"><\/script>/, 'native fetch loads first in the Vite canvas')
    } finally {
      child.kill()
      await exited
    }
  }
  assert.deepEqual(hits, ['/api/check-normal', '/api/check-attested'])
})
