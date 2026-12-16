// A mapped Delete card must never reach a real backend from the Canvas: not on hover, not on Command-hover
// (before or after the Inspector attaches), and not on click unless declarative sandbox stubs answer it.
// A read-only card (it only opens a confirm dialog) still opens live, and hover never runs its click.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { privateRepoState, writePrivateFile } from '../../scripts/flow/repo-config.mjs'
import { stubFilePath } from '../../scripts/flow/sandbox-guard.mjs'
import { freePort } from './fixtures/proxy-project.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1'

const projectRoot = fileURLToPath(new URL('../../', import.meta.url))

// Each click handler first loads a beacon image, a static GET that every mode lets through, so the
// server sees whether a card's click steps ran at all, separately from whether a write got out.
const appScript = `
const socket = new WebSocket('ws://' + location.host + '/ws/app')
const beacon = name => { const img = new Image(); img.src = '/beacon/' + name + '.png?' + Date.now() }
document.getElementById('delete').onclick = async () => {
  beacon('delete')
  if (socket.readyState === 1) socket.send('delete 1')
  const response = await fetch('/api/item/1', { method: 'DELETE' }).catch(() => null)
  if (response?.ok) document.getElementById('status').textContent = 'Deleted item 1'
}
document.getElementById('ask').onclick = () => {
  beacon('ask')
  document.getElementById('confirm').hidden = false
}
document.getElementById('create').onclick = () => {
  beacon('create')
  document.getElementById('created').hidden = false
  setTimeout(() => fetch('/api/item', { method: 'POST', body: '{"name":"New"}' }).catch(() => null), 60)
}
`
const appPage = `<!doctype html><html><head><title>Items</title></head><body><main><h1>Items</h1>
<ul><li>Item 1</li></ul>
<button type="button" id="delete">Delete</button>
<button type="button" id="ask">Ask to delete</button>
<button type="button" id="create">Create</button>
<a href="/logout">Log out</a>
<p id="status"></p>
<div role="dialog" id="confirm" aria-label="Confirm delete" hidden><p>Delete item 1?</p><button type="button">Cancel</button></div>
<div role="dialog" id="created" aria-label="Created note" hidden><p>Saved new note</p></div>
</main><script src="/app.js"></script></body></html>`

// The app runs as its own process from its checkout, as the launcher requires; GET /__log returns what it saw.
const appServer = `
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
const appScript = ${JSON.stringify(appScript)}
const appPage = ${JSON.stringify(appPage)}
const log = []
const server = createServer((request, response) => {
  if (request.url === '/__log') return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(log))
  log.push(request.method + ' ' + request.url.split('?')[0])
  if (request.url === '/mockServiceWorker.js') return response.writeHead(404).end()
  if (request.url === '/app.js') return response.writeHead(200, { 'content-type': 'text/javascript' }).end(appScript)
  if (request.url.startsWith('/beacon/')) return response.writeHead(204).end()
  if (request.url.startsWith('/api/')) return response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}')
  if (request.url === '/items') return response.writeHead(200, { 'content-type': 'text/html' }).end(appPage)
  response.writeHead(404, { 'content-type': 'text/plain' }).end('missing')
})
server.on('upgrade', (request, socket) => {
  log.push('WS open ' + request.url)
  const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n')
  // Text and binary frames are app messages; close and ping frames are not.
  socket.on('data', chunk => { if ([1, 2].includes(chunk[0] & 0x0f)) log.push('WS send ' + request.url) })
  socket.on('error', () => socket.destroy())
})
server.listen(0, '127.0.0.1', () => console.log('PORT:' + server.address().port))
`

async function startApp(appDir, cleanups) {
  const app = spawn(process.execPath, ['--input-type=module', '-e', appServer], { cwd: appDir, stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = once(app, 'exit')
  cleanups.push(async () => { if (app.exitCode === null && app.signalCode === null) app.kill('SIGTERM'); await exited })
  const lines = createInterface({ input: app.stdout })
  let port = 0
  for await (const line of lines) if (line.startsWith('PORT:')) { port = Number(line.slice(5)); break }
  lines.close()
  const origin = 'http://127.0.0.1:' + port
  return { origin, log: async () => (await fetch(origin + '/__log')).json() }
}

const isWrite = entry => !/^(?:GET|HEAD) /.test(entry) && !entry.startsWith('WS open') || /^GET \/logout/.test(entry)
const frames = [
  { id: 'items', route: '/items', label: 'Items', heading: 'Items', steps: [], checkpoint: [], status: 'captured' },
  { id: 'delete', route: '/items', label: 'Delete', heading: 'Items', steps: [{ role: 'button', label: 'Delete' }],
    checkpoint: [{ role: 'text', label: 'Deleted item 1' }], writeCount: 1, status: 'captured' },
  { id: 'confirm', route: '/items', label: 'Confirm Delete Dialog', heading: 'Items', steps: [{ role: 'button', label: 'Ask to delete' }],
    checkpoint: [{ role: 'dialog', label: 'Confirm delete' }], writeCount: 0, status: 'captured' },
]

// One app checkout per data mode, with its own private config and app process, opened through the real Proxy-Canvas.
async function openMode(t, mode) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-write-gate-')))
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  const cleanups = []
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {})
    if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  const appDir = join(root, 'app')
  await mkdir(join(appDir, '.git'), { recursive: true })
  await writeFile(join(appDir, 'index.html'), '')
  const config = { real: null, synthetic: { data: 'synthetic', api: ['/api'] }, sandbox: { sandbox: 'declarative', api: ['/api'] } }[mode]
  if (config) await writePrivateFile(join(privateRepoState(appDir), 'config.json'), JSON.stringify(config))
  if (mode === 'sandbox') {
    await mkdir(join(stubFilePath(appDir), '..'), { recursive: true })
    await writeFile(stubFilePath(appDir), JSON.stringify({ version: 1, collections: { items: { seed: [{ id: 1, name: 'Item 1' }] } },
      routes: [{ method: 'DELETE', path: '/api/item/:id', collection: 'items', op: 'delete' }] }))
  }
  const app = await startApp(appDir, cleanups)
  const canvasDir = join(root, 'canvas')
  await mkdir(join(canvasDir, 'variants'), { recursive: true })
  await writeFile(join(canvasDir, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvasDir, 'map.json'), JSON.stringify({ origin: app.origin, viewport: { width: 1000, height: 700 }, frames, connections: [] }))
  const server = spawn(process.execPath, [join(projectRoot, 'scripts/flow/open.mjs'), app.origin, '--app', appDir, '--canvas', canvasDir,
    '--port', String(await freePort()), '--no-ai'], { env: { ...process.env, INSPECTOR_NO_AI: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const exited = once(server, 'exit')
  cleanups.push(async () => {
    if (server.exitCode === null && server.signalCode === null) process.kill(-server.pid, 'SIGTERM')
    await exited
  })
  let stderr = ''
  server.stderr.on('data', chunk => { stderr += chunk })
  const lines = createInterface({ input: server.stdout })
  let ready = null
  for await (const line of lines) { try { const parsed = JSON.parse(line); if (parsed.ok) { ready = parsed; break } } catch { /* Not the ready line. */ } }
  lines.close()
  assert.ok(ready, 'open.mjs did not start: ' + stderr)
  const origin = new URL(ready.url).origin
  const map = await (await fetch(origin + '/__inspector-flow/map.json')).json()
  const browser = await launchBrowser()
  cleanups.push(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  page.setDefaultTimeout(15_000)
  return { app, origin, map, page }
}

// The canvas, with the Inspector's attachment held back until `attach()` runs.
async function showCanvas(page, origin) {
  let release
  const held = new Promise(resolve => { release = resolve })
  await page.route('**/__inspector-flow/variant-runtime.mjs', async route => { await held; await route.continue().catch(() => {}) })
  await page.goto(origin + '/__inspector-flow/#context=1&frame=items&page=%2Fitems&view=canvas')
  await page.locator('body[data-workspace-ready]').waitFor()
  await page.locator('body[data-expanded]').waitFor({ state: 'attached' })
  await page.frameLocator('#app-preview').getByRole('heading', { name: 'Items' }).waitFor()
  return async () => {
    release()
    await page.locator('#app-preview[data-inspector-document]').waitFor({ state: 'attached' })
  }
}

async function centerCard(page, id) {
  const card = page.locator('[data-frame="' + id + '"]')
  const viewport = page.locator('#viewport')
  const rect = await card.boundingBox()
  const view = await viewport.boundingBox()
  await viewport.dispatchEvent('wheel', { deltaX: (rect.x - view.x - 75) / 2, deltaY: (rect.y - view.y - 75) / 2, bubbles: true, cancelable: true })
  await page.waitForTimeout(400)
  return card
}

// Plain hover, then Command-hover, over the card's label and over its picture. The pointer moves by
// coordinates, so a card that wrongly went live under the pointer cannot stall the gesture.
async function hoverEveryWay(page, id) {
  const card = await centerCard(page, id)
  for (const target of [card.locator('span').first(), card]) {
    const box = await target.boundingBox()
    const x = box.x + Math.min(box.width / 2, 120), y = box.y + Math.min(box.height / 2, 80)
    await page.mouse.move(x - 4, y - 4)
    await page.mouse.move(x, y)
    await page.waitForTimeout(700)
    await page.mouse.move(5, 5)
    await page.keyboard.down('Meta')
    await page.mouse.move(x - 4, y - 4)
    await page.mouse.move(x, y)
    await page.waitForTimeout(900)
    await page.keyboard.up('Meta')
    await page.mouse.move(5, 5)
  }
}

// At 100% zoom (the maximum), pan the card flush with the canvas corner so it covers the board beside the
// dock, then rest the pointer on it: the fill-canvas hover path. The window shrinks to fit the 1000 x 700 frame.
async function hoverFillingCanvas(page, id) {
  const size = page.viewportSize()
  await page.setViewportSize({ width: 1000, height: 720 })
  await page.locator('#zoom-preset').selectOption('1', { force: true })
  const card = page.locator('[data-frame="' + id + '"]')
  const viewport = page.locator('#viewport')
  for (let i = 0; i < 3; i++) {
    const rect = await card.boundingBox()
    const view = await viewport.boundingBox()
    await viewport.dispatchEvent('wheel', { deltaX: (rect.x - view.x) / 2, deltaY: (rect.y + 30 - view.y) / 2, bubbles: true, cancelable: true })
    await page.waitForTimeout(300)
  }
  // The Canvas's own rule: the card covers three quarters of the board beside the dock.
  const coverage = await card.evaluate(node => {
    const box = node.getBoundingClientRect()
    const board = document.getElementById('viewport').getBoundingClientRect()
    const right = board.right - document.getElementById('localhost-inspector-dock').offsetWidth
    const width = Math.max(0, Math.min(box.right, right) - Math.max(box.left, board.left))
    const height = Math.max(0, Math.min(box.bottom, board.bottom) - Math.max(box.top, board.top))
    return width * height / ((right - board.left) * board.height)
  })
  assert.ok(coverage >= .8, 'the ' + id + ' card fills the canvas (' + coverage.toFixed(2) + ')')
  const board = await viewport.boundingBox()
  await page.mouse.move(board.x + board.width / 3, board.y + board.height / 2)
  await page.mouse.move(board.x + board.width / 3 + 4, board.y + board.height / 2 + 4)
  await page.waitForTimeout(1200)
  await page.mouse.move(5, 5)
  await page.setViewportSize(size)
  await page.locator('#zoom-preset').selectOption('0.5', { force: true })
}

// What the app server saw since `start` (a log length): writes, and how often a card's click ran.
async function since(app, start) {
  const log = (await app.log()).slice(start)
  return { writes: log.filter(isWrite), steps: name => log.filter(entry => entry === 'GET /beacon/' + name + '.png').length }
}

test('real data: a write-capable card stays a screenshot and no hover runs any card steps', { timeout: 120_000 }, async t => {
  const { app, origin, map, page } = await openMode(t, 'real')
  assert.equal(map.syntheticData, false)
  assert.equal(map.sandboxActive, false)
  const attach = await showCanvas(page, origin)
  const start = (await app.log()).length
  const quiet = async when => {
    const seen = await since(app, start)
    assert.deepEqual(seen.writes, [], when + ' sent no write')
    assert.equal(seen.steps('delete'), 0, when + ' never pressed Delete')
    assert.equal(seen.steps('ask'), 0, when + ' never pressed Ask to delete')
  }

  assert.equal(await page.locator('#app-preview').getAttribute('data-inspector-document'), null, 'the Inspector has not attached yet')
  await hoverEveryWay(page, 'delete')
  await hoverEveryWay(page, 'confirm')
  await quiet('Hover and Command-hover before the Inspector attached')
  await attach()
  await hoverEveryWay(page, 'delete')
  await hoverEveryWay(page, 'confirm')
  await quiet('Hover and Command-hover after the Inspector attached')
  await hoverFillingCanvas(page, 'delete')
  await hoverFillingCanvas(page, 'confirm')
  await quiet('Hovering a card that fills the canvas')

  await page.locator('#zoom-preset').selectOption('0.5', { force: true })
  await (await centerCard(page, 'delete')).locator('span').first().click()
  const notice = page.locator('#notice', { hasText: 'Delete stays a screenshot: opening it live would repeat clicks that change data.' })
  await notice.or(page.locator('[data-frame="delete"].active')).waitFor()
  await quiet('Clicking the write-capable card')
  assert.ok(await notice.isVisible())

  await (await centerCard(page, 'confirm')).locator('span').first().click()
  await page.locator('[data-frame="confirm"].active').waitFor()
  await page.frameLocator('#app-preview').getByRole('dialog', { name: 'Confirm delete' }).waitFor()
  const seen = await since(app, start)
  assert.equal(seen.steps('delete'), 0)
  assert.equal(seen.steps('ask'), 1, 'the read-only card replayed its one click')
  assert.deepEqual(seen.writes, [], 'opening the read-only card sent no write')
})

test('non-sandbox synthetic data keeps a write-capable card a screenshot', { timeout: 90_000 }, async t => {
  const { app, origin, map, page } = await openMode(t, 'synthetic')
  assert.equal(map.syntheticData, true)
  assert.equal(map.sandboxActive, false, 'a synthetic backend is not a per-session sandbox')
  const attach = await showCanvas(page, origin)
  const start = (await app.log()).length
  await hoverEveryWay(page, 'delete')
  await attach()
  await hoverEveryWay(page, 'delete')
  assert.equal((await since(app, start)).steps('delete'), 0, 'hover never pressed Delete')
  await (await centerCard(page, 'delete')).locator('span').first().click()
  const notice = page.locator('#notice', { hasText: 'It opens live only in sandbox mode.' })
  await notice.or(page.locator('[data-frame="delete"].active')).waitFor()
  const seen = await since(app, start)
  assert.equal(seen.steps('delete'), 0, 'neither hover nor click pressed Delete')
  assert.deepEqual(seen.writes, [])
  assert.ok(await notice.isVisible())
})

test('declarative sandbox replays a write-capable card live against stubs only after a click', { timeout: 90_000 }, async t => {
  const { app, origin, map, page } = await openMode(t, 'sandbox')
  assert.equal(map.syntheticData, true)
  assert.equal(map.sandboxActive, true)
  const attach = await showCanvas(page, origin)
  const start = (await app.log()).length
  await hoverEveryWay(page, 'delete')
  await attach()
  await hoverEveryWay(page, 'delete')
  await hoverFillingCanvas(page, 'delete')
  assert.equal((await since(app, start)).steps('delete'), 0, 'hover never pressed Delete, even where the card may open live')

  await page.locator('#zoom-preset').selectOption('0.5', { force: true })
  await (await centerCard(page, 'delete')).locator('span').first().click()
  await page.locator('[data-frame="delete"].active').waitFor()
  await page.frameLocator('#app-preview').getByText('Deleted item 1').waitFor()
  const seen = await since(app, start)
  assert.equal(seen.steps('delete'), 1, 'the click replayed Delete once')
  assert.deepEqual(seen.writes, [], 'the stub answered the DELETE; the real server saw no write')
})

const execFileAsync = promisify(execFile)

test('end-to-end: real mapper records writeCount and Canvas keeps the mapped write card a screenshot', { timeout: 120_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-e2e-write-gate-')))
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  const cleanups = []
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {})
    if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  const appDir = join(root, 'app')
  await mkdir(join(appDir, '.git'), { recursive: true })
  await writeFile(join(appDir, 'index.html'), '')
  const app = await startApp(appDir, cleanups)
  const canvasDir = join(root, 'canvas')
  await execFileAsync(process.execPath, [
    join(projectRoot, 'scripts/flow/map.mjs'), appDir, app.origin + '/items', canvasDir,
    '--routes', '/items', '--pass1-only',
  ], { env: { ...process.env, INSPECTOR_NO_AI: '1' } })

  const mapped = JSON.parse(await readFile(join(canvasDir, 'map.json'), 'utf8'))
  const createdFrame = mapped.frames.find(f => f.label === 'Create')
  const confirmFrame = mapped.frames.find(f => f.label === 'Ask to delete')
  assert.ok(createdFrame, 'real mapper captured Create dialog')
  assert.ok(createdFrame.writeCount >= 1, 'real mapper recorded Create writeCount >= 1')
  assert.equal(createdFrame.liveAllowed, false, 'real mapper marked Create liveAllowed: false')
  assert.ok(confirmFrame, 'real mapper captured Ask to delete dialog')
  assert.equal(confirmFrame.writeCount, 0, 'read-only confirmation dialog has writeCount 0')
  assert.deepEqual((await app.log()).filter(isWrite), [], 'mapping itself sent zero writes to the server')

  await mkdir(join(canvasDir, 'variants'), { recursive: true })
  await writeFile(join(canvasDir, 'canvas-project.json'), '{"version":1}')
  const server = spawn(process.execPath, [join(projectRoot, 'scripts/flow/open.mjs'), app.origin, '--app', appDir, '--canvas', canvasDir,
    '--port', String(await freePort()), '--no-ai'], { env: { ...process.env, INSPECTOR_NO_AI: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const exited = once(server, 'exit')
  cleanups.push(async () => {
    if (server.exitCode === null && server.signalCode === null) process.kill(-server.pid, 'SIGTERM')
    await exited
  })
  const lines = createInterface({ input: server.stdout })
  let ready = null
  for await (const line of lines) { try { const parsed = JSON.parse(line); if (parsed.ok) { ready = parsed; break } } catch {} }
  lines.close()
  assert.ok(ready, 'open.mjs started on real mapped canvas')

  const origin = new URL(ready.url).origin
  const browser = await launchBrowser()
  cleanups.push(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  page.setDefaultTimeout(15_000)
  const baseId = mapped.frames.find(f => !f.steps?.length).id
  await page.goto(origin + '/__inspector-flow/#context=1&frame=' + encodeURIComponent(baseId) + '&page=%2Fitems&view=canvas')
  await page.locator('body[data-workspace-ready]').waitFor()
  await page.locator('body[data-expanded]').waitFor({ state: 'attached' })
  await page.frameLocator('#app-preview').getByRole('heading', { name: 'Items' }).waitFor()

  const start = (await app.log()).length
  await hoverEveryWay(page, createdFrame.id)
  await (await centerCard(page, createdFrame.id)).locator('span').first().click()
  const notice = page.locator('#notice', { hasText: 'stays a screenshot' })
  await notice.or(page.locator('[data-frame="' + createdFrame.id + '"].active')).waitFor()
  const seen = await since(app, start)
  assert.deepEqual(seen.writes, [], 'clicking the real-mapped write card sent zero writes')
  assert.equal(seen.steps('create'), 0, 'the write card never ran Create')
  assert.ok(await notice.isVisible())
})
