import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { createRecord } from '../../scripts/flow/sketch-objects.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

// One real canvas server with a live app frame, the real Inspector and the real sketch store.
async function undoFixture(t, objects = []) {
  const root = await mkdtemp(join(tmpdir(), 'inspector-sketch-undo-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  const origin = 'http://127.0.0.1:' + port
  const file = join(root, 'sketches.json')
  await mkdir(join(root, 'variants'))
  await Promise.all([
    writeFile(join(root, 'index.html'), '<main><h1>Reports</h1><button style="border:1px solid #333;border-radius:0">Open report</button></main>'),
    writeFile(join(root, 'canvas-project.json'), '{"version":1}'),
    writeFile(join(root, 'map.json'), JSON.stringify({ origin, viewport: { width: 900, height: 600 }, connections: [],
      frames: [{ id: 'reports', label: 'Reports', route: '/', heading: 'Reports', steps: [], checkpoint: [] }] })),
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
  await page.getByRole('toolbar', { name: 'Sketch tools' }).waitFor()
  const undoKey = await page.evaluate(() => /Mac|iPhone|iPad/i.test(navigator.platform) ? 'Meta+z' : 'Control+z')
  const dock = page.locator('#localhost-inspector-dock')
  const canvas = page.locator('#viewport')
  const status = page.locator('#sketch-save')
  const stored = () => readFile(file, 'utf8').then(JSON.parse)
  async function revision(expected) {
    await assert.doesNotReject(async () => {
      for (let tries = 0; (await stored()).revision !== expected; tries++) {
        if (tries > 100) throw Error('Sketch revision stayed at ' + (await stored()).revision + ', expected ' + expected)
        await new Promise(resolve => setTimeout(resolve, 50))
      }
    })
    await status.waitFor({ state: 'hidden' })
    return stored()
  }
  async function draw(x, y, width = 160, height = 80) {
    await page.getByRole('button', { name: 'Draw rectangle' }).click()
    const left = (await canvas.boundingBox()).x
    await page.mouse.move(left + x, y)
    await page.mouse.down()
    await page.mouse.move(left + x + width, y + height, { steps: 4 })
    await page.mouse.up()
  }
  async function drag(locator, dx, dy) {
    const box = await locator.boundingBox()
    const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + dx, y + dy, { steps: 4 })
    await page.mouse.up()
  }
  async function openInspector() {
    await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
    await page.getByRole('combobox', { name: 'Canvas zoom' }).selectOption('1')
  }
  const panel = dock.getByRole('region', { name: 'Design inspector' })
  const focusPanel = () => panel.evaluate(node => node.focus())
  const focusBody = () => page.evaluate(() => { document.activeElement?.blur() })
  const app = page.frameLocator('#app-preview')
  const appRadius = () => app.getByRole('button', { name: 'Open report' }).evaluate(node => getComputedStyle(node).borderTopLeftRadius)
  async function editApp(radius) {
    await page.locator('#app-preview[data-inspector-document]').waitFor()
    await app.getByRole('button', { name: 'Open report' }).click({ modifiers: ['Meta'] })
    await dock.locator('#selected-name').filter({ hasText: 'Open report' }).waitFor()
    const field = dock.getByRole('textbox', { name: 'Corner radius', exact: true })
    await field.fill(String(radius))
    await field.press('Enter')
    await dock.locator('#inspector-panel:not([aria-busy="true"])').waitFor({ state: 'attached' })
    await page.waitForFunction(() => document.querySelector('#localhost-inspector-dock').dataset.undoDomain === 'app')
    assert.equal(await appRadius(), radius + 'px')
  }
  return { page, dock, canvas, status, stored, revision, draw, drag, openInspector, focusPanel, focusBody, undoKey,
    appRadius, editApp, undo: () => page.keyboard.press(undoKey) }
}

const shape = record => record && { id: record.id, x: record.x, y: record.y, width: record.width, height: record.height,
  color: record.paint.color, callsign: record.callsign }

test('Cmd+Z walks a sketch back step by step from the canvas and the Inspector, even after a delete', async t => {
  const f = await undoFixture(t)
  const { page, dock, revision } = f
  await f.openInspector()
  await f.draw(120, 200)
  const drawn = (await revision(1)).objects
  const rectangle = page.locator('.sketch-rectangle')
  await f.drag(rectangle, 60, 40)
  const moved = (await revision(2)).objects
  const box = await page.locator('.sketch-selection [data-sketch-handle="se"]').boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 30, box.y + box.height / 2 + 20, { steps: 4 })
  await page.mouse.up()
  const resized = (await revision(3)).objects
  const width = dock.getByRole('spinbutton', { name: 'Rectangle width', exact: true })
  await width.fill('260')
  await width.press('Enter')
  const widened = (await revision(4)).objects
  const fill = dock.getByRole('textbox', { name: 'Rectangle fill color', exact: true })
  await fill.fill('red')
  await fill.press('Enter')
  const filled = (await revision(5)).objects
  assert.deepEqual(filled.map(shape), [{ ...shape(widened[0]), color: 'rgb(255, 0, 0)' }])
  await rectangle.focus()
  await page.keyboard.press('Delete')
  assert.deepEqual((await revision(6)).objects, [])
  await f.focusBody()
  assert.equal(await page.locator('[data-sketch-id][data-selected]').count(), 0)

  // Nothing is selected after the delete: Undo still restores the same sketch and selects it.
  await f.undo()
  assert.deepEqual((await revision(7)).objects, filled)
  await page.locator('.sketch-rectangle[data-selected]').waitFor()
  await f.undo()
  assert.deepEqual((await revision(8)).objects, widened)
  await f.focusPanel()
  await f.undo()
  assert.deepEqual((await revision(9)).objects, resized)
  assert.equal(await width.inputValue(), String(resized[0].width))
  await f.focusPanel()
  await f.undo()
  assert.deepEqual((await revision(10)).objects, moved)
  await rectangle.focus()
  await f.undo()
  assert.deepEqual((await revision(11)).objects, drawn)
  await f.undo()
  assert.deepEqual((await revision(12)).objects, [])
  assert.equal(await page.locator('[data-sketch-id]').count(), 0)
  assert.equal(await page.locator('.sketch-selection').count(), 0)
  await f.undo()
  await f.status.getByText('Nothing left to undo on the sketch.').waitFor()
  assert.equal((await f.stored()).revision, 12)
})

test('sketch Undo never reverts a saved app edit, and an app edit takes Cmd+Z back', async t => {
  const f = await undoFixture(t)
  const { page, dock, revision } = f
  await f.openInspector()
  await f.editApp(18)
  await f.draw(120, 200)
  await revision(1)
  const width = dock.getByRole('spinbutton', { name: 'Rectangle width', exact: true })
  await width.fill('200')
  await width.press('Enter')
  assert.equal((await revision(2)).objects[0].width, 200)
  assert.equal(await panel(dock).evaluate(node => node === node.getRootNode().activeElement), true)

  // Focus stays in the Inspector after Enter: Cmd+Z undoes the sketch, not the app.
  await f.undo()
  assert.equal((await revision(3)).objects[0].width, 160)
  assert.equal(await f.appRadius(), '18px')
  await f.undo()
  assert.deepEqual((await revision(4)).objects, [])
  for (const focus of [f.focusPanel, f.focusBody]) {
    await focus()
    await f.undo()
    await f.status.getByText('Nothing left to undo on the sketch.').waitFor()
    assert.equal(await f.appRadius(), '18px')
  }
  assert.equal((await f.stored()).revision, 4)

  // A new app edit makes Cmd+Z undo app edits again, from the panel and from the canvas.
  await f.editApp(24)
  await f.undo()
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#app-preview').contentDocument
    .querySelector('button')).borderTopLeftRadius === '18px')
  await f.focusBody()
  await f.undo()
  await page.waitForFunction(() => getComputedStyle(document.querySelector('#app-preview').contentDocument
    .querySelector('button')).borderTopLeftRadius === '0px')
  const sketches = await f.stored()
  assert.deepEqual([sketches.revision, sketches.objects], [4, []])
})

test('an undone delete persists across reload with its original ID and callsign', async t => {
  const record = { ...createRecord('rectangle', 300, 300), sectionKey: 'reports', callsign: 'R7' }
  const f = await undoFixture(t, [record])
  const { page, revision } = f
  const rectangle = page.locator('.sketch-rectangle')
  await rectangle.click()
  await page.keyboard.press('Delete')
  assert.deepEqual((await revision(1)).objects, [])
  await f.undo()
  assert.deepEqual((await revision(2)).objects, [record])
  await page.reload()
  await rectangle.waitFor()
  assert.equal(await rectangle.getAttribute('data-sketch-id'), record.id)
  assert.equal(await rectangle.locator('.sketch-callsign-tag').textContent(), 'R7')
  assert.deepEqual((await f.stored()).objects, [record])
  // Session history starts at the loaded document.
  await f.undo()
  await f.status.getByText('Nothing left to undo on the sketch.').waitFor()
  assert.equal((await f.stored()).revision, 2)
})

test('Cmd+Z inside a text field or the inline text editor stays with native typing Undo', async t => {
  const f = await undoFixture(t)
  const { page, dock, revision } = f
  await f.openInspector()
  await f.draw(120, 200)
  await revision(1)
  await page.evaluate(() => {
    window.__undoKeys = []
    window.addEventListener('keydown', event => {
      if (event.key.toLowerCase() === 'z') window.__undoKeys.push(event.defaultPrevented)
    })
  })
  const width = dock.getByRole('spinbutton', { name: 'Rectangle width', exact: true })
  await width.fill('300')
  await f.undo()
  assert.equal(await width.evaluate(node => node === node.getRootNode().activeElement), true)
  await width.press('Escape')

  await page.getByRole('button', { name: 'Add text' }).click()
  const left = (await f.canvas.boundingBox()).x
  await page.mouse.click(left + 500, 400)
  const editor = page.locator('.sketch-text textarea')
  await editor.waitFor()
  await page.keyboard.type('Draft')
  await f.undo()
  await editor.waitFor()
  assert.deepEqual(await page.evaluate(() => window.__undoKeys), [false, false])
  assert.equal((await f.stored()).revision, 1)
  assert.equal((await f.stored()).objects[0].width, 160)
})

test('Undo grouping and Cmd+Z after grouping both restore the original positions', async t => {
  const f = await undoFixture(t)
  const { page, dock, revision } = f
  await f.openInspector()
  await f.draw(120, 200)
  await revision(1)
  await f.draw(420, 320, 100, 60)
  const drawn = (await revision(2)).objects
  const rectangles = page.locator('.sketch-rectangle')
  async function group() {
    await rectangles.nth(0).click()
    await rectangles.nth(1).click({ modifiers: ['Shift'] })
    await page.keyboard.press('Shift+a')
  }
  await group()
  assert.ok((await revision(3)).objects.some(object => object.kind === 'stack'))
  await dock.getByRole('button', { name: 'Undo grouping', exact: true }).click()
  assert.deepEqual((await revision(4)).objects, drawn)
  // Undo grouping leaves both layers selected; group them again from the canvas.
  assert.equal(await page.locator('.sketch-rectangle[data-selected]').count(), 2)
  await rectangles.nth(0).focus()
  await page.keyboard.press('Shift+a')
  assert.ok((await revision(5)).objects.some(object => object.kind === 'stack'))
  await f.undo()
  assert.deepEqual((await revision(6)).objects, drawn)
  // Both grouping undos took their step back, so the next Undo removes the second drawing.
  await f.undo()
  assert.deepEqual((await revision(7)).objects, drawn.slice(0, 1))
})

function panel(dock) {
  return dock.getByRole('region', { name: 'Design inspector' })
}
