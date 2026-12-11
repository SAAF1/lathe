import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)
const canvas = (...args) => exec(process.execPath, ['scripts/flow/canvas.mjs', ...args])

async function openSavedCanvas(t, routes) {
  const temp = await mkdtemp(join(tmpdir(), 'inspector-edit-variant-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const saved = join(temp, 'saved')
  const capture = join(temp, 'capture')
  const app = join(temp, 'app')
  await Promise.all([mkdir(capture), mkdir(app)])
  // All three frames use the identical route, element ID, markup and starting style.
  await writeFile(join(app, 'index.html'), `<main><h1>Overview</h1>
    <button id="report-action" style="border-radius:4px">Review</button></main>`)
  await writeFile(join(capture, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:5090',
    frames: [{ id: 'frame-1', route: '/', label: 'Overview', heading: 'Overview', steps: [], checkpoint: [] }],
    connections: [], viewport: { width: 900, height: 600 },
  }))
  await canvas('init', saved, capture)
  await Promise.all(Object.entries(routes).map(([id, route]) => canvas('add', saved, id, 'frame-1', id, app, route, '--section', 'Review alternatives')))
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  const host = spawn(process.execPath, ['scripts/flow/serve.mjs', app, String(port), saved])
  t.after(() => host.kill())
  await Promise.race([once(host.stdout, 'data'), once(host, 'exit').then(([code]) => {
    throw Error('Saved canvas failed to start: ' + code)
  })])
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  page.setDefaultTimeout(6000)
  // Expose the real Inspector's closed shadow root to Playwright locators only.
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      return attach.call(this, this.id === 'localhost-inspector' ? { ...options, mode: 'open' } : options)
    }
  })
  const url = 'http://127.0.0.1:' + port + '/__inspector-flow/#context=1&frame=frame-1&page=%2F&view=canvas&variant='
  const frame = id => page.frameLocator('[data-variant="' + id + '"] iframe')
  const properties = page.frameLocator('iframe[title="Variant properties"]')
  const tree = page.frameLocator('iframe[title="Variant layers"]').getByRole('tree', { name: 'Layers' })
  const radius = target => target.locator('#report-action').evaluate(node => getComputedStyle(node).borderTopLeftRadius)
  const original = page.frameLocator('#app-preview')
  async function activate(id, { dock = true } = {}) {
    await page.goto(url + id)
    await page.getByRole('region', { name: 'Review alternatives' }).locator('[data-variant="' + id + '"]').waitFor()
    const control = frame(id).getByRole('button', { name: 'Review' })
    await control.waitFor()
    // The app can render before the canvas finishes centering a deep link.
    // Aim through the cover once the actual control is under it.
    const position = await control.evaluate(node => {
      const rect = node.getBoundingClientRect()
      return { x: (rect.left + rect.width / 2) / window.innerWidth, y: (rect.top + rect.height / 2) / window.innerHeight }
    })
    await page.waitForFunction(({ id, position }) => {
      const cover = document.querySelector('[data-variant="' + CSS.escape(id) + '"] > button')
      const bounds = cover?.getBoundingClientRect()
      return bounds && document.elementFromPoint(bounds.left + bounds.width * position.x,
        bounds.top + bounds.height * position.y) === cover
    }, { id, position })
    const target = await control.boundingBox()
    await page.keyboard.down('Meta')
    try { await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2) }
    finally { await page.keyboard.up('Meta') }
    await properties.getByRole('textbox', { name: 'Corner radius', exact: true }).waitFor()
    if (!dock) return
    if (!await page.locator('#workspace-sidebar').isVisible()) {
      await page.getByRole('button', { name: 'Dock Inspector', exact: true }).click()
    }
    const draft = tree.getByRole('treeitem', { name: id, exact: true })
    const row = draft.getByRole('treeitem', { name: 'Review', selected: true, exact: true })
    await row.waitFor()
    // Also select from Layers and verify the right panel follows.
    await draft.getByRole('treeitem', { name: 'Overview', exact: true }).press('Enter')
    await draft.getByRole('treeitem', { name: 'Review', exact: true }).press('Enter')
    await properties.getByRole('textbox', { name: 'Corner radius', exact: true }).waitFor()
  }
  async function setRadius(value, count) {
    const input = properties.getByRole('textbox', { name: 'Corner radius', exact: true })
    await input.fill(String(value))
    await input.press('Enter')
    await properties.getByRole('tab', { name: 'Edits ' + count, exact: true }).waitFor()
  }
  return { saved, page, frame, properties, tree, radius, original, activate, setRadius }
}

test('Command-click records distinct structural selections in order on the unfiltered canvas', async t => {
  const { page, frame, activate } = await openSavedCanvas(t, { summary: '/' })
  await activate('summary', { dock: false })
  const summary = frame('summary')
  const reviewButton = summary.getByRole('button', { name: 'Review' })
  await reviewButton.click({ modifiers: ['Meta'] })
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/marks') &&
      response.request().postDataJSON()?.element?.tag === 'h1'),
    summary.getByRole('heading', { name: 'Overview' }).click({ modifiers: ['Meta'] }),
  ])
  const trail = await (await page.request.get(new URL('./marks-trail', page.url()).href)).json()
  assert.deepEqual(trail.value.events.map(e => [e.action, e.variantId, e.element?.tag]),
    [['focus', 'summary', undefined], ['select_element', 'summary', 'button'], ['select_element', 'summary', 'h1']])
  const selected = trail.value.events[1].element
  assert.equal(selected.id, 'report-action')
  assert.equal(selected.label, 'button')
  assert.ok(selected.rect?.length === 4 && selected.rect.every(n => n >= 0 && n <= 1))
})

test('the variant Inspector edits, restores, undoes and reverts only the selected saved frame', async t => {
  const { page, frame, properties, tree, radius, original, activate, setRadius } =
    await openSavedCanvas(t, { summary: '/', activity: '/' })
  // With UI hidden, Command-click floats Variant properties without unhiding the sidebar and still allows editing.
  await activate('summary', { dock: false })
  assert.equal(await page.locator('#workspace-sidebar').isVisible(), false)
  assert.equal(await page.locator('#localhost-inspector-dock').getAttribute('data-inspector-floating'), '')
  await setRadius(18, 1)
  assert.equal(await radius(frame('summary')), '18px')
  assert.equal(await page.locator('#workspace-sidebar').isVisible(), false)
  await page.getByRole('button', { name: 'Dock Inspector', exact: true }).click()
  await tree.getByRole('treeitem', { name: 'Review', selected: true, exact: true }).waitFor()
  await page.keyboard.down('Meta')
  try {
    await frame('summary').getByRole('heading', { name: 'Overview' }).hover()
    const hovered = tree.locator('[data-hovered][aria-label="Overview"]')
    await hovered.waitFor()
    assert.equal(await hovered.getAttribute('aria-selected'), 'false')
  } finally { await page.keyboard.up('Meta') }
  await tree.locator('[data-hovered]').waitFor({ state: 'hidden' })
  assert.equal(await radius(frame('activity')), '4px')
  assert.equal(await radius(original), '4px')
  await page.reload()
  await activate('summary')
  await properties.getByRole('tab', { name: 'Edits 1', exact: true }).waitFor()
  assert.equal(await radius(frame('summary')), '18px')
  await activate('activity')
  await setRadius(10, 1)
  await activate('summary')
  await setRadius(24, 2)
  await properties.getByRole('tab', { name: /^Edits/ }).click()
  await properties.getByRole('button', { name: 'Undo last preview' }).click()
  await properties.getByRole('tab', { name: 'Edits 1', exact: true }).waitFor()
  assert.equal(await radius(frame('summary')), '18px')
  await properties.getByRole('button', { name: 'Revert all previews' }).click()
  await properties.getByRole('button', { name: 'Revert all', exact: true }).click()
  await properties.getByRole('tab', { name: 'Edits', exact: true }).waitFor()
  assert.equal(await radius(frame('summary')), '4px')
  await page.reload()
  await activate('activity')
  assert.equal(await radius(frame('summary')), '4px')
  assert.equal(await radius(frame('activity')), '10px')
  assert.equal(await radius(original), '4px')
})

for (const path of ['/orders', '/#/orders']) {
  test('immediate Undo isolates query states in a saved variant at ' + path, async t => {
    const errorRoute = path + '?v=1&state=error'
    const emptyRoute = path + '?v=1&state=empty'
    const { saved, frame, properties, radius, activate, setRadius } = await openSavedCanvas(t, { orders: errorRoute })
    await activate('orders', { dock: false })
    const app = frame('orders')
    const button = app.getByRole('button', { name: 'Review', exact: true })
    const edits = properties.getByRole('tab', { name: /^Edits/ })
    const undo = properties.getByRole('button', { name: 'Undo last preview' })
    async function navigate(route) {
      await button.evaluate((_, route) => history.pushState(null, '', route), route)
      await button.evaluate(() => window.phaseAInspectorReady)
      await button.click({ modifiers: ['Meta'] })
    }
    await setRadius(18, 1)
    await edits.click()
    assert.equal(await radius(app), '18px')
    await undo.click()
    await properties.getByRole('tab', { name: 'Edits', exact: true }).waitFor()
    assert.equal(await radius(app), '4px')

    await button.click({ modifiers: ['Meta'] })
    await setRadius(18, 1)
    await navigate(emptyRoute)
    assert.equal(await radius(app), '4px')
    await edits.click()
    assert.equal(await undo.isDisabled(), true)
    await button.click({ modifiers: ['Meta'] })
    await setRadius(12, 2)

    const db = new DatabaseSync(join(saved, 'variants', 'orders', 'edits.sqlite'), { readOnly: true })
    try {
      const { body } = db.prepare('SELECT body FROM journal').get()
      assert.doesNotMatch(body, /state=|v=1|error|empty/)
      const routes = [...new Set(JSON.parse(body).edits.map(edit => edit.route))]
      assert.equal(routes.length, 2)
      for (const route of routes) {
        assert.equal(route.split('?')[0], path)
        assert.match(route.slice(path.length), /^\?~[a-f0-9]{64}$/)
      }
    } finally { db.close() }

    await edits.click()
    await undo.click()
    await properties.getByRole('tab', { name: 'Edits 1', exact: true }).waitFor()
    assert.equal(await radius(app), '4px')
    assert.equal(await undo.isDisabled(), true)
    await navigate(errorRoute)
    assert.equal(await radius(app), '18px')
    await edits.click()
    await undo.click()
    await properties.getByRole('tab', { name: 'Edits', exact: true }).waitFor()
    assert.equal(await radius(app), '4px')
  })
}
