import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { createRecord } from '../../scripts/flow/sketch-objects.mjs'
import { createHarness } from './harness.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

// Each flow is one URL group whose screens follow observed arrows, so long flows wrap into continuation rows.
// Flow 0 lives at `/`, where the harness loads and selects the live app, unless `live` is false.
function board(sizes, route) {
  const frames = []
  const connections = []
  sizes.forEach((size, f) => {
    for (let s = 0; s < size; s++) {
      const id = `f${f}-s${s}`
      frames.push({ id, route: route(f), label: s ? `Flow ${f} screen ${s}` : `Flow ${f}`, heading: `Flow ${f}`,
        steps: s ? [{ role: 'button', label: 'Next ' + s }] : [], checkpoint: [], image: 'frame.png' })
      if (s) connections.push({ from: `f${f}-s${s - 1}`, to: id, action: 'Next ' + s, observed: true })
    }
  })
  return { flowFrames: frames, flowConnections: connections }
}

async function openCanvas(sizes, viewport, live = true) {
  const route = n => n || !live ? '/flow-' + n : '/'
  const h = await createHarness({ canvas: true, dock: true, ...board(sizes, route) })
  if (viewport) await h.page.setViewportSize(viewport)
  await h.page.locator('#flow-toggle').click()
  await h.open()
  const tree = h.page.getByRole('tree', { name: 'Layers', exact: true })
  await tree.waitFor()
  const area = name => tree.locator(`[data-area="${name}"]`)
  const flow = n => tree.locator(`[aria-roledescription="flow"][data-outline-key="flow:${route(n)}"]`)
  const drill = async n => {
    await flow(n).locator(':scope > .workspace-layer-line .workspace-layer-label').click()
    await flow(n).and(tree.locator('[aria-expanded="true"]')).waitFor()
  }
  const scrolls = () => tree.evaluate(node => Object.fromEntries([...node.querySelectorAll('.workspace-layer-scroller')]
    .map(view => [view.dataset.area, Math.round(view.scrollTop)])))
  const focusedKey = () => tree.evaluate(node => node.getRootNode().activeElement?.dataset.outlineKey)
  const tabStops = () => tree.locator('[tabindex="0"]').count()
  return { h, page: h.page, tree, area, flow, drill, scrolls, focusedKey, tabStops }
}

test('the overview lists clean one-line flow rows in a single scroller', async () => {
  // Nothing is selected on load, so Layers rests on the overview.
  const { h, tree, flow } = await openCanvas([3, 3, 3, 3, 3, 3], null, false)
  try {
    assert.equal(await tree.getAttribute('data-sandwich'), null)
    assert.equal(await tree.locator('.workspace-layer-scroller').count(), 0)
    assert.equal(await tree.locator('[role="treeitem"]').count(), 6)
    // A row holds only its caret, kind icon and label: no status dot and no age.
    const lines = await tree.locator('[aria-roledescription="flow"] > .workspace-layer-line').evaluateAll(rows =>
      rows.map(row => [row.children.length, row.textContent, row.parentElement.getAttribute('aria-expanded')]))
    assert.deepEqual(lines, Array.from({ length: 6 }, (_, n) => [3, 'Flow ' + n, 'false']))
    assert.equal(await flow(2).getAttribute('aria-posinset'), '3')
    assert.equal(await flow(2).getAttribute('aria-setsize'), '6')
  } finally { await h.close() }
})

test('a chosen flow opens three native scrollers that keep their places across wheel, repaint and reattach', async () => {
  const { h, page, tree, area, flow, drill, scrolls } = await openCanvas([3, 3, 3, 3, 40, 3, 3, 3, 3])
  try {
    await drill(4)
    assert.equal(await tree.getAttribute('data-sandwich'), '')
    assert.equal(await area('top').locator('[aria-roledescription="flow"]').count(), 5)
    assert.equal(await area('bottom').locator('[aria-roledescription="flow"]').count(), 4)
    assert.equal(await area('middle').locator('[aria-level="2"]').count(), 40)
    for (const name of ['top', 'middle', 'bottom']) {
      assert.equal(await area(name).getAttribute('tabindex'), '-1')
      assert.equal(await area(name).evaluate(node => getComputedStyle(node).overscrollBehaviorY), 'none')
    }
    // Earlier flows rest at their end, with the open flow in view; later flows rest at their start.
    const rest = await area('top').evaluate(node => node.scrollHeight - node.clientHeight)
    assert.ok(rest > 0)
    assert.deepEqual(await scrolls(), { top: rest, middle: 0, bottom: 0 })
    assert.ok(await flow(4).isVisible())

    // Wheeling a pinned list browses it without moving the middle or switching flows.
    const middleTop = await area('middle').evaluate(node => (node.scrollTop = 200, node.scrollTop))
    assert.equal(middleTop, 200)
    const bottomBox = await area('bottom').boundingBox()
    await page.mouse.move(bottomBox.x + 40, bottomBox.y + bottomBox.height / 2)
    for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 200)
    await page.waitForFunction(() => true)
    const wheeled = await scrolls()
    assert.ok(wheeled.bottom > 0, 'the later flows scroll')
    assert.equal(wheeled.middle, 200, 'a pinned list at its limit never scrolls the middle')
    assert.equal(await tree.locator('[aria-roledescription="flow"][aria-expanded="true"]').count(), 1)
    assert.equal(await flow(4).getAttribute('aria-expanded'), 'true')
    await area('top').evaluate(node => { node.scrollTop = 10 })
    const topBox = await area('top').boundingBox()
    await page.mouse.move(topBox.x + 40, topBox.y + topBox.height / 2)
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -200)
    assert.equal((await scrolls()).middle, 200)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const before = await scrolls()

    // An app mutation repaints the rows inside the same scrollers.
    const row = await area('middle').locator('[aria-level="2"]').nth(12).elementHandle()
    await h.app.evaluate(() => document.body.append(Object.assign(document.createElement('p'), { textContent: 'Changed' })))
    await page.waitForFunction(element => !element.isConnected, row)
    assert.deepEqual(await scrolls(), before)

    // Switching the panel away and back detaches Layers, which resets native scroll; paint restores it.
    const category = page.locator('#workspace-sidebar .li-var-category')
    await category.click()
    await page.getByRole('menuitemradio', { name: 'Colors', exact: true }).click()
    await tree.waitFor({ state: 'detached' })
    await category.click()
    await page.getByRole('menuitemradio', { name: 'Layers', exact: true }).click()
    await flow(4).and(tree.locator('[aria-expanded="true"]')).waitFor()
    assert.deepEqual(await scrolls(), before)

    // Each flow remembers its own middle position.
    await drill(6)
    assert.equal((await scrolls()).middle, 0)
    await drill(4)
    assert.equal((await scrolls()).middle, 200)
    // Its caret folds back to the overview.
    await flow(4).locator(':scope > .workspace-layer-line .workspace-layer-caret').click()
    assert.equal(await tree.getAttribute('data-sandwich'), null)
    assert.equal(await tree.locator('[aria-expanded="true"]').count(), 0)
  } finally { await h.close() }
})

test('arrow keys cross the three areas in logical order with one Tab stop, through a virtual middle', async () => {
  const { h, page, tree, area, flow, drill, focusedKey, tabStops } = await openCanvas([3, 3, 120, 3, 3])
  try {
    await drill(2)
    // Over 80 middle rows window; only the middle area is virtualized.
    assert.ok(await area('middle').locator('[role="treeitem"]').count() < 60)
    assert.equal(await tree.locator('[aria-roledescription="flow"]').count(), 5)
    await flow(2).focus()
    assert.equal(await tabStops(), 1)
    const press = async (key, expected) => {
      await page.keyboard.press(key)
      assert.equal(await focusedKey(), expected, key)
      assert.equal(await tabStops(), 1, key + ' keeps one Tab stop')
    }
    await press('ArrowDown', 'frame:f2-s0')
    await press('ArrowDown', 'frame:f2-s1')
    const middleSecond = area('middle').locator('[data-outline-key="frame:f2-s1"]')
    assert.equal(await middleSecond.getAttribute('aria-posinset'), '2')
    assert.equal(await middleSecond.getAttribute('aria-setsize'), '120')
    await press('ArrowLeft', 'flow:/flow-2')
    await press('ArrowDown', 'frame:f2-s0')
    await press('ArrowUp', 'flow:/flow-2')
    await press('Home', 'flow:/')
    await press('End', 'flow:/flow-4')
    await press('ArrowUp', 'flow:/flow-3')
    // Up from the first later flow lands on the open flow's last screen, mounted on demand.
    await press('ArrowUp', 'frame:f2-s119')
    assert.ok(await area('middle').locator('[data-outline-key="frame:f2-s119"]').isVisible())
    await press('ArrowDown', 'flow:/flow-3')
    await press('ArrowUp', 'frame:f2-s119')
    await page.keyboard.press('Tab')
    assert.equal(await tree.evaluate(node => node.contains(node.getRootNode().activeElement)), false, 'Tab leaves the tree')
  } finally { await h.close() }
})

test('a short Layers area pins one row above and below and keeps focused rows visible', async () => {
  const { h, page, tree, area, flow, drill, focusedKey } = await openCanvas([3, 3, 3, 3, 12, 3, 3, 3], { width: 1100, height: 500 })
  try {
    await drill(4)
    assert.ok(await tree.evaluate(node => node.clientHeight) < 256)
    for (const name of ['top', 'bottom']) assert.equal(await area(name).evaluate(node => getComputedStyle(node).maxHeight), '32px')
    await flow(4).focus()
    for (const [key, n, name] of [['ArrowUp', 3, 'top'], ['ArrowUp', 2, 'top'], ['End', 7, 'bottom'], ['ArrowUp', 6, 'bottom'], ['ArrowUp', 5, 'bottom']]) {
      await page.keyboard.press(key)
      const label = 'flow:/flow-' + n
      assert.equal(await focusedKey(), label)
      const visible = await area(name).evaluate((view, rowKey) => {
        const row = view.querySelector(`[data-outline-key="${rowKey}"] > .workspace-layer-line`).getBoundingClientRect()
        const box = view.getBoundingClientRect()
        return row.top >= box.top - 1 && row.bottom <= box.bottom + 1
      }, label)
      assert.ok(visible, label + ' stays visible in its pinned list')
    }
  } finally { await h.close() }
})

test('50 flows of 40 screens list 50 merged flows and repaint within a frame', { timeout: 120000 }, async t => {
  const { h, tree, area, flow, drill } = await openCanvas(Array(50).fill(40))
  try {
    const labels = await tree.locator('[aria-roledescription="flow"]').evaluateAll(rows => rows.map(row => row.getAttribute('aria-label')))
    assert.equal(labels.length, 50)
    assert.ok(labels.every(label => !label.includes('part')), 'continuation rows rejoin their flow')
    await drill(20)
    // All five canvas rows of the flow appear under one sidebar entry.
    assert.equal(await area('middle').locator('[aria-level="2"]').count(), 40)
    const caret = flow(20).locator(':scope > .workspace-layer-line .workspace-layer-caret')
    const times = []
    for (let i = 0; i < 6; i++) {
      times.push(await caret.evaluate(node => {
        const start = performance.now()
        node.click()
        return performance.now() - start
      }))
    }
    times.sort((a, b) => a - b)
    assert.ok(times[3] < 16, 'fold and drill-in paint in ' + times.map(time => time.toFixed(1)).join(', ') + ' ms')
    assert.equal(await flow(20).getAttribute('aria-expanded'), 'true')
    const scroll = await area('middle').evaluate(view => {
      const start = performance.now()
      view.scrollTop = 500
      view.querySelector('[role="treeitem"]').getBoundingClientRect()
      return performance.now() - start
    })
    assert.ok(scroll < 16, 'middle scroll lays out in ' + scroll.toFixed(1) + ' ms')
    t.diagnostic('median paint ' + times[3].toFixed(1) + ' ms, scroll ' + scroll.toFixed(1) + ' ms')
  } finally { await h.close() }
})

test('Collapse all returns to the overview, Expand reopens the last flow, and Command-hover opens a folded flow', async () => {
  const { h, page, tree, area, flow, drill } = await openCanvas([3, 3, 3, 3])
  try {
    // The selected live screen opens its flow; fold it back to the overview.
    await flow(0).and(tree.locator('[aria-expanded="true"]')).waitFor()
    await flow(0).locator(':scope > .workspace-layer-line .workspace-layer-caret').click()
    assert.equal(await flow(0).getAttribute('aria-expanded'), 'false')
    // Command-hovering the live app opens that folded flow only while Command is held.
    await h.app.locator('#target').hover()
    await page.keyboard.down('Meta')
    try {
      await tree.locator('[data-hovered]').waitFor({ timeout: 2000 })
      assert.equal(await flow(0).getAttribute('aria-expanded'), 'true')
      assert.equal(await area('middle').locator('[data-hovered]').count(), 1)
    } finally { await page.keyboard.up('Meta') }
    await tree.locator('[data-hovered]').waitFor({ state: 'detached' })
    assert.equal(await flow(0).getAttribute('aria-expanded'), 'false')
    assert.equal(await tree.getAttribute('data-sandwich'), null)

    await drill(2)
    await page.getByRole('button', { name: 'Collapse layers', exact: true }).click()
    assert.equal(await tree.getAttribute('data-sandwich'), null)
    assert.equal(await tree.locator('[aria-expanded="true"]').count(), 0)
    await page.getByRole('button', { name: 'Expand layers', exact: true }).click()
    await flow(2).and(tree.locator('[aria-expanded="true"]')).waitFor()
    assert.equal(await tree.locator('[aria-roledescription="flow"][aria-expanded="true"]').count(), 1)
  } finally { await h.close() }
})

test('one wrapped flow keeps all 40 screens in Layers, and scroll/selection survive rapid app changes past 80 rows', async () => {
  // P0 #1: a single 40-screen flow wrapped into 5 canvas rows lists all 40 screens in Layers.
  const oneFlow = await openCanvas([40])
  try {
    assert.equal(await oneFlow.tree.locator('[aria-level="1"]').count(), 40, 'all 40 wrapped screens stay listed in one-flow Layers')
  } finally { await oneFlow.h.close() }

  // P1 #2 & #3: rapid 16ms app mutations never freeze middle wheeling or reset a revealed selection past 80 rows.
  const { h, page, tree, area, flow, scrolls } = await openCanvas([3, 3, 3])
  try {
    await flow(0).and(tree.locator('[aria-expanded="true"]')).waitFor()
    await h.app.locator('body').evaluate(body => {
      for (let i = 0; i < 120; i++) {
        const el = document.createElement('p')
        el.id = 'row-' + i
        el.textContent = 'Row ' + i
        body.append(el)
      }
    })
    await page.locator('#zoom-preset').selectOption('1')
    await page.waitForTimeout(100)
    // Select row-100 on the live app -> Layers reveals it deep in the virtualized middle scroller.
    await h.app.locator('#row-100').scrollIntoViewIfNeeded()
    await page.keyboard.down('Meta')
    try { await h.app.locator('#row-100').click({ position: { x: 5, y: 5 } }) }
    finally { await page.keyboard.up('Meta') }
    await page.waitForTimeout(150)
    const revealedTop = (await scrolls()).middle
    assert.ok(revealedTop > 400, `selecting #row-100 revealed it deep in middle scroller (got ${revealedTop}px)`)
    // Trigger an app DOM mutation -> revealed scroll position must stay put, never reset to 0.
    await h.app.locator('body').evaluate(body => {
      const extra = document.createElement('span')
      extra.id = 'tick-node'
      extra.textContent = 'tick'
      body.append(extra)
    })
    await page.waitForTimeout(120)
    assert.ok((await scrolls()).middle >= revealedTop - 40, `revealed selection survived mutation (${(await scrolls()).middle} vs ${revealedTop})`)

    // Wheel during continuous 16ms app mutations -> middle scrolls cleanly without freezing.
    await area('middle').evaluate(view => { view.scrollTop = 0 })
    await page.waitForTimeout(60)
    await h.app.locator('body').evaluate(() => {
      let n = 0
      const node = document.getElementById('tick-node')
      window.__stopTicks = setInterval(() => { node.textContent = 'tick ' + (++n) }, 16)
    })
    const box = await area('middle').boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, 80)
      await page.waitForTimeout(30)
    }
    await h.app.locator('body').evaluate(() => clearInterval(window.__stopTicks))
    const wheeled = (await scrolls()).middle
    assert.ok(wheeled >= 200, `middle wheeled cleanly during 16ms app mutations (got ${wheeled}px)`)
  } finally { await h.close() }
})

test('double-clicking a sketch row renames it while a flow is open, and folding back keeps overview scroll', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-sandwich-sketch-'))
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  const origin = 'http://127.0.0.1:' + port
  await mkdir(join(root, 'variants'))
  const { flowFrames, flowConnections } = board(Array(35).fill(2), n => '/flow-' + n)
  await Promise.all([
    writeFile(join(root, 'index.html'), '<!doctype html><main><h1>App</h1></main>'),
    writeFile(join(root, 'canvas-project.json'), '{"version":1}'),
    writeFile(join(root, 'map.json'), JSON.stringify({ origin, viewport: { width: 900, height: 600 }, frames: flowFrames, connections: flowConnections })),
    writeFile(join(root, 'sketches.json'), JSON.stringify({
      version: 1, revision: 1, objects: [
        { ...createRecord('frame', 100, 100), name: 'Hero Note' },
      ],
    })),
  ])
  const server = spawn(process.execPath, ['scripts/flow/serve.mjs', root, String(port), root], { stdio: ['ignore', 'pipe', 'pipe'] })
  await once(server.stdout, 'data')
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER || undefined })
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
    page.setDefaultTimeout(4000)
    await page.goto(origin + '/__inspector-flow/')
    await page.locator('body[data-workspace-ready]').waitFor()
    await page.locator('#flow-toggle').click()
    await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
    const tree = page.getByRole('tree', { name: 'Layers', exact: true })
    await tree.waitFor()
    const area = name => tree.locator(`[data-area="${name}"]`)
    const flow25 = tree.locator('[aria-roledescription="flow"][data-outline-key="flow:/flow-25"]')

    // Scroll overview down to Flow 25, drill in, double-click the sketch row in bottom area -> inline rename opens!
    await tree.evaluate(node => { node.parentElement.scrollTop = 500 })
    await page.waitForTimeout(40)
    await flow25.locator(':scope > .workspace-layer-line .workspace-layer-label').click()
    await flow25.and(tree.locator('[aria-expanded="true"]')).waitFor()
    const sketchRow = area('bottom').locator('[data-outline-key^="sketch:"] > .workspace-layer-line .workspace-layer-label').first()
    await sketchRow.scrollIntoViewIfNeeded()
    await sketchRow.dblclick()
    const rename = area('bottom').locator('input.workspace-layer-name-editor')
    await rename.waitFor({ timeout: 3000 })
    await rename.press('Escape')

    // Folding Flow 25 back to overview preserves the overview scroll position.
    await flow25.locator(':scope > .workspace-layer-line .workspace-layer-caret').click()
    await page.waitForFunction(() => !document.querySelector('#workspace-sidebar')?.shadowRoot?.querySelector('[data-sandwich]'))
    const restoredOverview = await tree.evaluate(node => Math.round(node.parentElement.scrollTop))
    assert.ok(restoredOverview >= 350, `overview scroll preserved after folding (${restoredOverview}px)`)
  } finally {
    await browser.close()
    server.kill()
    await once(server, 'close').catch(() => {})
    await rm(root, { recursive: true, force: true })
  }
})
