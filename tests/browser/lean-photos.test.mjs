import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { sketchAssetStore, sketchStore } from '../../scripts/flow/sketch-store.mjs'
import { serveWorkspaceAsset } from '../../scripts/flow/workspace-assets.mjs'

async function fixture(t, objects = [], { initialScale = 1, deviceScaleFactor = 1 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'sketch-photo-browser-'))
  const file = join(root, 'sketches.json')
  await writeFile(file, JSON.stringify({ version: 1, revision: 0, objects }))
  const assets = sketchAssetStore(root)
  const sketches = sketchStore(root)
  const reads = []
  const server = createServer((req, res) => {
    const origin = 'http://' + req.headers.host
    const { pathname, search } = new URL(req.url, origin)
    const name = pathname.slice('/__inspector-flow/'.length)
    if (name === 'sketches.json') return sketches(req, res, origin)
    if (name.startsWith('sketch-assets')) {
      if (req.method === 'GET') reads.push(name + search)
      return assets(req, res, origin, name.slice('sketch-assets/'.length))
    }
    if (name === 'fixture') {
      res.setHeader('content-type', 'text/html')
      return res.end('<link rel="stylesheet" href="./sketch.css"><body data-expanded style="margin:0"><main id="viewport" style="position:relative;height:100vh;overflow:hidden"><div id="map"></div><div id="sketch-toolbar"></div><aside></aside></main>')
    }
    if (!serveWorkspaceAsset(pathname, res)) res.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  await once(server, 'listening')
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 900, height: 600 }, deviceScaleFactor })
  page.setDefaultTimeout(5000)
  await page.goto('http://127.0.0.1:' + server.address().port + '/__inspector-flow/fixture')
  if (objects.length) {
    const data = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 3840
      canvas.height = 2160
      return canvas.toDataURL().split(',')[1]
    })
    const folder = join(root, 'sketch-assets')
    await mkdir(folder)
    const original = join(folder, objects[0].asset)
    await writeFile(original, Buffer.from(data, 'base64'))
    await Promise.all(objects.slice(1).map(photo => link(original, join(folder, photo.asset))))
  }
  await page.evaluate(async scale => {
    const { connectSketch } = await import('./sketch.mjs')
    window.camera = { x: 0, y: 0, scale }
    window.sketch = connectSketch({
      viewport: document.querySelector('main'), dock: document.querySelector('aside'),
      background: { select() {}, refreshGeometry() {} }, getCamera: () => window.camera, selectCanvas: () => true, onOutline() {},
    })
    await window.sketch.ready
  }, initialScale)
  return { page, root, reads, stored: async () => JSON.parse(await readFile(file)) }
}

async function paste4K(page) {
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 3840
    canvas.height = 2160
    const blob = await new Promise(resolve => canvas.toBlob(resolve))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([blob], 'photo.png', { type: 'image/png' }))
    window.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  })
}

test('4K paste previews during upload, survives a failed upload and persists a usable original and 512px mip on retry', async t => {
  const { page, stored } = await fixture(t)
  const upload = Promise.withResolvers()
  await page.route('**/sketch-assets', route => upload.resolve(route), { times: 1 })
  await page.mouse.move(400, 250)
  await paste4K(page)
  const route = await upload.promise
  await page.waitForFunction(() => {
    const image = document.querySelector('.sketch-image img')
    return image?.src.startsWith('blob:') && image.naturalWidth > 0
  })
  await page.keyboard.press('r')
  await Promise.all([page.waitForResponse(res => res.request().method() === 'PUT'), page.mouse.click(65, 90)])
  assert.deepEqual((await stored()).objects.map(item => item.kind), ['rectangle'])
  await route.fulfill({ status: 503 })
  const retry = page.getByRole('button', { name: /Retry/i })
  await retry.waitFor()
  assert.match(await page.locator('#sketch-save').innerText(), /image|photo/i)
  await Promise.all([
    page.waitForResponse(res => res.request().method() === 'PUT'),
    page.waitForResponse(res => res.url().includes('?mipFor=') && res.ok()),
    retry.click(),
  ])
  const records = (await stored()).objects
  assert.equal(records.filter(item => item.kind === 'image').length, 1)
  const photo = records.find(item => item.kind === 'image')
  assert.doesNotMatch(JSON.stringify(records), /blob:|_localSrc/)
  assert.deepEqual([photo.x, photo.y, photo.width, photo.height], [80, 70, 640, 360])
  const dimensions = await page.evaluate(async asset => {
    const result = []
    for (const suffix of ['', '?mip=512']) {
      const blob = await (await fetch('./sketch-assets/' + asset + suffix)).blob()
      const bitmap = await createImageBitmap(blob)
      result.push([blob.type, bitmap.width, bitmap.height])
      bitmap.close()
    }
    return result
  }, photo.asset)
  assert.deepEqual(dimensions, [['image/png', 3840, 2160], ['image/webp', 512, 288]])
})

test('500 restored photos only request visible tiers and update inherited sizing once after zoom settles', async t => {
  const records = Array.from({ length: 500 }, (_, index) => ({
    id: randomUUID(), kind: 'image', x: index * 2000, y: 0, width: 640, height: 360,
    asset: randomUUID() + '.png', radius: 0, weight: 0, stroke: '#000000', paint: { color: '#ffffff', opacity: 0, visible: false },
  }))
  const { page, reads } = await fixture(t, records, { initialScale: 0.5, deviceScaleFactor: 2 })
  const images = page.locator('.sketch-image img')
  assert.equal(await images.count(), 500)
  assert.equal(await images.first().getAttribute('src'), './sketch-assets/' + records[0].asset + '?mip=512')
  assert.equal(await images.nth(1).getAttribute('src'), null)
  await page.waitForFunction(() => document.querySelector('.sketch-image img').naturalWidth === 3840)
  assert.equal(await images.first().getAttribute('loading'), 'lazy')
  assert.equal(await images.first().getAttribute('decoding'), 'async')
  const during = await page.evaluate(async () => {
    const style = document.querySelector('#canvas-sketch').style
    const initial = style.getPropertyValue('--sketch-ui-unit')
    const map = document.querySelector('#map')
    map.setAttribute('data-gesturing', '')
    for (let step = 1; step <= 8; step++) {
      await new Promise(requestAnimationFrame)
      window.camera.scale = 0.5 + step / 16
      window.sketch.project(window.camera)
      if (style.getPropertyValue('--sketch-ui-unit') !== initial) return true
    }
    map.removeAttribute('data-gesturing')
    return false
  })
  assert.equal(during, false)
  await page.waitForFunction(() => document.querySelector('#canvas-sketch').style.getPropertyValue('--sketch-ui-unit') === '1px')
  assert.equal(await images.first().getAttribute('src'), './sketch-assets/' + records[0].asset)
  await page.evaluate(() => {
    window.camera = { x: -1000, y: 0, scale: 0.5 }
    window.sketch.project(window.camera)
  })
  await page.waitForFunction(() => !document.querySelector('.sketch-image img').hasAttribute('src'))
  assert.equal(await images.nth(1).getAttribute('src'), './sketch-assets/' + records[1].asset + '?mip=512')
  assert.equal(await page.locator('.sketch-image img[src]').count(), 1)
  assert.ok(reads.every(path => [records[0].asset, records[1].asset].some(asset => path.includes(asset))))
})

test('a failed thumbnail decode still saves and displays the 4K original', async t => {
  const { page, stored } = await fixture(t)
  await page.evaluate(() => { window.createImageBitmap = () => Promise.reject(Error('Decode unavailable')) })
  await Promise.all([page.waitForResponse(res => res.request().method() === 'PUT' && res.ok()), paste4K(page)])
  await page.waitForFunction(() => {
    const img = document.querySelector('.sketch-image img')
    return img.src.endsWith('?mip=512') && img.naturalWidth === 3840
  })
  assert.equal((await stored()).objects.length, 1)
  assert.equal(await page.locator('#sketch-save').isVisible(), false)
})
