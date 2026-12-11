import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { frameKey, stableFrameId } from '../../scripts/flow/frame-id.mjs'
import { createHarness } from './harness.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)

async function availablePort() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  return port
}

async function replace(path, value) {
  await writeFile(path + '.next', typeof value === 'string' ? value : JSON.stringify(value))
  await rename(path + '.next', path)
}

test('review-mark hosts carry --map-scale from creation while the board itself never does', async t => {
  const harness = await createHarness({ canvas: true, dock: true })
  t.after(() => harness.close())
  const result = await harness.page.evaluate(async () => {
    const { createCanvasScreenMarks } = await import('./canvas-screen-marks.mjs')
    const map = document.createElement('div')
    document.body.append(map)
    const element = document.createElement('section')
    element.dataset.variant = 'a'
    element.className = 'linked-frame'
    map.append(element)
    const marks = new Map()
    const screen = createCanvasScreenMarks({ map, store: { marksOf: id => marks.get(id) ?? [], variant: () => null }, getActiveMarkId: () => null })
    screen.syncFrames(new Map([['a', { element }]]))
    screen.setScale(0.4)
    marks.set('a', [{ id: 'm', rect: [0, 0, 0.2, 0.2] }])
    screen.renderVariant('a')
    const host = map.querySelector('.canvas-mark-host')
    const seeded = host.style.getPropertyValue('--map-scale')
    screen.setScale(0.25)
    return { seeded, zoomed: host.style.getPropertyValue('--map-scale'), board: map.style.getPropertyValue('--map-scale') }
  })
  assert.deepEqual(result, { seeded: '0.4', zoomed: '0.25', board: '' })
})

test('an open canvas flips "Capturing…" to the 1x picture in place, then to 2x with no blank frame, keeping its Variant', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-live-stream-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'project'), capture = join(root, 'capture'), saved = join(root, 'canvas'), draft = join(root, 'draft')
  await Promise.all([mkdir(project), mkdir(capture), mkdir(draft)])
  const env = { ...process.env, INSPECTOR_CANVAS_HOME: join(root, 'bindings'), INSPECTOR_NO_AI: '1' }
  await writeFile(join(project, 'index.html'), '<main><h1>Home</h1></main><script>if (location.pathname === "/reports") document.querySelector("h1").textContent = "Reports"</script>')
  await writeFile(join(draft, 'index.html'), '<main><h1>Home draft</h1></main>')
  const browser = await chromium.launch({ headless: true, ...(process.env.INSPECTOR_BROWSER ? { executablePath: process.env.INSPECTOR_BROWSER } : {}) })
  t.after(() => browser.close())
  const painter = await browser.newPage()
  const paint = (width, height, color, type) => painter.evaluate(({ width, height, color, type }) => {
    const canvas = Object.assign(document.createElement('canvas'), { width, height })
    const context = canvas.getContext('2d')
    context.fillStyle = color
    context.fillRect(0, 0, width, height)
    return canvas.toDataURL(type, 0.9).split(',')[1]
  }, { width, height, color, type }).then(data => Buffer.from(data, 'base64'))
  const id = stableFrameId(frameKey({ route: '/reports' }))
  await writeFile(join(capture, 'frame-1.png'), await paint(900, 600, '#2a7', 'image/png'))
  const liveMap = {
    origin: 'http://127.0.0.1:5050', viewport: { width: 900, height: 600 }, connections: [], capturing: true,
    frames: [{ id: 'frame-1', route: '/', label: 'Home', heading: 'Home', steps: [], checkpoint: [], image: 'frame-1.png' },
      { id, frameKey: frameKey({ route: '/reports' }), route: '/reports', label: '/reports', steps: [], checkpoint: [], status: 'pending' }],
  }
  await writeFile(join(capture, 'map.json'), JSON.stringify(liveMap))
  const canvas = (...args) => exec(process.execPath, ['scripts/flow/canvas.mjs', ...args], { env })
  await assert.rejects(canvas('init', saved, capture), /Wait for capture to finish/)
  await writeFile(join(capture, 'map.json'), JSON.stringify({ ...liveMap, capturing: false, frames: [liveMap.frames[0]] }))
  await canvas('init', saved, capture)
  await canvas('add', saved, 'home-draft', 'frame-1', 'Home draft', draft, '/')
  await writeFile(join(saved, 'map.json'), JSON.stringify(liveMap))
  const port = await availablePort()
  const host = spawn(process.execPath, ['scripts/flow/serve.mjs', project, String(port), saved], { env, stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = once(host, 'exit')
  t.after(async () => { if (host.exitCode === null) host.kill(); await exited })
  await Promise.race([once(host.stdout, 'data'), exited.then(([code]) => { throw Error('Canvas server exited: ' + code) })])

  const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 2 })
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.goto('http://127.0.0.1:' + port + '/__inspector-flow/#context=1&frame=frame-1&page=%2F&view=canvas&variant=*')
  const variant = page.locator('#map section[data-variant="home-draft"]')
  await variant.waitFor()
  const card = page.locator(`#map [data-frame="${id}"]`)
  await card.locator('.flow-preview-unavailable', { hasText: 'Capturing…' }).waitFor()
  assert.equal(await card.getAttribute('data-capturing'), '')
  await page.evaluate(([frameId]) => {
    window.__sameDocument = true
    document.querySelector(`[data-frame="${frameId}"]`).__sameCard = true
    document.querySelector('section[data-variant="home-draft"]').__sameVariant = true
  }, [id])

  // Pass 1 lands: pictures first, then one atomic map.json replacement.
  await writeFile(join(saved, id + '-desktop.webp'), await paint(900, 600, '#36c', 'image/webp'))
  await writeFile(join(saved, id + '-thumb.webp'), await paint(640, 427, '#36c', 'image/webp'))
  const map = JSON.parse(await readFile(join(saved, 'map.json'), 'utf8'))
  Object.assign(map.frames.find(frame => frame.id === id), { status: 'captured', label: 'Reports', heading: 'Reports',
    image: id + '-desktop.webp', thumb: id + '-thumb.webp' })
  const started = Date.now()
  await replace(join(saved, 'map.json'), JSON.stringify(map, null, 2))
  await page.waitForFunction(frameId => {
    const button = document.querySelector(`[data-frame="${frameId}"]`)
    const image = button?.querySelector('img')
    return button && !button.hasAttribute('data-capturing') && image && !image.hidden && image.complete && image.naturalWidth > 0
  }, id, { timeout: 5000, polling: 'raf' })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 1000, 'Capturing… flipped to 1x in ' + elapsed + 'ms')
  assert.deepEqual(await page.evaluate(([frameId]) => [window.__sameDocument, document.querySelector(`[data-frame="${frameId}"]`).__sameCard,
    document.querySelector('section[data-variant="home-draft"]')?.__sameVariant], [id]), [true, true, true])
  await card.getByText('Reports', { exact: true }).waitFor()

  // Zoom in until the card needs its 2x tier, then watch every frame for a blank card while 2x lands.
  for (let i = 0; i < 40; i++) {
    const box = await card.locator('img').boundingBox()
    if (box.width >= 820) break
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.keyboard.down('Control')
    await page.mouse.wheel(0, -60)
    await page.keyboard.up('Control')
  }
  await page.waitForFunction(frameId => document.querySelector(`[data-frame="${frameId}"] img`)?.getAttribute('src')?.includes('-desktop.webp'),
    id, { timeout: 5000 })
  await page.evaluate(frameId => {
    window.__blankFrames = 0
    const watch = () => {
      const image = document.querySelector(`[data-frame="${frameId}"] img`)
      if (!image || image.hidden || !image.complete || !image.naturalWidth) window.__blankFrames++
      if (!window.__stopWatch) requestAnimationFrame(watch)
    }
    requestAnimationFrame(watch)
  }, id)
  await writeFile(join(saved, id + '-desktop-2x.webp'), await paint(1800, 1200, '#36c', 'image/webp'))
  await replace(join(saved, 'previews.json'), { [id]: { desktop: { fixed: id + '-desktop.webp', sharp: id + '-desktop-2x.webp' } } })
  await page.waitForFunction(frameId => {
    const image = document.querySelector(`[data-frame="${frameId}"] img`)
    return image?.getAttribute('src')?.includes('-2x.webp') && image.naturalWidth === 1800
  }, id, { timeout: 5000 })
  const blank = await page.evaluate(() => { window.__stopWatch = true; return window.__blankFrames })
  assert.equal(blank, 0, 'the card never went blank between 1x and 2x')
  assert.equal(await page.evaluate(() => document.querySelector('section[data-variant="home-draft"]')?.__sameVariant), true)
  assert.equal(await page.evaluate(() => window.__sameDocument), true)

  map.capturing = false
  await replace(join(saved, 'map.json'), JSON.stringify(map, null, 2))
  assert.deepEqual(pageErrors, [])
})

test('open --stream returns immediately with pending cards and streams real screenshots live into the open Canvas', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-open-stream-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'node_modules'))
  await symlink(resolve('node_modules/vite'), join(root, 'node_modules/vite'))
  await writeFile(join(root, 'package.json'), '{"name":"stream-demo","type":"module","dependencies":{"react-dom":"*"},"devDependencies":{"vite":"*"}}')
  await writeFile(join(root, 'vite.config.mjs'), 'export default {}')
  await writeFile(join(root, 'index.html'), '<!doctype html><main><h1>Stream Demo</h1></main>')
  const port = String(await availablePort())
  const child = spawn(process.execPath, ['scripts/flow/open.mjs', root, '--port', port, '--stream'], {
    env: { ...process.env, INSPECTOR_CANVAS_HOME: join(root, 'bindings') },
  })
  const closed = once(child, 'exit')
  t.after(async () => { if (child.exitCode === null) child.kill('SIGTERM'); await closed })
  let stderr = ''
  child.stderr.on('data', bytes => { stderr += bytes })
  const lines = createInterface({ input: child.stdout })
  const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw Error(stderr) })])
  const info = JSON.parse(line)
  assert.equal(info.ok, true)
  assert.equal(info.mode, 'vite-canvas')
  const browser = await chromium.launch({ headless: true, ...(process.env.INSPECTOR_BROWSER ? { executablePath: process.env.INSPECTOR_BROWSER } : {}) })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.goto(info.url)
  const homeId = stableFrameId(frameKey({ route: '/' }))
  await page.waitForFunction(frameId => {
    const button = document.querySelector(`#map [data-frame="${frameId}"]`)
    const image = button?.querySelector('img')
    return button && !button.hasAttribute('data-capturing') && image && !image.hidden && image.complete && image.naturalWidth > 0
  }, homeId, { timeout: 30000 })
  await page.locator(`#map [data-frame="${homeId}"]`).getByText('Stream Demo', { exact: true }).waitFor()
  assert.deepEqual(pageErrors, [])
})
