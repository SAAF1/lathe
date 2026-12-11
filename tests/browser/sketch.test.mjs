import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

async function sketchFixture(t, projectStyles = false) {
  const root = await mkdtemp(join(tmpdir(), 'inspector-sketch-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  const origin = 'http://127.0.0.1:' + port
  const file = join(root, 'sketches.json')
  await mkdir(join(root, 'variants'))
  await Promise.all([
    writeFile(join(root, 'index.html'), (projectStyles ? '<link rel="stylesheet" href="/theme.css">' : '') + '<main><h1>Reports</h1><button onclick="this.textContent=\'Opened\'">Open report</button></main>'),
    writeFile(join(root, 'canvas-project.json'), '{"version":1}'),
    writeFile(join(root, 'map.json'), JSON.stringify({ origin, viewport: { width: 900, height: 600 }, connections: [],
      frames: [{ id: 'reports', label: 'Reports', route: '/', heading: 'Reports', steps: [], checkpoint: [] }] })),
  ])
  if (projectStyles) {
    await Promise.all([
      writeFile(join(root, 'theme.css'), `:root {
        --ink: #2255AA;
        --text-heading-font-family: Georgia, serif;
        --text-heading-font-size: 28px;
        --text-heading-font-weight: 700;
        --text-heading-line-height: 36px;
        --text-heading-letter-spacing: -1px;
      }`),
      writeFile(join(root, 'inspector-state.json'), JSON.stringify({ version: 1, revision: 0, edits: [], registrations: {
        colors: { source: 'theme.css', names: ['--ink'] },
        'text-styles': { source: 'theme.css', names: ['--text-heading'] },
      } })),
    ])
  }
  const host = spawn(process.execPath, ['scripts/flow/serve.mjs', root, String(port), root])
  t.after(() => host.kill())
  await Promise.race([once(host.stdout, 'data'), once(host, 'exit').then(([code]) => { throw Error('Host exited ' + code) })])
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER })
  t.after(() => browser.close())
  const viewport = { width: 1500, height: 900 }
  const page = await browser.newPage({ viewport })
  page.setDefaultTimeout(7000)
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      return attach.call(this, this.id === 'localhost-inspector' ? { ...options, mode: 'open' } : options)
    }
  })
  const address = origin + '/__inspector-flow/'
  await page.goto(address + '#context=1&frame=reports&page=%2F&view=canvas')
  await page.locator('body[data-workspace-ready][data-expanded]').waitFor()
  return { address, browser, file, page, viewport }
}

test('a dropped sketch reply replays the committed revision before saving newer drawings', async t => {
  const { address, file, page } = await sketchFixture(t)
  const tool = page.getByRole('button', { name: 'Draw rectangle' })
  const status = page.locator('#sketch-save')
  const left = await page.locator('#viewport').evaluate(node => node.getBoundingClientRect().left)
  async function draw(offset) {
    await tool.click()
    await page.mouse.click(left + offset, 140)
  }
  const dropReply = Promise.withResolvers()
  await page.route('**/sketches.json', async route => {
    await route.fetch()
    await dropReply.promise
    await route.abort()
  }, { times: 1 })
  try {
    await draw(100)
    await draw(250)
  } finally { dropReply.resolve() }
  const retry = status.getByRole('button', { name: 'Retry save' })
  await retry.waitFor()
  const first = JSON.parse(await readFile(file))
  assert.equal(first.revision, 1)
  assert.equal(first.objects.length, 1)

  const replay = page.waitForResponse(r => r.url() === address + 'sketches.json' && r.request().method() === 'PUT')
  await retry.click()
  const response = await replay
  assert.equal(response.status(), 200)
  assert.deepEqual(response.request().postDataJSON(), { ...first, revision: 0 })
  assert.deepEqual(await response.json(), { revision: first.revision })
  await status.waitFor({ state: 'hidden' })
  await draw(400)
  await status.waitFor({ state: 'hidden' })
  const saved = JSON.parse(await readFile(file))
  assert.equal(saved.revision, 3)
  assert.equal(saved.objects.length, 3)
  await page.reload()
  await page.locator('.sketch-rectangle').nth(2).waitFor({ state: 'attached' })
  assert.deepEqual(await page.locator('.sketch-rectangle').evaluateAll(nodes => nodes.map(node => node.dataset.sketchId)),
    saved.objects.map(object => object.id))
})

test('draw, style, move and edit canvas sketches, then read them from a fresh browser', async t => {
  const { address, browser, file, page, viewport } = await sketchFixture(t)
  const rectangleTool = page.getByRole('button', { name: 'Draw rectangle' })
  const textTool = page.getByRole('button', { name: 'Add text' })
  const rectangle = page.locator('.sketch-rectangle')
  const text = page.locator('.sketch-text')
  const status = page.locator('#sketch-save')
  const panel = page.locator('#localhost-inspector-dock')
  const current = () => readFile(file, 'utf8').then(JSON.parse)
  async function drag(x, y, endX, endY) {
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(endX, endY, { steps: 4 })
    await page.mouse.up()
  }
  async function field(name, value, role = 'spinbutton') {
    const input = panel.getByRole(role, { name, exact: true })
    await input.fill(value)
    await input.press('Enter')
  }
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await rectangleTool.click()
  const canvasLeft = (tab = page) => tab.locator('#viewport').evaluate(node => node.getBoundingClientRect().left)
  const left = await canvasLeft()
  await drag(left + 100, 112, left + 260, 220)
  const placed = await rectangle.boundingBox()
  assert.ok(Math.abs(placed.x - left - 100) < 2 && Math.abs(placed.y - 112) < 2)
  await rectangle.waitFor()
  await status.waitFor({ state: 'hidden' })
  let rectangleRecord = (await current()).objects[0]
  assert.ok(rectangleRecord.width > 150 && rectangleRecord.height > 100)
  await field('Rectangle fill color', 'D24264', 'textbox')
  await field('Rectangle stroke color', '215A89', 'textbox')
  await field('Rectangle stroke weight', '4')
  await field('Rectangle corner radius', '14')
  await field('Rectangle width', '350')
  await field('Rectangle height', '225')
  await field('Rectangle background opacity', '72')
  await status.waitFor({ state: 'hidden' })
  rectangleRecord = (await current()).objects[0]
  assert.deepEqual([rectangleRecord.width, rectangleRecord.height, rectangleRecord.weight, rectangleRecord.radius, rectangleRecord.paint.opacity],
    [350, 225, 4, 14, 72])
  assert.deepEqual(await rectangle.evaluate(node => [getComputedStyle(node).borderColor, getComputedStyle(node).borderRadius]),
    ['rgb(33, 90, 137)', '14px'])
  assert.match(await rectangle.evaluate(node => getComputedStyle(node).backgroundColor), /0\.72/)

  const zoom = page.getByRole('combobox', { name: 'Canvas zoom' })
  for (const scale of [.25, .5]) {
    await zoom.selectOption(String(scale))
    const before = (await current()).objects[0]
    const box = await rectangle.boundingBox()
    const x = box.x + box.width / 2
    const y = box.y + box.height / 2
    await drag(x, y, x + 25, y + 30)
    await status.waitFor({ state: 'hidden' })
    const after = (await current()).objects[0]
    assert.deepEqual([after.x - before.x, after.y - before.y], [25 / scale, 30 / scale])

    const revision = (await current()).revision
    const moved = await rectangle.boundingBox()
    await page.mouse.move(moved.x + 10, moved.y + 10)
    await page.mouse.down()
    await page.mouse.move(moved.x + 27, moved.y + 39)
    assert.equal((await current()).revision, revision)
    await page.keyboard.press('Escape')
    await page.mouse.up()
    assert.deepEqual(await rectangle.boundingBox(), moved)
    assert.equal((await current()).revision, revision)
  }

  await rectangleTool.click()
  await page.keyboard.press('Escape')
  assert.equal(await rectangleTool.getAttribute('aria-pressed'), 'false')
  await textTool.click()
  await page.mouse.click(await canvasLeft() + 360, 110)
  const typing = page.getByRole('textbox', { name: 'Canvas text content' })
  await typing.fill('Keep this near Reports\n<button>Plain text</button>')
  await typing.press('Control+Enter')
  await status.waitFor({ state: 'hidden' })
  assert.equal(await text.locator('button').count(), 0)
  await text.dblclick()
  await typing.press('End')
  await typing.press('Backspace')
  await typing.press('Control+Enter')
  await status.waitFor({ state: 'hidden' })
  await field('Text size', '32')
  await field('Text weight', '700')
  await field('Text color', '126348', 'textbox')
  await status.waitFor({ state: 'hidden' })
  const textRecord = (await current()).objects.find(object => object.kind === 'text')
  assert.deepEqual([textRecord.text, textRecord.fontSize, textRecord.fontWeight],
    ['Keep this near Reports\n<button>Plain text</button', 32, 700])
  const textBox = await text.boundingBox()
  await drag(textBox.x + 12, textBox.y + 10, textBox.x + 32, textBox.y + 24)
  await status.waitFor({ state: 'hidden' })
  assert.equal((await current()).objects[1].x, textRecord.x + 40)

  const independent = await browser.newPage({ viewport })
  await independent.goto(address + '#context=1&frame=reports&page=%2F&view=canvas')
  await independent.locator('.sketch-rectangle').waitFor()
  assert.equal(await independent.locator('.sketch-text').textContent(), (await current()).objects[1].text)
  await independent.getByRole('button', { name: 'Back to localhost' }).click()
  assert.equal(await independent.getByRole('button', { name: 'Add text' }).isVisible(), false)
  await independent.frameLocator('#app-preview').getByRole('button', { name: 'Open report' }).click()
  await independent.frameLocator('#app-preview').getByRole('button', { name: 'Opened' }).waitFor()

  await text.focus()
  await page.keyboard.press('Delete')
  await status.waitFor({ state: 'hidden' })
  assert.equal((await current()).objects.length, 1)
  await independent.getByRole('button', { name: 'Expand flow' }).click()
  await independent.getByRole('button', { name: 'Draw rectangle' }).click()
  const beforeConflict = await current()
  const conflictReply = independent.waitForResponse(r => r.url() === address + 'sketches.json' && r.request().method() === 'PUT')
  await independent.mouse.click(await canvasLeft(independent) + 140, 150)
  assert.equal((await conflictReply).status(), 409)
  const notice = independent.locator('#sketch-save')
  await notice.getByText(/Reloading discards this tab’s unsaved changes/).waitFor()
  assert.equal(await independent.locator('.sketch-object').count(), 3)
  assert.deepEqual(await current(), beforeConflict)
  await notice.getByRole('button', { name: 'Reload sketch' }).click()
  await independent.locator('.sketch-rectangle').waitFor()
  assert.deepEqual(await independent.locator('.sketch-object').evaluateAll(nodes => nodes.map(node => node.dataset.sketchId)),
    beforeConflict.objects.map(object => object.id))

  let failed = false
  await independent.route('**/sketches.json', async route => {
    if (route.request().method() === 'PUT' && !failed) {
      failed = true
      await route.fulfill({ status: 503, json: { error: 'Save unavailable' } })
    } else await route.continue()
  })
  await independent.getByRole('button', { name: 'Draw rectangle' }).click()
  await independent.mouse.click(await canvasLeft(independent) + 100, 140)
  await notice.getByText('Save unavailable').waitFor()
  assert.equal(await independent.locator('.sketch-rectangle').count(), 2)
  assert.equal((await current()).objects.length, 1)
  await notice.getByRole('button', { name: 'Retry save' }).click()
  await notice.waitFor({ state: 'hidden' })
  assert.equal((await current()).objects.length, 2)

  const saved = await current()
  const more = Array.from({ length: 498 }, (_, index) => ({
    ...(index % 2 ? textRecord : rectangleRecord), id: randomUUID(),
    x: (index % 25) * 560, y: 950 + Math.floor(index / 25) * 270,
  }))
  await writeFile(file, JSON.stringify({ ...saved, objects: [...saved.objects, ...more] }))
  await page.reload()
  await page.locator('.sketch-object').last().waitFor({ state: 'attached' })
  assert.equal(await page.locator('.sketch-object').count(), 500)
  await page.locator('body[data-workspace-ready]').waitFor()
  if (!(await page.locator('body').getAttribute('data-expanded') === ''))
    await page.getByRole('button', { name: 'Expand flow' }).click()
  if (!await zoom.isVisible()) await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await zoom.selectOption('fit')
  assert.equal(await page.locator('#canvas-sketch iframe').count(), 0)
  const position = await page.locator('#map').evaluate(node => node.style.transform)
  await page.mouse.move(420, 360)
  await page.mouse.wheel(80, 150)
  await page.waitForFunction(previous => document.querySelector('#map').style.transform !== previous, position)
  assert.equal((await current()).revision, saved.revision)
})

test('use the bottom sketch toolbar, switch tools, and save the new shapes and regions', async t => {
  const { address, browser, file, page, viewport } = await sketchFixture(t)
  const toolbar = page.getByRole('toolbar', { name: 'Sketch tools' })
  const shapeTools = toolbar.getByRole('button', { name: 'Shape tools' })
  const regionTools = toolbar.getByRole('button', { name: 'Region tools' })
  const menu = toolbar.getByRole('menu')
  const rectangle = toolbar.getByRole('button', { name: 'Draw rectangle' })
  const canvas = page.locator('#viewport')
  const panel = page.locator('#localhost-inspector-dock')
  const status = page.locator('#sketch-save')
  const saved = () => readFile(file, 'utf8').then(JSON.parse)
  const blank = async (x, y) => ({ x: (await canvas.boundingBox()).x + x, y })
  async function drag(from, to) {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(to.x, to.y, { steps: 5 })
    await page.mouse.up()
    await status.waitFor({ state: 'hidden' })
  }
  async function editField(name, value, role = 'spinbutton') {
    const input = panel.getByRole(role, { name, exact: true })
    await input.fill(value)
    await input.press('Enter')
    await status.waitFor({ state: 'hidden' })
  }
  async function assertDocked() {
    const bar = await toolbar.boundingBox()
    const { width, height } = page.viewportSize()
    const { leftInset, rightInset } = await page.evaluate(() => {
      const sb = document.body.hasAttribute('data-sidebar-open') ? document.querySelector('#workspace-sidebar')?.getBoundingClientRect().width || 0 : 0
      const dk = document.querySelector('#localhost-inspector-dock[data-inspector-open]')?.getBoundingClientRect().width || 0
      return { leftInset: sb, rightInset: dk }
    })
    assert.equal(bar.height, 48)
    assert.ok(Math.abs(height - bar.y - bar.height - 12) < 1)
    assert.ok(Math.abs(bar.x + bar.width / 2 - (leftInset + (width - leftInset - rightInset) / 2)) < 2)
  }

  await toolbar.waitFor()
  assert.equal(await toolbar.locator('.sketch-tool-primary span').count(), 0)
  assert.equal(await page.locator('#workspace-toolbar').getByRole('button', { name: 'Draw rectangle' }).count(), 0)
  assert.equal(await page.locator('#workspace-toolbar').getByRole('button', { name: 'Add text' }).count(), 0)
  await assertDocked()
  await rectangle.click()
  assert.equal(await page.locator('#localhost-inspector-dock').getAttribute('data-inspector-open'), null)
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await page.locator('#localhost-inspector-dock[data-inspector-open]').waitFor({ state: 'attached' })
  await assertDocked()
  await shapeTools.click()
  await menu.waitFor()
  await page.keyboard.press('ArrowDown')
  const ellipseOption = menu.getByRole('menuitemradio', { name: 'Ellipse' })
  assert.equal(await ellipseOption.evaluate(node => node === document.activeElement), true)
  assert.equal(await ellipseOption.getAttribute('aria-checked'), 'false')
  assert.equal(await rectangle.getAttribute('aria-pressed'), 'true')
  await page.keyboard.press('Escape')
  assert.equal(await menu.isVisible(), false)
  assert.equal(await shapeTools.evaluate(node => node === document.activeElement), true)
  assert.equal(await rectangle.getAttribute('aria-pressed'), 'true')
  await page.keyboard.press('Escape')
  assert.equal(await rectangle.getAttribute('aria-pressed'), 'false')
  await shapeTools.press('ArrowUp')
  assert.equal(await menu.getByRole('menuitemradio', { name: 'Arrow' }).evaluate(node => node === document.activeElement), true)
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  assert.equal(await toolbar.getByRole('button', { name: 'Draw ellipse' }).getAttribute('aria-pressed'), 'true')
  await drag(await blank(180, 150), await blank(305, 223))
  await page.locator('.sketch-ellipse').waitFor()
  assert.match(await page.locator('.sketch-ellipse').evaluate(node => getComputedStyle(node).borderRadius), /50%/)
  await editField('Ellipse fill color', 'D24264', 'textbox')
  assert.equal(await panel.getByRole('spinbutton', { name: 'Ellipse corner radius' }).count(), 0)

  await shapeTools.focus()
  await page.keyboard.press('l')
  await drag(await blank(402, 280), await blank(340, 320))
  await editField('Line stroke color', '215A89', 'textbox')
  await shapeTools.focus()
  await page.keyboard.press('Shift+l')
  await drag(await blank(412, 365), await blank(485, 320))
  await editField('Arrow stroke weight', '6')
  const { objects: shapes } = await saved()
  assert.ok(shapes.find(object => object.kind === 'line').dx < 0)
  assert.ok(shapes.find(object => object.kind === 'arrow').dy < 0)
  assert.equal(shapes.find(object => object.kind === 'arrow').weight, 6)
  assert.equal(await page.locator('.sketch-arrow .sketch-segment').count(), 1)

  await regionTools.click()
  await menu.getByRole('menuitemradio', { name: 'Frame' }).click()
  await drag(await blank(155, 128), await blank(325, 244))
  await panel.getByRole('spinbutton', { name: 'Frame width' }).waitFor()
  const label = page.locator('.sketch-frame .sketch-region-label')
  const labelBox = await label.boundingBox()
  const before = (await saved()).objects
  await drag({ x: labelBox.x + 8, y: labelBox.y + labelBox.height / 2 },
    { x: labelBox.x + 48, y: labelBox.y + labelBox.height / 2 + 12 })
  const after = (await saved()).objects
  for (const kind of ['frame', 'ellipse', 'line']) {
    const movedX = after.find(object => object.kind === kind).x - before.find(object => object.kind === kind).x
    assert.equal(Math.sign(movedX), kind === 'line' ? 0 : 1, kind)
  }
  await regionTools.click()
  await menu.getByRole('menuitemradio', { name: 'Section' }).click()
  await drag(await blank(295, 415), await blank(555, 585))
  await panel.getByRole('spinbutton', { name: 'Section width' }).waitFor()
  const section = (await saved()).objects.find(object => object.kind === 'section')
  assert.ok(section.width > 0 && section.height > 0)

  await page.setViewportSize({ width: 740, height: 560 })
  await assertDocked()
  await shapeTools.click()
  const box = await menu.boundingBox()
  assert.ok(box.x >= 0 && box.x + box.width <= 740 && box.y >= 0)
  await page.mouse.click((await blank(50, box.y - 16)).x, box.y - 16)
  assert.equal(await menu.isVisible(), false)
  await regionTools.click()
  await page.keyboard.press('Tab')
  assert.equal(await menu.isVisible(), false)
  assert.equal(await toolbar.getByRole('button', { name: 'Draw arrow' }).evaluate(node => node === document.activeElement), true)

  const client = await page.context().newCDPSession(page)
  await client.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.6 })
  await page.locator('html[data-magnified]').waitFor()
  const magnified = await toolbar.evaluate(node => {
    const { left, width, height, bottom } = node.getBoundingClientRect()
    const view = window.visualViewport
    return {
      centerOffset: (left + width / 2 - view.offsetLeft - view.width / 2) * view.scale,
      bottomInset: (view.offsetTop + view.height - bottom) * view.scale,
      height: height * view.scale,
    }
  })
  assert.ok(Math.abs(magnified.centerOffset) < 1)
  assert.ok(Math.abs(magnified.bottomInset - 12) < 1)
  assert.ok(Math.abs(magnified.height - 48) < 1)
  await client.detach()

  const reopened = await browser.newPage({ viewport })
  await reopened.goto(address + '#context=1&frame=reports&page=%2F&view=canvas')
  await reopened.locator('.sketch-section').waitFor()
  assert.equal(await reopened.locator('.sketch-object').count(), 5)
})

test('edit text in place and resize selected sketches directly on the canvas', async t => {
  const { address, browser, file, page, viewport } = await sketchFixture(t)
  const status = page.locator('#sketch-save')
  const canvas = page.locator('#viewport')
  const saved = () => readFile(file, 'utf8').then(JSON.parse)
  async function record(kind) { return (await saved()).objects.find(object => object.kind === kind) }
  async function point(x, y) { return { x: (await canvas.boundingBox()).x + x, y } }
  async function startDrag(locator, dx, dy) {
    const box = await locator.boundingBox()
    const x = Math.round(box.x + box.width / 2)
    const y = Math.round(box.y + box.height / 2)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 4 })
  }
  async function draw(name, from, to) {
    if (name) await page.getByRole('button', { name }).click()
    const a = await point(...from)
    const b = await point(...to)
    await page.mouse.move(a.x, a.y)
    await page.mouse.down()
    await page.mouse.move(b.x, b.y, { steps: 4 })
    await page.mouse.up()
    await status.waitFor({ state: 'hidden' })
  }
  const handle = name => page.locator('.sketch-selection [data-sketch-handle="' + name + '"]')
  const saveDrag = async () => {
    await page.mouse.up()
    await status.waitFor({ state: 'hidden' })
  }

  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  const zoom = page.getByRole('combobox', { name: 'Canvas zoom' })
  await zoom.selectOption('1')
  await draw('Draw rectangle', [95, 150], [255, 230])
  const rectangle = page.locator('.sketch-rectangle')
  const initial = await record('rectangle')
  assert.deepEqual([initial.width, initial.height], [160, 80])
  await page.getByRole('combobox', { name: 'Canvas zoom' }).selectOption('0.5')
  await page.keyboard.down('Shift')
  await startDrag(handle('se'), 20, 3)
  assert.equal((await record('rectangle')).width, 160)
  await saveDrag()
  await page.keyboard.up('Shift')
  let resized = await record('rectangle')
  assert.deepEqual([resized.x, resized.y, resized.width, resized.height], [initial.x, initial.y, 200, 100])
  assert.equal(await page.getByRole('spinbutton', { name: 'Rectangle width', exact: true }).inputValue(), '200')
  await startDrag(handle('w'), -14, 0)
  await saveDrag()
  resized = await record('rectangle')
  assert.deepEqual([resized.x, resized.width, resized.height], [initial.x - 28, 228, 100])

  await page.keyboard.down('Alt')
  await startDrag(handle('s'), 0, 11)
  await saveDrag()
  await page.keyboard.up('Alt')
  const centered = await record('rectangle')
  assert.deepEqual([centered.y, centered.height], [resized.y - 22, 144])
  const beforeCancel = await saved()
  await startDrag(handle('ne'), 30, -18)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  assert.deepEqual(await saved(), beforeCancel)
  assert.equal(await rectangle.evaluate(node => node.offsetWidth), 228)

  await page.keyboard.press('r')
  assert.equal(await page.getByRole('button', { name: 'Draw rectangle' }).getAttribute('aria-pressed'), 'true')
  await page.keyboard.down('Shift')
  await draw(null, [115, 315], [185, 343])
  await page.keyboard.up('Shift')
  const square = (await saved()).objects.filter(object => object.kind === 'rectangle').at(-1)
  assert.deepEqual([square.width, square.height], [140, 140])

  await page.keyboard.press('o')
  assert.equal(await page.getByRole('button', { name: 'Draw ellipse' }).getAttribute('aria-pressed'), 'true')
  await page.keyboard.down('Shift')
  await draw(null, [320, 360], [278, 390])
  await page.keyboard.up('Shift')
  const circle = await record('ellipse')
  assert.deepEqual([circle.width, circle.height], [84, 84])
  await page.keyboard.press('r')
  await page.keyboard.press('v')
  assert.equal(await canvas.getAttribute('data-sketch-tool'), null)

  await page.getByRole('button', { name: 'Shape tools' }).click()
  await page.getByRole('menuitemradio', { name: 'Line', exact: true }).click()
  await draw(null, [340, 268], [480, 320])
  const line = await record('line')
  await startDrag(handle('end'), -30, 16)
  await saveDrag()
  const changedLine = await record('line')
  assert.deepEqual([changedLine.x, changedLine.y, changedLine.dx, changedLine.dy], [line.x, line.y, line.dx - 60, line.dy + 32])

  const typing = page.getByRole('textbox', { name: 'Canvas text content' })
  await page.getByRole('button', { name: 'Add text' }).click()
  const textStart = await point(490, 150)
  await page.mouse.click(textStart.x, textStart.y)
  await typing.waitFor()
  assert.deepEqual(await typing.evaluate(field => [
    field.placeholder, getComputedStyle(field).backgroundColor, getComputedStyle(field).resize,
    getComputedStyle(document.querySelector('.sketch-selection')).outlineStyle,
  ]), ['', 'rgba(0, 0, 0, 0)', 'none', 'none'])
  const empty = await typing.boundingBox()
  assert.ok(empty.width <= 2)
  await typing.pressSequentially('Type directly on the canvas')
  const growing = await typing.boundingBox()
  assert.ok(growing.width > 90 && Math.abs(growing.x - empty.x) < 1)
  await typing.press('Enter')
  await typing.pressSequentially('Second line')
  assert.ok((await typing.boundingBox()).height > growing.height)
  await typing.press('Control+Enter')
  await status.waitFor({ state: 'hidden' })
  const auto = await record('text')
  assert.equal(auto.text, 'Type directly on the canvas\nSecond line')
  assert.equal(auto.width, undefined)
  await page.locator('.sketch-text').dblclick()
  await typing.fill('This edit is cancelled')
  await typing.press('Escape')
  assert.equal((await record('text')).text, auto.text)

  await draw('Add text', [450, 400], [600, 470])
  const fixed = page.locator('.sketch-text[data-fixed-text]')
  const field = await typing.boundingBox()
  assert.deepEqual([field.width, field.height], [150, 70])
  await typing.fill('This sentence wraps naturally in a fixed text box. <strong>Plain text</strong>')
  assert.equal((await typing.boundingBox()).width, field.width)
  assert.equal(await typing.evaluate(node => node.wrap), 'soft')
  await typing.press('Control+Enter')
  await status.waitFor({ state: 'hidden' })
  assert.equal(await fixed.locator('strong').count(), 0)
  await startDrag(handle('e'), 26, 0)
  await saveDrag()
  const fixedRecord = (await saved()).objects.filter(object => object.kind === 'text').at(-1)
  assert.deepEqual([fixedRecord.width, fixedRecord.height, fixedRecord.fontSize], [352, 140, auto.fontSize])
  // The live app iframe overlaps this sketch and must sit behind its handles.
  const preview = await page.locator('#app-preview').boundingBox()
  const canvasBox = await canvas.boundingBox()
  const left = Math.max(preview.x, canvasBox.x) + 12
  const top = Math.max(preview.y, 0) + 20
  await page.keyboard.press('r')
  await draw(null, [left - canvasBox.x, top], [left - canvasBox.x + 50, top + 42])
  const overlapping = page.locator('.sketch-rectangle[data-selected]')
  await overlapping.waitFor()
  const canGrab = await handle('se').evaluate(node => {
    const box = node.getBoundingClientRect()
    return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === node
  })
  assert.equal(canGrab, true)

  const reloaded = await browser.newPage({ viewport })
  await reloaded.goto(address + '#context=1&frame=reports&page=%2F&view=canvas')
  const restored = reloaded.locator('.sketch-text[data-fixed-text]')
  await restored.waitFor()
  assert.equal(await restored.locator('.sketch-text-copy').textContent(), fixedRecord.text)
  assert.equal(await restored.evaluate(node => node.offsetWidth), fixedRecord.width)
})

test('share a named sketch, apply project styles, and arrange a sketch with Auto layout', async t => {
  const { address, browser, file, page, viewport } = await sketchFixture(t, true)
  const panel = page.locator('#localhost-inspector-dock')
  const toolbar = page.getByRole('toolbar', { name: 'Sketch tools' })
  const canvas = page.locator('#viewport')
  const status = page.locator('#sketch-save')
  const saved = () => readFile(file, 'utf8').then(JSON.parse)
  const get = async kind => (await saved()).objects.find(object => object.kind === kind)
  const button = name => panel.getByRole('button', { name, exact: true })
  const layer = name => page.getByRole('treeitem', { name, exact: true })
  const zoom = page.getByRole('combobox', { name: 'Canvas zoom' })
  const point = async x => (await canvas.boundingBox()).x + x
  async function place(tool, x, y) {
    await toolbar.getByRole('button', { name: tool, exact: true }).click()
    await page.mouse.click(await point(x), y)
    await status.waitFor({ state: 'hidden' })
  }
  async function number(name, value) {
    const field = panel.getByRole('spinbutton', { name, exact: true })
    await field.fill(value)
    await field.press('Enter')
    await status.waitFor({ state: 'hidden' })
  }
  await toolbar.waitFor()
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await zoom.selectOption('1')
  await place('Draw frame', 510, 470)
  await layer('Frame').press('F2')
  const name = page.getByRole('textbox', { name: 'Layer name' })
  await name.fill('Reports sketch')
  await name.press('Enter')
  await status.waitFor({ state: 'hidden' })
  await layer('Reports sketch').waitFor()
  assert.equal((await get('frame')).name, 'Reports sketch')
  assert.equal(await layer('Reports sketch').getAttribute('aria-selected'), 'true')
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await button('Copy sketch link').click()
  const link = await page.evaluate(() => navigator.clipboard.readText())
  assert.equal(new URLSearchParams(new URL(link).hash.slice(1)).get('sketch'), (await get('frame')).id)
  const shared = await browser.newPage({ viewport })
  await shared.goto(link)
  await shared.locator('.sketch-frame[data-selected]').waitFor()
  assert.equal(await shared.locator('.sketch-frame[data-selected] .sketch-region-label').textContent(), 'Reports sketch')
  await shared.close()

  await place('Add text', 155, 155)
  const text = page.getByRole('textbox', { name: 'Canvas text content' })
  await text.fill('Quarterly reports')
  await text.press('Control+Enter')
  await status.waitFor({ state: 'hidden' })
  await button('Apply text styles').click()
  await page.getByRole('option', { name: /heading/ }).click()
  await status.waitFor({ state: 'hidden' })
  assert.equal((await get('text')).typography.name, '--text-heading')
  assert.deepEqual(await page.locator('.sketch-text').evaluate(node => {
    const css = getComputedStyle(node)
    return [css.fontSize, css.fontWeight, css.lineHeight, css.letterSpacing]
  }), ['28px', '700', '36px', '-1px'])
  await place('Draw rectangle', 165, 245)
  await button('Rectangle color styles').click()
  await page.getByRole('option', { name: /ink/i }).click()
  await status.waitFor({ state: 'hidden' })
  assert.equal((await get('rectangle')).paint.variable, '--ink')
  const original = { rectangle: await get('rectangle'), text: await get('text') }
  const radius = panel.getByRole('spinbutton', { name: 'Rectangle corner radius', exact: true })
  await radius.fill('')
  assert.equal(await radius.getAttribute('placeholder'), '0')
  await radius.press('Escape')
  const weight = panel.getByRole('spinbutton', { name: 'Rectangle stroke weight', exact: true })
  await weight.fill('')
  assert.equal(await weight.getAttribute('placeholder'), '0')
  await weight.press('Escape')

  async function selectPair() {
    await layer('Quarterly reports').locator('.workspace-layer-line').click()
    await layer('Rectangle').locator('.workspace-layer-line').click({ modifiers: ['Shift'] })
  }
  await selectPair()
  await page.keyboard.press('Shift+a')
  await status.waitFor({ state: 'hidden' })
  await button('Undo grouping').click()
  await status.waitFor({ state: 'hidden' })
  assert.equal(await get('stack'), undefined)
  for (const kind of ['text', 'rectangle']) {
    const record = await get(kind)
    assert.deepEqual([record.x, record.y], [original[kind].x, original[kind].y])
  }
  await selectPair()
  await button('Make horizontal Auto layout').click()
  await status.waitFor({ state: 'hidden' })
  const stack = page.locator('.sketch-stack')
  assert.equal(await stack.evaluate(node => getComputedStyle(node).flexDirection), 'row')
  assert.deepEqual((await get('stack')).children, [original.text.id, original.rectangle.id])
  assert.equal(await button('Horizontal flow').getAttribute('aria-pressed'), 'true')
  await number('Gap', '24')
  await number('Horizontal padding', '18')
  await number('Vertical padding', '14')
  await button('Expand individual padding').click()
  await number('Left padding', '22')
  await button('Vertical flow').click()
  await status.waitFor({ state: 'hidden' })
  await button('Align center').click()
  await status.waitFor({ state: 'hidden' })
  await button('Reverse flow').click()
  await status.waitFor({ state: 'hidden' })
  assert.equal((await get('stack')).axis, 'column-reverse')
  await button('Reverse flow').click()
  await status.waitFor({ state: 'hidden' })
  assert.deepEqual(await stack.evaluate(node => {
    const css = getComputedStyle(node)
    return [css.flexDirection, css.gap, css.padding, css.alignItems]
  }), ['column', '24px', '14px 18px 14px 22px', 'center'])
  await layer('Quarterly reports').locator('.workspace-layer-line').click()
  await button('Move later').click()
  await status.waitFor({ state: 'hidden' })
  assert.deepEqual((await get('stack')).children, [original.rectangle.id, original.text.id])

  const label = stack.locator('.sketch-region-label')
  const bounds = await label.boundingBox()
  const x = bounds.x + bounds.width / 2, y = bounds.y + bounds.height / 2
  const before = await get('stack')
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 60, y + 38, { steps: 4 })
  await page.mouse.up()
  await status.waitFor({ state: 'hidden' })
  const positioned = await get('stack')
  assert.deepEqual([positioned.x - before.x, positioned.y - before.y], [60, 38])
  await page.reload()
  await stack.waitFor()
  await layer('Auto layout').locator(':scope > .workspace-layer-line').click()
  await button('Ungroup Auto layout').waitFor()
  assert.equal(await button('Vertical flow').getAttribute('aria-pressed'), 'true')
  assert.equal(await button('Align center').getAttribute('aria-pressed'), 'true')
  assert.equal(await panel.getByRole('spinbutton', { name: 'Left padding', exact: true }).inputValue(), '22')
  assert.deepEqual(await stack.locator(':scope > .sketch-object').evaluateAll(nodes => nodes.map(node => node.dataset.sketchId)), positioned.children)
  await layer('Quarterly reports').locator('.workspace-layer-line').click()
  await button('Text style heading').waitFor()
  await layer('Rectangle').locator('.workspace-layer-line').click()
  await button('Color style --ink').waitFor()
  assert.equal(await panel.getByText('--ink', { exact: true }).count(), 0)
  await layer('Auto layout').locator(':scope > .workspace-layer-line').click()
  const children = page.locator('.sketch-stack .sketch-object')
  const boxes = await children.evaluateAll(nodes => nodes.map(node => {
    const { x, y } = node.getBoundingClientRect()
    return [node.dataset.sketchId, x, y]
  }))
  await button('Ungroup Auto layout').click()
  await status.waitFor({ state: 'hidden' })
  assert.equal(await get('stack'), undefined)
  for (const [id, x, y] of boxes) {
    const after = await page.locator('[data-sketch-id="' + id + '"]').boundingBox()
    assert.ok(Math.abs(after.x - x) < 2 && Math.abs(after.y - y) < 2)
  }
  assert.equal(new URL(address).origin, new URL(link).origin)
})

test('double-click to rename a frame in Layers and on the canvas', async t => {
  const { page, file } = await sketchFixture(t)
  const toolbar = page.getByRole('toolbar', { name: 'Sketch tools' })
  const status = page.locator('#sketch-save')
  const layer = name => page.getByRole('treeitem', { name, exact: true })
  await toolbar.waitFor()
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await page.getByRole('combobox', { name: 'Canvas zoom' }).selectOption('0.5')
  const left = (await page.locator('#viewport').boundingBox()).x
  await toolbar.getByRole('button', { name: 'Draw frame' }).click()
  await page.mouse.click(left + 190, 265)
  await status.waitFor({ state: 'hidden' })
  const frame = page.locator('.sketch-frame')
  const label = frame.locator('.sketch-region-label')
  await page.mouse.click(left + 50, 510)
  await layer('Frame').locator(':scope > .workspace-layer-line').dblclick()
  const rowEditor = layer('Frame').getByRole('textbox', { name: 'Layer name' })
  const textTool = toolbar.getByRole('button', { name: 'Add text' })
  await page.keyboard.press('Shift+S')
  await page.keyboard.type('teveX')
  await page.keyboard.press('Backspace')
  assert.equal(await rowEditor.inputValue(), 'Steve')
  assert.equal(await textTool.getAttribute('aria-pressed'), 'false')
  await rowEditor.press('Enter')
  await status.waitFor({ state: 'hidden' })
  await layer('Steve').waitFor()
  assert.equal(await label.textContent(), 'Steve')

  await layer('Steve').locator(':scope > .workspace-layer-line').dblclick()
  const cancelEditor = layer('Steve').getByRole('textbox', { name: 'Layer name' })
  await page.keyboard.type('Draft')
  await cancelEditor.press('Escape')
  await layer('Steve').waitFor()
  assert.equal(await label.textContent(), 'Steve')

  await label.dblclick()
  const canvasEditor = frame.getByRole('textbox', { name: 'Layer name' })
  await canvasEditor.fill('Discarded rename')
  await canvasEditor.press('Escape')
  assert.equal(await label.textContent(), 'Steve')
  await label.dblclick()
  await canvasEditor.fill('Report directions')
  await canvasEditor.press('Enter')
  await status.waitFor({ state: 'hidden' })
  await layer('Report directions').waitFor()
  assert.equal(JSON.parse(await readFile(file, 'utf8')).objects[0].name, 'Report directions')
  await page.reload()
  await layer('Report directions').waitFor()
  assert.equal(await label.textContent(), 'Report directions')
  await page.keyboard.press('t')
  assert.equal(await textTool.getAttribute('aria-pressed'), 'true')
})

test('drag a selection box around sketches and extend or cancel it', async t => {
  const { page, file } = await sketchFixture(t)
  await page.getByRole('toolbar', { name: 'Sketch tools' }).waitFor()
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await page.getByRole('combobox', { name: 'Canvas zoom' }).selectOption('0.5')
  const { x: left } = await page.locator('#viewport').boundingBox()
  const status = page.locator('#sketch-save')
  const marquee = page.locator('.sketch-marquee')
  const selectionBounds = page.locator('.sketch-selection-bounds')
  const layers = page.getByRole('tree', { name: 'Layers' })
  const panel = page.locator('#localhost-inspector-dock')
  const autoLayout = panel.getByRole('button', { name: 'Make vertical Auto layout' })
  const selected = () => page.locator('.sketch-object[data-selected]').evaluateAll(nodes => nodes.map(node => node.dataset.sketchId))
  const move = (x, y) => page.mouse.move(left + x, y, { steps: 5 })
  async function start(x, y) {
    await page.mouse.move(left + x, y)
    await page.mouse.down()
  }
  async function drag(x, y, endX, endY) {
    await start(x, y)
    await move(endX, endY)
    await page.mouse.up()
    await status.waitFor({ state: 'hidden' })
  }

  await page.keyboard.press('r')
  await drag(80, 145, 144, 182)
  await page.keyboard.press('o')
  await drag(170, 160, 224, 202)
  await page.keyboard.press('r')
  await drag(246, 179, 293, 218)
  const before = await readFile(file, 'utf8')
  const [rectangle, ellipse, partial] = JSON.parse(before).objects.map(object => object.id)

  await start(270, 238)
  await move(60, 127)
  await marquee.waitFor()
  assert.equal(await page.locator('.sketch-object[data-marquee-hit]').count(), 2)
  assert.equal(await page.locator('.sketch-selection').isVisible(), false)
  await page.mouse.up()
  await marquee.waitFor({ state: 'detached' })
  assert.deepEqual(await selected(), [rectangle, ellipse])
  await selectionBounds.waitFor()
  await autoLayout.waitFor()
  assert.equal(await layers.getByRole('treeitem', { selected: true }).count(), 2)

  await page.keyboard.down('Shift')
  try { await drag(239, 225, 310, 169) }
  finally { await page.keyboard.up('Shift') }
  assert.deepEqual(await selected(), [rectangle, ellipse, partial])
  await start(160, 150)
  await move(230, 208)
  await marquee.waitFor()
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await marquee.waitFor({ state: 'detached' })
  assert.deepEqual(await selected(), [rectangle, ellipse, partial])
  await page.mouse.click(left + 60, 127)
  assert.deepEqual(await selected(), [])
  assert.equal(await readFile(file, 'utf8'), before, 'selection does not modify the sketch file')

  await page.keyboard.press('f')
  await drag(72, 134, 152, 193)
  const frame = await page.locator('.sketch-frame').getAttribute('data-sketch-id')
  await drag(61, 114, 232, 210)
  assert.deepEqual(await selected(), [ellipse, frame])
  assert.equal(await autoLayout.count(), 0)
  await drag(76, 141, 148, 188)
  assert.deepEqual(await selected(), [rectangle])
})

test('move, Option-drag and delete a box selection as one edit', async t => {
  const { page, file } = await sketchFixture(t)
  await page.getByRole('toolbar', { name: 'Sketch tools' }).waitFor()
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await page.getByRole('combobox', { name: 'Canvas zoom' }).selectOption('0.5')
  const { x: left } = await page.locator('#viewport').boundingBox()
  const status = page.locator('#sketch-save')
  const selected = () => page.locator('.sketch-object[data-selected]').evaluateAll(nodes => nodes.map(node => node.dataset.sketchId))
  const saved = () => readFile(file, 'utf8').then(JSON.parse)
  const move = (x, y) => page.mouse.move(left + x, y, { steps: 4 })
  const waitForSave = () => status.waitFor({ state: 'hidden' })
  async function start(x, y) {
    await page.mouse.move(left + x, y)
    await page.mouse.down()
  }
  async function drag(x, y, endX, endY) {
    await start(x, y)
    await move(endX, endY)
    await page.mouse.up()
    await waitForSave()
  }

  await page.keyboard.press('r')
  await drag(85, 145, 145, 186)
  await page.keyboard.press('o')
  await drag(174, 149, 224, 195)
  await page.keyboard.press('r')
  await drag(360, 120, 400, 155)
  const before = await saved()
  const [rectangle, ellipse, outside] = before.objects
  const pair = [rectangle.id, ellipse.id]
  await drag(75, 132, 235, 204)
  const outline = page.locator('.sketch-selection-bounds')
  const initialBox = await outline.boundingBox()
  await start(110, 158)
  await move(145, 223)
  const viewport = page.locator('#viewport')
  const moveCursor = await viewport.evaluate(node => getComputedStyle(node).cursor)
  const previewBox = await outline.boundingBox()
  assert.deepEqual([previewBox.x - initialBox.x, previewBox.y - initialBox.y], [35, 65])
  assert.deepEqual(await saved(), before)
  await page.mouse.up()
  await waitForSave()
  assert.deepEqual(await selected(), pair)
  const moved = await saved()
  assert.deepEqual(moved.objects, [rectangle, ellipse].map(item => ({ ...item, x: item.x + 70, y: item.y + 130 })).concat(outside))
  assert.equal(moved.revision, before.revision + 1)

  await page.keyboard.down('Alt')
  try { await drag(145, 223, 205, 293) }
  finally { await page.keyboard.up('Alt') }
  const duplicated = await saved()
  const copies = duplicated.objects.slice(3)
  assert.equal(duplicated.revision, moved.revision + 1)
  assert.deepEqual(duplicated.objects.slice(0, 3), moved.objects)
  assert.deepEqual(copies.map(({ id, ...item }) => item), moved.objects.slice(0, 2).map(({ id, ...item }) => ({ ...item, x: item.x + 120, y: item.y + 140 })))
  assert.deepEqual(await selected(), copies.map(item => item.id))

  await page.keyboard.down('Alt')
  try {
    await start(205, 293)
    await move(260, 337)
    assert.equal(await page.locator('[data-copy-preview]').count(), 2)
    assert.equal(await viewport.evaluate(node => getComputedStyle(node).cursor), moveCursor)
    await page.keyboard.press('Escape')
    await page.mouse.up()
  } finally { await page.keyboard.up('Alt') }
  assert.deepEqual(await selected(), copies.map(item => item.id))
  assert.deepEqual(await saved(), duplicated)
  assert.equal(await page.locator('[data-copy-preview]').count(), 0)

  await page.keyboard.press('Backspace')
  await waitForSave()
  assert.deepEqual(await selected(), [])
  assert.deepEqual((await saved()).objects, moved.objects)
  assert.equal((await saved()).revision, duplicated.revision + 1)

  // Pressing Option after a single-object drag begins restores the original and moves a copy.
  await start(372, 134)
  await move(389, 155)
  await page.keyboard.down('Alt')
  try {
    await move(438, 172)
    await page.mouse.up()
  } finally { await page.keyboard.up('Alt') }
  await waitForSave()
  const singleCopy = (await saved()).objects.at(-1)
  assert.notEqual(singleCopy.id, outside.id)
  assert.deepEqual(singleCopy, { ...outside, id: singleCopy.id, x: outside.x + 132, y: outside.y + 76 })
  assert.deepEqual(await selected(), [singleCopy.id])
  assert.deepEqual((await saved()).objects.slice(0, 3), moved.objects)
  await page.reload()
  await page.locator('.sketch-object').last().waitFor()
  assert.deepEqual(await page.locator('.sketch-object').evaluateAll(nodes => nodes.map(node => node.dataset.sketchId)),
    [...moved.objects, singleCopy].map(item => item.id))
  const movedRectangle = await page.locator('[data-sketch-id="' + rectangle.id + '"]').boundingBox()
  const movedEllipse = await page.locator('[data-sketch-id="' + ellipse.id + '"]').boundingBox()
  await page.mouse.move(movedRectangle.x - 10, movedRectangle.y - 10)
  await page.mouse.down()
  await page.mouse.move(movedEllipse.x + movedEllipse.width + 10, movedEllipse.y + movedEllipse.height + 10, { steps: 4 })
  await page.mouse.up()
  assert.deepEqual(await selected(), pair)
  await page.keyboard.press('Delete')
  await waitForSave()
  assert.deepEqual((await saved()).objects, [outside, singleCopy])
})

test('Option-drag duplicates Auto layout with independent child layers', async t => {
  const { page, file } = await sketchFixture(t)
  await page.getByRole('toolbar', { name: 'Sketch tools' }).waitFor()
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await page.getByRole('combobox', { name: 'Canvas zoom' }).selectOption('0.5')
  const { x: left } = await page.locator('#viewport').boundingBox()
  const status = page.locator('#sketch-save')
  const saved = () => readFile(file, 'utf8').then(JSON.parse)
  async function drag(x, y, dx, dy) {
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 4 })
    await page.mouse.up()
    await status.waitFor({ state: 'hidden' })
  }
  await page.keyboard.press('r')
  await drag(left + 85, 145, 60, 40)
  await page.keyboard.press('o')
  await drag(left + 174, 149, 50, 46)
  await drag(left + 75, 132, 160, 72)
  await page.keyboard.press('Shift+a')
  await status.waitFor({ state: 'hidden' })
  const before = await saved()
  const [rectangle, ellipse, stack] = before.objects
  const label = await page.locator('.sketch-stack .sketch-region-label').boundingBox()
  await page.keyboard.down('Alt')
  try { await drag(label.x + 10, label.y + label.height / 2, 230, 32) }
  finally { await page.keyboard.up('Alt') }
  const { objects } = await saved()
  assert.deepEqual(objects.slice(0, 3), before.objects)
  const [copy, copiedRectangle, copiedEllipse] = objects.slice(3)
  assert.deepEqual(copy, { ...stack, id: copy.id, x: stack.x + 460, y: stack.y + 64, children: [copiedRectangle.id, copiedEllipse.id] })
  assert.deepEqual(copiedRectangle, { ...rectangle, id: copiedRectangle.id })
  assert.deepEqual(copiedEllipse, { ...ellipse, id: copiedEllipse.id })
  const selectedStack = page.locator('.sketch-stack[data-selected]')
  assert.equal(await selectedStack.getAttribute('data-sketch-id'), copy.id)
  assert.equal(await selectedStack.locator(':scope > .sketch-object').count(), 2)

  await page.keyboard.press('Delete')
  await status.waitFor({ state: 'hidden' })
  assert.deepEqual((await saved()).objects, before.objects)
  const child = await page.locator('.sketch-stack .sketch-rectangle').boundingBox()
  await page.keyboard.down('Alt')
  try { await drag(child.x + 12, child.y + 12, 210, 30) }
  finally { await page.keyboard.up('Alt') }
  const detached = page.locator('#canvas-sketch > .sketch-rectangle[data-selected]')
  const position = await detached.boundingBox()
  assert.ok(Math.abs(position.x - child.x - 210) < 1 && Math.abs(position.y - child.y - 30) < 1)
  assert.deepEqual((await saved()).objects.slice(0, 3), before.objects)

  const beforeMove = await saved()
  const stackBounds = await page.locator('.sketch-stack').boundingBox()
  await drag(stackBounds.x - 10, stackBounds.y - 35, position.x + position.width - stackBounds.x + 20,
    Math.max(position.y + position.height, stackBounds.y + stackBounds.height) - stackBounds.y + 45)
  assert.equal(await page.locator('.sketch-object[data-selected]').count(), 2)
  await drag(child.x + 12, child.y + 12, 25, 20)
  assert.equal(await page.locator('.sketch-object[data-selected]').count(), 2)
  assert.deepEqual((await saved()).objects, beforeMove.objects.map(item =>
    stack.children.includes(item.id) ? item : { ...item, x: item.x + 50, y: item.y + 40 }))
})

test('drawing and moving regions updates nested sketch layers', async t => {
  const { page, file } = await sketchFixture(t)
  const toolbar = page.getByRole('toolbar', { name: 'Sketch tools' })
  const status = page.locator('#sketch-save')
  const saved = () => readFile(file, 'utf8').then(JSON.parse)
  const layers = page.getByRole('tree', { name: 'Layers' })
  const row = name => layers.getByRole('treeitem', { name, exact: true })
  const children = row => row.locator(':scope > [role="group"] > [role="treeitem"]')
  const labels = rows => rows.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))
  await toolbar.waitFor()
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await page.getByRole('combobox', { name: 'Canvas zoom' }).selectOption('0.25')
  const canvas = await page.locator('#viewport').boundingBox()
  const dock = await page.locator('#localhost-inspector-dock').boundingBox()
  const preview = await page.locator('#app-preview').boundingBox()
  const blankLeft = preview.x - canvas.x
  const blankRight = dock.x - preview.x - preview.width
  const left = blankLeft >= blankRight ? canvas.x + 10 : preview.x + preview.width + 10
  async function drag(x, y, endX, endY) {
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(endX, endY, { steps: 5 })
    await page.mouse.up()
    await status.waitFor({ state: 'hidden' })
  }
  async function draw(key, x, y, endX, endY) {
    await page.keyboard.press(key)
    await drag(left + x, y, left + endX, endY)
  }

  await draw('r', 45, 194, 98, 231)
  await draw('o', 140, 206, 191, 257)
  await page.keyboard.press('t')
  await page.mouse.click(left + 42, 310)
  const editor = page.getByRole('textbox', { name: 'Canvas text content' })
  await editor.fill('Sketch note')
  await editor.press('Control+Enter')
  await status.waitFor({ state: 'hidden' })
  await draw('r', 226, 265, 270, 295)
  const outsideId = (await saved()).objects.at(-1).id

  await draw('Shift+s', 20, 160, 246, 390)
  await row('Section').waitFor()
  assert.deepEqual(await labels(children(row('Section'))), ['Rectangle', 'Ellipse', 'Sketch note'])
  assert.equal(await layers.locator('[data-outline-key="sketch:' + outsideId + '"]').getAttribute('aria-level'), '1')

  await draw('f', 43, 182, 112, 259)
  assert.deepEqual(await labels(children(row('Section'))), ['Ellipse', 'Sketch note', 'Frame'])
  assert.deepEqual(await labels(children(row('Frame'))), ['Rectangle'])

  await page.mouse.dblclick(left + 207, 350)
  const section = page.locator('.sketch-section')
  const sectionEditor = section.getByRole('textbox', { name: 'Layer name' })
  await sectionEditor.fill('Report exploration')
  await sectionEditor.press('Enter')
  await status.waitFor({ state: 'hidden' })
  await row('Report exploration').waitFor()
  assert.deepEqual(await labels(children(row('Report exploration'))), ['Ellipse', 'Sketch note', 'Frame'])

  const circle = await page.locator('.sketch-ellipse').boundingBox()
  await drag(circle.x + circle.width / 2, circle.y + circle.height / 2, circle.x + circle.width / 2, 70)
  await layers.locator('[role="treeitem"][aria-label="Ellipse"][aria-level="1"]').waitFor()
  const before = (await saved()).objects
  const sectionLabel = await section.locator('.sketch-region-label').boundingBox()
  const x = Math.round(sectionLabel.x + sectionLabel.width / 2)
  const y = Math.round(sectionLabel.y + sectionLabel.height / 2)
  await drag(x, y, x + 23, y + 32)
  for (const current of (await saved()).objects) {
    const original = before.find(object => object.id === current.id)
    const moves = current.id !== outsideId && current.kind !== 'ellipse'
    assert.deepEqual([current.x - original.x, current.y - original.y], moves ? [92, 128] : [0, 0], current.kind)
  }

  await page.reload()
  await row('Report exploration').waitFor()
  assert.deepEqual(await labels(children(row('Report exploration'))), ['Sketch note', 'Frame'])
  assert.deepEqual(await labels(children(row('Frame'))), ['Rectangle'])
  await row('Report exploration').locator(':scope > .workspace-layer-line').click()
  await page.keyboard.press('Delete')
  await status.waitFor({ state: 'hidden' })
  assert.deepEqual((await saved()).objects.map(object => object.kind), ['ellipse', 'rectangle'])
})

test('draw and select nested sketch regions, and keep the same children after a frame resize', async t => {
  const { page, browser, address, viewport, file } = await sketchFixture(t)
  const toolbar = page.getByRole('toolbar', { name: 'Sketch tools' })
  const status = page.locator('#sketch-save')
  const saved = () => readFile(file, 'utf8').then(JSON.parse)
  const node = id => page.locator('[data-sketch-id="' + id + '"]')
  const row = id => page.locator('[data-outline-key="sketch:' + id + '"]')
  await toolbar.waitFor()
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await page.getByRole('combobox', { name: 'Canvas zoom' }).selectOption('0.25')
  const { x: left } = await page.locator('#viewport').boundingBox()
  async function drag(x, y, endX, endY) {
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(endX, endY, { steps: 5 })
    await page.mouse.up()
    await status.waitFor({ state: 'hidden' })
  }
  async function draw(key, x, y, endX, endY) {
    if (key) await page.keyboard.press(key)
    await drag(left + x, y, left + endX, endY)
  }
  await draw('f', 28, 115, 255, 415)
  await draw('f', 52, 151, 212, 340)
  await draw('Shift+s', 76, 196, 191, 308)
  await draw('Shift+s', 95, 217, 168, 289)
  await toolbar.getByRole('button', { name: 'Shape tools' }).click()
  await toolbar.getByRole('menuitemradio', { name: 'Triangle' }).click()
  await draw(null, 108, 237, 153, 278)
  const [outer, inner, section, nested, triangle] = (await saved()).objects
  assert.deepEqual([outer.kind, inner.kind, section.kind, nested.kind, triangle.kind],
    ['frame', 'frame', 'section', 'section', 'triangle'])
  assert.deepEqual([outer.parentId, inner.parentId, section.parentId, nested.parentId, triangle.parentId],
    [null, outer.id, inner.id, section.id, nested.id])
  assert.equal(await node(inner.id).locator('.sketch-region-label').isVisible(), false)

  await page.mouse.click(left + 20, 525)
  await page.mouse.move(left + 130, 255)
  assert.equal(await node(outer.id).getAttribute('data-sketch-hover'), '')
  assert.equal(await row(outer.id).getAttribute('data-hovered'), '')
  await page.mouse.click(left + 130, 255)
  assert.equal(await node(outer.id).getAttribute('data-selected'), '')
  await page.mouse.dblclick(left + 130, 255)
  assert.equal(await node(inner.id).getAttribute('data-selected'), '')
  await page.keyboard.down('Control')
  await page.mouse.move(left + 131, 255)
  assert.equal(await node(triangle.id).getAttribute('data-sketch-hover'), '')
  await page.mouse.click(left + 131, 255)
  await page.keyboard.up('Control')
  assert.equal(await node(triangle.id).getAttribute('data-selected'), '')
  await page.keyboard.press('Shift+Enter')
  assert.equal(await node(nested.id).getAttribute('data-selected'), '')

  const outerLabel = node(outer.id).locator('.sketch-region-label')
  await outerLabel.click()
  const handle = await page.locator('.sketch-selection [data-sketch-handle="se"]').boundingBox()
  const x = handle.x + handle.width / 2
  const y = handle.y + handle.height / 2
  await drag(x, y, x - 155, y)
  const resized = (await saved()).objects
  assert.equal(resized[0].width, outer.width - 620)
  assert.deepEqual(resized.slice(1), [inner, section, nested, triangle])

  const labelBox = await outerLabel.boundingBox()
  await drag(labelBox.x + 5, labelBox.y + 5, labelBox.x + 27, labelBox.y + 35)
  const moved = (await saved()).objects
  for (let i = 0; i < moved.length; i++) {
    assert.deepEqual([moved[i].x - resized[i].x, moved[i].y - resized[i].y], [88, 120])
    assert.equal(moved[i].parentId, resized[i].parentId)
  }
  const reopened = await browser.newPage({ viewport })
  await reopened.goto(address + '#context=1&frame=reports&page=%2F&view=canvas')
  await reopened.locator('.sketch-triangle').waitFor()
  if (await reopened.getByRole('button', { name: 'Expand flow' }).isVisible())
    await reopened.getByRole('button', { name: 'Expand flow' }).click()
  await reopened.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await reopened.getByRole('tree', { name: 'Layers' }).waitFor({ timeout: 7000 })
  const leaf = reopened.locator('[data-outline-key="sketch:' + triangle.id + '"]')
  await leaf.waitFor({ timeout: 7000 })
  assert.equal(await leaf.getAttribute('aria-level'), '5')
})

test('show drawing dimensions, update live modifiers and hit the visible geometry at different zooms', async t => {
  const { page, file } = await sketchFixture(t)
  const toolbar = page.getByRole('toolbar', { name: 'Sketch tools' })
  const status = page.locator('#sketch-save')
  await toolbar.waitFor()
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  const zoom = page.getByRole('combobox', { name: 'Canvas zoom' })
  await zoom.selectOption('0.5')
  const { x: left } = await page.locator('#viewport').boundingBox()
  await page.keyboard.press('o')
  await page.mouse.move(left + 145, 195)
  await page.mouse.down()
  await page.mouse.move(left + 190, 220)
  const circle = page.locator('.sketch-ellipse')
  const measure = page.locator('.sketch-selection .sketch-dimensions')
  assert.equal(await measure.textContent(), '90 × 50')
  await page.keyboard.down('Shift')
  await page.keyboard.down('Alt')
  assert.equal(await measure.textContent(), '180 × 180')
  await page.mouse.up()
  await page.keyboard.up('Alt')
  await page.keyboard.up('Shift')
  await status.waitFor({ state: 'hidden' })
  const ellipseBox = await circle.boundingBox()
  assert.deepEqual([ellipseBox.width, ellipseBox.height], [90, 90])
  assert.ok(Math.abs(ellipseBox.x - left - 100) < 1 && Math.abs(ellipseBox.y - 150) < 1)
  await page.mouse.click(left + 60, 280)
  await page.mouse.move(ellipseBox.x + 2, ellipseBox.y + 2)
  assert.equal(await circle.getAttribute('data-sketch-hover'), null)
  await page.mouse.move(ellipseBox.x + 45, ellipseBox.y + 45)
  assert.equal(await circle.getAttribute('data-sketch-hover'), '')

  await page.keyboard.press('Shift+l')
  await page.mouse.move(left + 210, 275)
  await page.mouse.down()
  await page.mouse.move(left + 270, 303)
  await page.keyboard.down('Shift')
  await page.mouse.up()
  await page.keyboard.up('Shift')
  await status.waitFor({ state: 'hidden' })
  const records = JSON.parse(await readFile(file, 'utf8')).objects
  assert.equal(records[1].dx, records[1].dy)

  const arrow = page.locator('.sketch-arrow')
  for (const scale of ['0.25', '0.5']) {
    await zoom.selectOption(scale)
    const hit = arrow.locator('.sketch-segment-hit')
    const strokeWidth = await hit.evaluate(node => parseFloat(getComputedStyle(node).strokeWidth))
    assert.equal(strokeWidth * Number(scale), 10)
  }

  // Selecting the lower ellipse from Layers must leave the newer paint on top.
  const circleBox = await circle.boundingBox()
  const x = circleBox.x + circleBox.width / 2
  const y = circleBox.y + circleBox.height / 2
  await page.keyboard.press('r')
  await page.mouse.move(x - 20, y - 15)
  await page.mouse.down()
  await page.mouse.move(x + 20, y + 15)
  await page.mouse.up()
  await status.waitFor({ state: 'hidden' })
  const layers = page.getByRole('tree', { name: 'Layers' })
  await layers.getByRole('treeitem', { name: 'Ellipse' }).click()
  assert.equal(await circle.getAttribute('data-selected'), '')
  await page.mouse.click(x, y)
  assert.equal(await page.locator('.sketch-rectangle').getAttribute('data-selected'), '')
})

test('Command-click opens a dismissible Design popover for the exact sketch layer', async t => {
  const { page, file } = await sketchFixture(t)
  const viewport = page.locator('#viewport')
  const dock = page.locator('#localhost-inspector-dock')
  const status = page.locator('#sketch-save')
  await page.getByRole('toolbar', { name: 'Sketch tools' }).waitFor()
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await page.getByRole('combobox', { name: 'Canvas zoom' }).selectOption('0.5')
  const { x: left } = await viewport.boundingBox()
  async function draw(key, x, y, endX, endY) {
    await page.keyboard.press(key)
    await page.mouse.move(left + x, y)
    await page.mouse.down()
    await page.mouse.move(left + endX, endY, { steps: 5 })
    await page.mouse.up()
    await status.waitFor({ state: 'hidden' })
  }
  await draw('f', 35, 118, 335, 447)
  await draw('Shift+s', 72, 172, 310, 390)
  await draw('o', 102, 220, 163, 281)
  await page.keyboard.press('t')
  await page.mouse.click(left + 180, 240)
  const editor = page.getByRole('textbox', { name: 'Canvas text content' })
  await editor.fill('Nested note')
  await editor.press('Control+Enter')
  await status.waitFor({ state: 'hidden' })
  const saved = await readFile(file, 'utf8')
  const { objects } = JSON.parse(saved)
  assert.deepEqual(objects.map(item => item.kind), ['frame', 'section', 'ellipse', 'text'])

  const targets = [
    [0, 0.1, 0.8, 'Frame width'],
    [1, 0.2, 0.8, 'Section width'],
    [2, 0.5, 0.5, 'Ellipse width'],
    [3, 0.5, 0.5, 'Text size'],
  ]
  const sidebar = page.locator('#workspace-sidebar')
  const panel = dock.locator('#inspector-panel')
  for (const [index, dx, dy, field] of targets) {
    if (index) await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
    await page.getByRole('tab', { name: 'Edits', exact: true }).click()
    await page.getByRole('button', { name: 'Collapse Inspector' }).click()
    await page.getByRole('button', { name: 'Open Inspector', exact: true }).waitFor()
    const { id } = objects[index]
    const node = page.locator('[data-sketch-id="' + id + '"]')
    const { x, y, width, height } = await node.boundingBox()
    await page.mouse.move(x + width * dx, y + height * dy)
    await page.keyboard.down('Meta')
    try { await page.mouse.click(x + width * dx, y + height * dy) }
    finally { await page.keyboard.up('Meta') }
    const property = dock.getByRole('spinbutton', { name: field, exact: true })
    await property.waitFor({ timeout: 4000 })
    assert.equal(await dock.getAttribute('data-canvas-paint-target'), 'sketch:' + id)
    assert.equal(await node.getAttribute('data-selected'), '')
    assert.equal(await viewport.getAttribute('data-inspect-command'), null)
    assert.equal(await dock.getAttribute('data-inspector-floating'), '')
    assert.equal(await dock.getAttribute('data-inspector-open'), null)
    assert.equal(await sidebar.isVisible(), false)
    assert.equal(await dock.evaluate(node => node.offsetWidth), 0)
    assert.equal(await panel.evaluate(node => getComputedStyle(node).borderRadius), '12px')
    await property.click()
    assert.equal(await panel.isVisible(), true)
    await page.mouse.click(20, 580)
    await panel.waitFor({ state: 'hidden' })
    assert.equal(await dock.getAttribute('data-inspector-floating'), null)
    assert.equal(await sidebar.isVisible(), false)
  }
  assert.equal(await readFile(file, 'utf8'), saved)
})

test('pasting an image places it under the canvas cursor and persists its asset', async t => {
  const { page, file } = await sketchFixture(t)
  await page.mouse.move(420, 300)
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 100
    canvas.height = 60
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#3366cc'
    ctx.fillRect(0, 0, 100, 60)
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
    const file = new File([blob], 'photo.png', { type: 'image/png' })
    const dt = new DataTransfer()
    dt.items.add(file)
    window.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
  })
  const imageNode = page.locator('.sketch-image')
  await imageNode.waitFor({ timeout: 5000 })
  await page.waitForFunction(() => {
    const img = document.querySelector('.sketch-image .sketch-image-media')
    return img && img.complete && img.naturalWidth === 100
  })
  const box = await imageNode.boundingBox()
  assert.ok(Math.abs((box.x + box.width / 2) - 420) < 12, `expected x center near 420, got ${box.x + box.width / 2}`)
  assert.ok(Math.abs((box.y + box.height / 2) - 300) < 12, `expected y center near 300, got ${box.y + box.height / 2}`)
  await page.waitForFunction(() => !document.querySelector('#sketch-save:not([hidden])'))
  let record
  for (let attempt = 0; attempt < 20 && !record; attempt++) {
    const raw = await readFile(file, 'utf8').catch(() => '')
    if (raw) record = JSON.parse(raw).objects.find(o => o.kind === 'image')
    if (!record) await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.ok(record && /\.png$/.test(record.asset))
})

test('pressing sketch tool hotkeys while UI is hidden does not reveal the Inspector or sidebar', async t => {
  const { page } = await sketchFixture(t)
  const dock = page.locator('#localhost-inspector-dock')
  const sidebar = page.locator('#workspace-sidebar')
  assert.equal(await dock.getAttribute('data-inspector-open'), null)
  assert.equal(await sidebar.isVisible(), false)
  for (const key of ['f', 'r', 'o', 'l', 't', 'v']) {
    await page.keyboard.press(key)
    assert.equal(await dock.getAttribute('data-inspector-open'), null, `key ${key} should not open Inspector`)
    assert.equal(await sidebar.isVisible(), false, `key ${key} should not open sidebar`)
  }
})
