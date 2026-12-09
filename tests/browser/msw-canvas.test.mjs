import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { SERVICE_WORKER_BYPASS } from '../../scripts/flow/http-passthrough.mjs'
import { startProxyHost } from '../../scripts/flow/proxy-host.mjs'
import { fixture } from './fixtures/proxy-project.mjs'

const get = (url, headers) => new Promise((resolve, reject) => {
  httpRequest(url, { headers }, response => {
    const chunks = []
    response.on('data', chunk => chunks.push(chunk))
    response.on('end', () => resolve({ headers: response.headers, body: Buffer.concat(chunks).toString() }))
  }).on('error', reject).end()
})

test('Proxy-Canvas prepends the worker bypass to a compressed worker script and loads native fetch first', async t => {
  const script = "self.addEventListener('fetch', e => e.respondWith(Response.error()))"
  const upstream = createServer((request, response) => {
    if (request.url === '/mockServiceWorker.js') {
      const body = request.headers['accept-encoding'] === 'identity' ? Buffer.from(script) : gzipSync(script)
      return response.writeHead(200, { 'content-type': 'text/javascript', 'content-length': body.length, etag: '"w1"',
        ...(request.headers['accept-encoding'] === 'identity' ? {} : { 'content-encoding': 'gzip' }) }).end(body)
    }
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><head><title>App</title><script src="/app.js"></script></head><body></body></html>')
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const proxy = await startProxyHost({ targetPort: upstream.address().port })
  t.after(async () => { await proxy.close(); upstream.close() })
  for (const encoding of ['gzip', 'identity']) {
    const worker = await get(proxy.origin + '/mockServiceWorker.js', { 'service-worker': 'script', 'accept-encoding': encoding })
    assert.equal(worker.body, SERVICE_WORKER_BYPASS + script)
    assert.equal(worker.headers['content-length'], String(Buffer.byteLength(worker.body)))
    assert.equal(worker.headers['content-encoding'], undefined)
    assert.equal(worker.headers.etag, undefined)
  }
  const plain = await get(proxy.origin + '/mockServiceWorker.js', { 'accept-encoding': 'identity' })
  assert.equal(plain.body, script, 'an ordinary script fetch is not a worker install')
  const html = (await get(proxy.origin + '/', { accept: 'text/html' })).body
  assert.match(html, /^<!doctype html><html><head><script src="\/__inspector-flow\/native-fetch\.js"><\/script><title>App<\/title><script src="\/app\.js">/)
})

test('strict MSW, a catch-all worker and a fetch shim keep Canvas load, Save, Undo, Feedback and SSE working', { timeout: 120000 }, async t => {
  const { root, origin, create, open } = await fixture(t)
  const { repo } = await create('msw', { appFile: './msw-app.mjs' })
  const canvas = join(root, 'canvas')
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin, viewport: { width: 900, height: 600 }, connections: [],
    frames: [{ id: 'home', route: '/', label: 'Home', heading: 'Home', steps: [], checkpoint: [], checkpointVersion: 2 }] }))
  const launcher = await open(repo, ['--approve-commands', '--canvas', canvas])
  const address = origin + '/__inspector-flow/'
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } })
  page.setDefaultTimeout(9000)
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      return attach.call(this, this.id === 'localhost-inspector' ? { ...options, mode: 'open' } : options)
    }
  })
  // The app registers its strict worker at the root scope, so it also controls the Canvas pages.
  await page.goto(origin + '/')
  await page.locator('body[data-ready]').waitFor()
  const blocked = await page.evaluate(async () => ({
    controlled: Boolean(navigator.serviceWorker.controller),
    shim: await fetch('/__inspector-flow/map.json').then(() => 'allowed', error => error.message),
    worker: await fetch('/api/unmocked').then(() => 'allowed', () => 'failed'),
    native: await window.__inspectorNativeFetch('/__inspector-flow/map.json').then(response => response.status),
  }))
  assert.deepEqual(blocked, { controlled: true, shim: 'Mock-only fetch shim blocked /__inspector-flow/map.json', worker: 'failed', native: 200 })

  await page.goto(address + '#context=1&frame=home&page=%2F&view=canvas')
  await page.locator('body[data-workspace-ready]').waitFor()
  assert.equal(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)), true, 'the strict worker controls the Canvas page')
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  const frame = page.frameLocator('#app-preview')
  await frame.locator('body[data-ready]').waitFor()
  const frames = await frame.locator('body').evaluate(() => new Promise((resolve, reject) => {
    const source = new EventSource('/__inspector-flow/frame-events')
    source.addEventListener('frames', event => { source.close(); resolve(JSON.parse(event.data).frames.map(row => row.id)) })
    source.onerror = () => { source.close(); reject(Error('Canvas event stream failed')) }
  }))
  assert.deepEqual(frames, ['home'], 'SSE reaches the Canvas through the strict worker')

  await frame.getByRole('heading', { name: 'Home' }).click({ modifiers: ['Meta'] })
  const dock = page.locator('#localhost-inspector-dock')
  const size = dock.getByRole('spinbutton', { name: 'Font size', exact: true })
  await size.fill('28')
  await size.press('Enter')
  const atSize = px => page.waitForFunction(px => {
    const doc = document.querySelector('#app-preview').contentDocument
    return doc.defaultView.getComputedStyle(doc.querySelector('h1')).fontSize === px
  }, px, { timeout: 8000 })
  await atSize('28px')
  const message = async msg => {
    const response = await fetch(address + 'workspace-inspector', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(msg) })
    return (await response.json()).value
  }
  assert.equal((await message({ type: 'load', route: '/' })).edits.length, 1, 'Save reached the journal')

  await page.locator('#workspace-sidebar').getByRole('button', { name: 'Variables', exact: true }).click()
  await page.locator('#design-system-sheet').getByRole('button', { name: 'Open feedback for Button', exact: true }).click()
  await page.getByRole('textbox', { name: /Feedback for Button/ }).fill('Check strict mocks')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  await page.getByRole('log', { name: /Feedback on Button/ }).getByText('Check strict mocks').waitFor()
  await page.goto('about:blank')
  await launcher.stop()

  // Single-page proxy: the Inspector mounts inside the shimmed app page and undoes there.
  const single = await open(repo, [])
  await page.goto(origin + '/')
  await page.locator('body[data-ready]').waitFor()
  await page.waitForFunction(() => getComputedStyle(document.querySelector('h1')).fontSize === '28px')
  await page.getByRole('heading', { name: 'Home' }).click({ modifiers: ['Meta'] })
  await page.locator('#localhost-inspector #edits-tab').click()
  await page.getByRole('button', { name: 'Undo last preview', exact: true }).click()
  await page.waitForFunction(() => getComputedStyle(document.querySelector('h1')).fontSize === '20px')
  await page.goto('about:blank')
  await single.stop()
})
