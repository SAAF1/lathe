import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createSocket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { createRecord } from '../../scripts/flow/sketch-objects.mjs'
import { servePreviewAsset } from '../../scripts/flow/workspace-assets.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'inspector-sketch-a3-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const socket = createSocket().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  const origin = 'http://127.0.0.1:' + port
  const variant = createServer((request, response) => {
    if (servePreviewAsset(request.url, response)) return
    response.writeHead(200, { 'content-type': 'text/html' }).end('<main><h1>Draft</h1></main>')
  }).listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => variant.close(resolve)))
  await once(variant, 'listening')
  const variantOrigin = 'http://127.0.0.1:' + variant.address().port
  const file = join(root, 'sketches.json')
  const objects = [createRecord('frame', 100, 700), createRecord('rectangle', 450, 700)]
  await Promise.all([
    mkdir(join(root, 'variants')),
    writeFile(join(root, 'index.html'), '<main><h1>Reports</h1></main>'),
    writeFile(join(root, 'canvas-project.json'), '{"version":1}'),
    writeFile(join(root, 'map.json'), JSON.stringify({
      origin, viewport: { width: 900, height: 600 }, connections: [],
      frames: [{ id: 'reports', label: 'Reports', route: '/', heading: 'Reports', steps: [], checkpoint: [] }],
      variants: [{ id: 'draft', label: 'Draft', anchor: 'reports', route: '/', origin: variantOrigin }],
    })),
    writeFile(file, JSON.stringify({ version: 1, revision: 0, objects })),
  ])
  const host = spawn(process.execPath, ['scripts/flow/serve.mjs', root, String(port), root])
  t.after(() => host.kill())
  await Promise.race([once(host.stdout, 'data'), once(host, 'exit').then(([code]) => { throw Error('Host exited ' + code) })])
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1500, height: 900 } })
  page.setDefaultTimeout(7000)
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      return attach.call(this, this.id === 'localhost-inspector' ? { ...options, mode: 'open' } : options)
    }
  })
  await page.goto(origin + '/__inspector-flow/#context=1&frame=reports&page=%2F&view=canvas')
  await page.locator('body[data-workspace-ready][data-expanded]').waitFor()
  return { page, origin, variantOrigin, objects, stored: () => readFile(file, 'utf8').then(JSON.parse) }
}

test('sketch paint saves named colors and rejects unsupported colors before later saves', async t => {
  const { page, stored } = await workspace(t)
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await page.getByRole('treeitem', { name: 'Rectangle', exact: true }).press('Enter')
  const dock = page.locator('#localhost-inspector-dock')
  const status = page.locator('#sketch-save')
  const fill = dock.getByRole('textbox', { name: 'Rectangle fill color', exact: true })
  await fill.fill('red')
  await fill.press('Enter')
  await status.waitFor({ state: 'hidden' })
  assert.equal((await stored()).objects[1].paint.color, 'rgb(255, 0, 0)')

  // Exercise the workspace commit boundary with colors that have not gone
  // through the Inspector field's CSS serialization.
  await dock.evaluate(node => {
    const paint = JSON.parse(node.dataset.canvasBackground)
    node.firstElementChild.dispatchEvent(new CustomEvent('set-inspector-canvas-background', {
      detail: JSON.stringify({ ...paint, color: 'blue' }),
    }))
    node.firstElementChild.dispatchEvent(new CustomEvent('set-inspector-surface-geometry', {
      detail: JSON.stringify({ key: node.dataset.canvasPaintTarget, changes: { stroke: 'red' } }),
    }))
  })
  await status.waitFor({ state: 'hidden' })
  const saved = await stored()
  assert.equal(saved.objects[1].paint.color, 'rgb(0, 0, 255)')
  assert.equal(saved.objects[1].stroke, 'rgb(255, 0, 0)')

  await dock.evaluate(node => {
    const color = 'color-mix(in srgb, red, blue)'
    if (!CSS.supports('color', color)) throw Error('Expected a browser-supported color')
    node.firstElementChild.dispatchEvent(new CustomEvent('set-inspector-canvas-background', {
      detail: JSON.stringify({ ...JSON.parse(node.dataset.canvasBackground), color }),
    }))
  })
  await status.getByText('Enter a supported solid sketch color.').waitFor()
  assert.deepEqual(await stored(), saved)
  assert.equal(JSON.parse(await dock.getAttribute('data-canvas-background')).color, saved.objects[1].paint.color)
  const width = dock.getByRole('spinbutton', { name: 'Rectangle width', exact: true })
  await width.fill('120')
  await width.press('Enter')
  await status.waitFor({ state: 'hidden' })
  const resized = await stored()
  assert.equal(resized.objects[1].width, 120)
  assert.deepEqual(resized.objects[1].paint, saved.objects[1].paint)
})

test('variant Layers commits an inline sketch name before returning to workspace Layers', async t => {
  const { page, objects, stored } = await workspace(t)
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await page.locator('[data-variant="draft"] > button').press('Enter')
  const variantTree = page.frameLocator('iframe[title="Variant layers"]').getByRole('tree', { name: 'Layers' })
  await variantTree.locator('[data-outline-key="sketch:' + objects[0].id + '"]').press('F2')
  const name = variantTree.getByRole('textbox', { name: 'Layer name' })
  await name.fill('Reports sketch')
  await name.press('Enter')
  await variantTree.getByRole('treeitem', { name: 'Reports sketch', exact: true }).waitFor()
  await variantTree.getByRole('treeitem', { name: 'Rectangle', exact: true }).click({ modifiers: ['Shift'] })
  await page.locator('iframe[title="Variant layers"]').waitFor({ state: 'detached' })
  const tree = page.getByRole('tree', { name: 'Layers' })
  await tree.getByRole('treeitem', { name: 'Rectangle', exact: true, selected: true }).waitFor()
  await tree.getByRole('treeitem', { name: 'Reports sketch', exact: true }).press('Shift+Enter')
  assert.equal(await tree.getByRole('treeitem', { selected: true }).count(), 2)
  await page.locator('#sketch-save').waitFor({ state: 'hidden' })
  assert.equal((await stored()).objects[0].name, 'Reports sketch')
})

test('variant panels forward validated sketch options from their Layers iframe', async t => {
  const { page, variantOrigin, objects } = await workspace(t)
  const key = 'sketch:' + objects[0].id
  await page.evaluate(async ({ origin, key }) => {
    const { createVariantPanels } = await import('./variant-panels.mjs')
    const pane = document.createElement('aside')
    const dock = document.createElement('div')
    const app = document.createElement('iframe')
    app.src = origin
    document.body.append(app, pane, dock)
    window.forwarded = []
    const panel = createVariantPanels(pane, dock, () => {}, {
      getOutline: () => ({ items: [], sketchItems: [{ key, label: 'Frame', kind: 'frame', rename: true, children: [] }] }),
      onOpenOutline: (...args) => window.forwarded.push(args),
    })
    panel.update({ origin, app, label: 'Draft' }, 'start')
  }, { origin: variantOrigin, key })
  const tree = page.frameLocator('iframe[title="Variant layers"]').getByRole('tree', { name: 'Layers' })
  const row = tree.getByRole('treeitem', { name: 'Frame', exact: true })
  await row.press('Shift+Enter')
  await row.press('F2')
  const name = tree.getByRole('textbox', { name: 'Layer name' })
  await name.fill('Renamed')
  await name.press('Enter')
  await page.waitForFunction(() => window.forwarded.length === 2)
  assert.deepEqual(await page.evaluate(() => window.forwarded.map(args => args.slice(0, 2))),
    [[key, { extend: true }], [key, { name: 'Renamed' }]])
})

test('variant preview setup rejects the workspace origin in initial, replacement and deferred URLs', async t => {
  const { page, origin, variantOrigin } = await workspace(t)
  let resolved = origin
  await page.route('**/preview-origin?id=deferred', route => route.fulfill({
    json: { id: 'deferred', origin: resolved },
  }))
  const initial = await page.evaluate(async variantOrigin => {
    const { addVariantFrame } = await import('./proposal-view.mjs')
    const map = document.createElement('div')
    map.id = 'origin-fixture'
    document.body.append(map)
    const definition = { id: 'initial', label: 'Initial', route: '/', origin: location.origin }
    const rejected = !addVariantFrame(map, definition, 0)
    const accepted = addVariantFrame(map, { ...definition, origin: variantOrigin }, 0)
    accepted.setPreviewOrigin(location.origin)
    const replacement = map.querySelector('iframe').getAttribute('src')
    const deferred = addVariantFrame(map, { ...definition, id: 'deferred', label: 'Deferred', origin: undefined, deferredOrigin: true }, 0)
    deferred.open()
    return { rejected, replacement }
  }, variantOrigin)
  assert.deepEqual(initial, { rejected: true, replacement: variantOrigin + '/' })
  const deferred = page.locator('#origin-fixture [data-variant="deferred"]')
  const retry = deferred.getByRole('button', { name: 'Interact with Deferred' })
  await deferred.locator('[title="Preview unavailable. Click to retry."]').waitFor()
  assert.equal(await deferred.locator('iframe').count(), 0)
  resolved = variantOrigin
  await retry.press('Enter')
  await deferred.locator('iframe[src="' + variantOrigin + '/"]').waitFor({ state: 'attached' })
})

test('the hidden sketch paste catcher clears and cancels non-image rich text', async t => {
  const { page } = await workspace(t)
  const result = await page.evaluate(() => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, bubbles: true }))
    const catcher = document.activeElement
    if (!catcher?.isContentEditable || catcher.getAttribute('aria-hidden') !== 'true') throw Error('Paste catcher was not armed')
    catcher.textContent = 'Stale paste contents'
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', 'Pasted text')
    clipboardData.setData('text/html', '<strong>Pasted text</strong>')
    const paste = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
    const allowed = catcher.dispatchEvent(paste)
    return { allowed, contents: catcher.textContent }
  })
  assert.deepEqual(result, { allowed: false, contents: '' })
})
