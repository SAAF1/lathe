import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { relativeTime } from '../../scripts/flow/screen-explorations.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const project = fileURLToPath(new URL('../../', import.meta.url))
const exec = promisify(execFile)
const canvasCli = (...args) => exec(process.execPath, [join(project, 'scripts/flow/canvas.mjs'), ...args], { cwd: project })
const shots = process.env.SLICE3_SHOTS
const title = id => id[0].toUpperCase() + id.slice(1)
const screen = (id, extra = {}) => ({ id, route: '/', label: title(id), heading: title(id),
  steps: [{ role: 'button', label: id, inMain: true }], checkpoint: [], ...extra })
const frames = [screen('home', { steps: [] }), screen('inbox'), screen('reports'),
  { id: 'about', route: '/about', label: 'About', heading: 'About', steps: [], checkpoint: [] }]
  .map((frame, index) => ({ ...frame, checkpointVersion: 2, image: 'frame-' + (index + 1) + '.png' }))
const viewport = { width: 900, height: 600 }
const hour = 3_600_000

test('relative ages stay short and omit missing times', () => {
  const now = Date.UTC(2026, 0, 10)
  assert.deepEqual([now - 20_000, now - 15 * 60_000, now - 2 * hour, now - 3 * 24 * hour, now - 70 * 24 * hour, undefined, 0]
    .map(time => relativeTime(time, now)), ['just now', '15m', '2h', '3d', '2mo', '', ''])
})

async function startServer(canvas) {
  const port = 5400 + Math.floor(Math.random() * 300)
  const child = spawn(process.execPath, [join(project, 'scripts/flow/serve.mjs'), canvas, String(port), canvas], { stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => {
    let stderr = ''
    child.stdout.on('data', chunk => { if (String(chunk).includes('listening on ' + port)) resolve() })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('exit', code => reject(Error('serve.mjs exited ' + code + ': ' + stderr)))
  })
  return { origin: 'http://127.0.0.1:' + port, close: () => new Promise(done => {
    if (child.exitCode !== null) done()
    else { child.once('exit', done); child.kill('SIGTERM') }
  }) }
}

// Reports has 3 explorations with known ages, Inbox has 16, Home anchors only a cross-screen audit, About has none.
async function prepareCanvas(root, browser) {
  const canvas = join(root, 'canvas'), preview = join(root, 'preview')
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await mkdir(preview)
  await writeFile(join(preview, 'index.html'), '<!doctype html><title>Idea</title><main><h1>Idea</h1></main>\n')
  await writeFile(join(canvas, 'index.html'), '<!doctype html><title>App</title><main><h1>Home</h1></main>\n')
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', viewport, frames, connections: [] }))
  const painter = await browser.newPage({ viewport })
  for (const [index, frame] of frames.entries()) {
    await painter.setContent(`<body style="margin:0;background:hsl(${index * 70} 55% 86%);font:40px sans-serif"><h1>${frame.label}</h1></body>`)
    await writeFile(join(canvas, frame.image), await painter.screenshot())
  }
  await painter.close()
  const ages = { 'idea-1': 0, 'idea-2': 2 * hour, 'idea-3': 3 * 24 * hour }
  for (const [id, age] of Object.entries(ages)) {
    await canvasCli('add', canvas, id, 'reports', 'Idea ' + id.slice(-1), preview, '/', '--section', 'Reports ideas')
    const file = join(canvas, 'variants', id, 'frame.json')
    const record = JSON.parse(await readFile(file, 'utf8'))
    await writeFile(file, JSON.stringify({ ...record, created: Date.now() - age }))
  }
  await Promise.all(Array.from({ length: 16 }, (_, index) =>
    canvasCli('add', canvas, 'many-' + (index + 1), 'inbox', 'Inbox take ' + (index + 1), preview, '/', '--section', 'Inbox ideas')))
  const file = join(root, 'audit.json')
  await writeFile(file, JSON.stringify({ section: 'Audit', steps: ['home', 'inbox', 'reports'].map(frameId => ({ key: frameId, frameId })) }))
  await canvasCli('gather', canvas, 'audit', 'home', file)
  return canvas
}

const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
const near = (a, b, message) => assert.ok(Math.abs(a - b) < 2, `${message}: ${a} vs ${b}`)
const nearBox = (after, before, message) => {
  assert.ok(after, message + ': still visible')
  near(after.x, before.x, message + ' (x)')
  near(after.y, before.y, message + ' (y)')
}
const zoomTo = (page, value) => page.locator('#zoom-preset').evaluate((select, next) => {
  select.value = next
  select.dispatchEvent(new Event('change', { bubbles: true }))
}, value)

test('exploration pills, the minimal popover, and filters that keep their source screen and the camera still', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-filter-camera-')))
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER || undefined })
  let server
  try {
    const canvas = await prepareCanvas(root, browser)
    server = await startServer(canvas)
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => {
      if (message.type() === 'error' && !/Failed to load resource/.test(message.text())) errors.push(message.text())
    })
    await page.goto(server.origin + '/__inspector-flow/#context=1&frame=home&page=%2F&view=canvas')
    await page.locator('body[data-workspace-ready][data-expanded]').waitFor()
    await page.locator('#map > .variant-section[aria-label="Audit"]').waitFor({ state: 'attached' })
    await zoomTo(page, '0.25')
    await settle(page)
    const viewportBox = await page.locator('#viewport').boundingBox()
    const photo = frameId => page.locator(`.flow-frame[data-frame="${frameId}"] img`).boundingBox()
    // Pans (wheel) until the element's top-left sits near the target point; returns its box.
    const moveTo = async (selector, x, y) => {
      for (let attempt = 0; attempt < 6; attempt++) {
        const box = await page.locator(selector).first().boundingBox()
        if (box && Math.abs(box.x - x) < 20 && Math.abs(box.y - y) < 20) return box
        await page.mouse.move(viewportBox.x + 24, viewportBox.y + viewportBox.height / 2)
        // One wheel step pans the canvas by twice its delta here.
        await page.mouse.wheel(-(x - (box?.x ?? x)) / 2, -(y - (box?.y ?? y)) / 2)
        await page.waitForTimeout(150)
        await settle(page)
      }
      return page.locator(selector).first().boundingBox()
    }
    const placeReports = () => moveTo('.flow-frame[data-frame="reports"] img', viewportBox.x + 380, viewportBox.y + 150)

    // 1. Quiet pills only on screens with lane explorations, and never a button inside a button.
    const pill = frameId => page.locator(`.se-anchor[data-explorations-frame="${frameId}"] .se-pill`)
    assert.equal(await pill('reports').textContent(), '3 versions')
    assert.equal(await pill('inbox').textContent(), '16 versions')
    assert.equal(await page.locator('.se-pill').count(), 2, 'Home (audit only) and About show no pill')
    assert.equal(await page.evaluate(() => document.querySelectorAll('button button').length), 0)
    assert.equal(await page.locator('.flow-frame .se-pill').count(), 0)

    // 2. Hover opens the minimal popover: muted label, one icon-only filter button, name + age rows only.
    await placeReports()
    const pillBox = await pill('reports').boundingBox()
    const reportsBox = await photo('reports')
    assert.ok(pillBox.y + pillBox.height <= reportsBox.y && pillBox.x + pillBox.width <= reportsBox.x + reportsBox.width + 1,
      'the pill sits above the top-right corner of the screen')
    await pill('reports').hover()
    const popover = page.getByRole('dialog', { name: 'Variants of Reports' })
    await popover.waitFor()
    assert.equal(await popover.locator('.ep-label').textContent(), 'Variants')
    const filterButton = popover.getByRole('button', { name: 'Filter in place' })
    assert.equal(await filterButton.getAttribute('title'), 'Filter in place')
    assert.equal((await filterButton.textContent()).trim(), '')
    const rows = await popover.locator('.ep-row').evaluateAll(nodes => nodes.map(node => [...node.children].map(child => child.textContent)))
    assert.deepEqual(rows, [['Idea 1', 'just now'], ['Idea 2', '2h'], ['Idea 3', '3d']])
    const restraint = await popover.evaluate(node => {
      const all = [node, ...node.querySelectorAll('*')]
      const style = element => getComputedStyle(element)
      return {
        tags: [...new Set(all.map(element => element.tagName.toLowerCase()))].sort(),
        rowLines: [...node.querySelectorAll('.ep-row, .ep-list, .ep-head')].some(element =>
          ['Top', 'Bottom'].some(side => style(element)['border' + side + 'Width'] !== '0px') || style(element).boxShadow !== 'none'),
        dots: all.some(element => element.tagName !== 'svg' && element.offsetWidth > 0 && element.offsetWidth <= 12 &&
          element.offsetHeight <= 12 && style(element).backgroundColor !== 'rgba(0, 0, 0, 0)'),
      }
    })
    assert.deepEqual(restraint.tags, ['button', 'div', 'path', 'span', 'svg'])
    assert.equal(restraint.rowLines, false, 'no dividing lines between rows')
    assert.equal(restraint.dots, false, 'no colored dots')
    assert.doesNotMatch(await popover.textContent(), /by |author|Filter in place|click/i)
    if (shots) {
      const open = await popover.boundingBox()
      const left = Math.max(0, Math.min(pillBox.x, open.x) - 140), top = Math.max(0, pillBox.y - 60)
      await page.screenshot({ path: join(shots, 'badge-and-popover.png'),
        clip: { x: left, y: top, width: Math.max(pillBox.x + pillBox.width, open.x + open.width) - left + 60, height: open.y + open.height - top + 120 } })
    }
    // The popover closes after the pointer leaves both the pill and the popover.
    await page.mouse.move(viewportBox.x + 30, viewportBox.y + viewportBox.height - 40)
    await popover.waitFor({ state: 'hidden' })

    // 3. Clicking the pill filters in place: the screen stays put and stays visible; so does Clear filter.
    let before = await photo('reports')
    await pill('reports').click()
    await page.locator('body[data-variant-focus]').waitFor()
    await settle(page)
    nearBox(await photo('reports'), before, 'the source screen keeps its place on enter')
    assert.equal(await page.locator('.flow-frame[data-frame="reports"]').getAttribute('data-focus-root'), '')
    assert.equal(await page.locator('.flow-frame[data-frame="inbox"]').isVisible(), false)
    assert.equal(await page.locator('[data-variant="many-1"]').isVisible(), false)
    for (const id of ['idea-1', 'idea-2', 'idea-3']) assert.equal(await page.locator(`[data-variant="${id}"]`).isVisible(), true)
    assert.equal(await page.locator('.se-pill').first().isVisible(), false, 'pills hide while filtered')
    const lane = await page.locator('[data-variant="idea-1"]').boundingBox()
    assert.ok(lane.y > before.y + before.height, 'the explorations sit right under the screen')
    if (shots) await page.screenshot({ path: join(shots, 'filtered-with-source.png') })
    await page.keyboard.press('Escape')
    await page.locator('body:not([data-variant-focus])').waitFor()
    await settle(page)
    nearBox(await photo('reports'), before, 'the source screen keeps its place on Escape')
    assert.equal(await page.locator('.flow-frame[data-frame="inbox"]').isVisible(), true)

    // The popover icon filters in place too, and the Clear filter button keeps the screen still.
    await pill('reports').hover()
    await filterButton.click()
    await page.locator('body[data-variant-focus]').waitFor()
    await settle(page)
    nearBox(await photo('reports'), before, 'the popover icon filters in place')
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await page.locator('body:not([data-variant-focus])').waitFor()
    await settle(page)
    nearBox(await photo('reports'), before, 'Clear filter keeps the screen in place')

    // 4. A selected variant keeps its place when the filter clears, even after panning while filtered.
    await pill('reports').click()
    await page.locator('body[data-variant-focus]').waitFor()
    await page.mouse.move(viewportBox.x + 24, viewportBox.y + viewportBox.height / 2)
    await page.mouse.wheel(-60, 40)
    await page.waitForTimeout(150)
    await page.getByRole('button', { name: 'Select Idea 2 frame' }).evaluate(button => button.click())
    await settle(page)
    before = await page.locator('[data-variant="idea-2"]').boundingBox()
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await page.locator('body:not([data-variant-focus])').waitFor()
    await settle(page)
    nearBox(await page.locator('[data-variant="idea-2"]').boundingBox(), before, 'the selected variant keeps its place')

    // 5. A cross-screen audit keeps all three source screens visible, never opens a live screen,
    //    and clearing keeps its cards still.
    await page.locator('#map').getByRole('button', { name: 'Focus Audit on canvas' }).evaluate(button => button.click())
    await page.locator('body[data-variant-focus]').waitFor()
    await settle(page)
    for (const id of ['home', 'inbox', 'reports']) {
      assert.equal(await page.locator(`.flow-frame[data-frame="${id}"]`).getAttribute('data-focus-root'), '', id + ' stays visible')
    }
    assert.equal(await page.locator('.flow-frame[data-frame="about"]').isVisible(), false)
    const steps = page.locator('.variant-section[aria-label="Audit"] [data-variant]')
    const auditBefore = await steps.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()))
    assert.equal(auditBefore.length, 3)
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await page.locator('body:not([data-variant-focus])').waitFor()
    await settle(page)
    const auditAfter = await steps.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()))
    auditAfter.forEach((box, index) => nearBox(box, auditBefore[index], 'audit card ' + index + ' keeps its place'))
    assert.equal(await page.evaluate(() => document.body.hasAttribute('data-live-step')), false)
    assert.equal(await page.locator('.variant-section[aria-label="Audit"] iframe').count(), 0, 'no gathered card went live')
    assert.equal(await page.locator('iframe#app-preview').count(), 1, 'one live app at most')

    // 6. C comments still land on the visible source screen while filtered, never on a hidden one.
    await placeReports()
    await pill('reports').click()
    await page.locator('body[data-variant-focus]').waitFor()
    await settle(page)
    const source = await photo('reports')
    const hiddenInbox = await page.locator('.flow-frame[data-frame="inbox"]').evaluate(node => {
      node.style.setProperty('display', 'grid', 'important')
      const box = node.querySelector('img').getBoundingClientRect().toJSON()
      node.style.removeProperty('display')
      return box
    })
    await page.keyboard.press('c')
    const box = page.locator('.vr-comment-box')
    if (hiddenInbox.x > viewportBox.x && hiddenInbox.x + 20 < viewportBox.x + viewportBox.width - 360) {
      await page.mouse.click(hiddenInbox.x + 20, hiddenInbox.y + 20)
      await page.waitForTimeout(150)
      assert.equal(await box.count(), 0, 'a hidden screen takes no comment')
    }
    const commentTool = page.locator('#sketch-toolbar').getByRole('button', { name: 'Comment', exact: true })
    if (await commentTool.getAttribute('aria-pressed') !== 'true') await page.keyboard.press('c')
    await page.mouse.click(source.x + source.width * 0.4, source.y + source.height * 0.4)
    await box.waitFor()
    await box.getByRole('textbox', { name: 'Add a comment' }).fill('Filtered source comment')
    await page.keyboard.press('Enter')
    await box.waitFor({ state: 'detached' })
    const pin = page.locator('[data-screen-frame="reports"] .vr-pin-mark:not([data-draft])')
    await pin.waitFor()
    assert.equal(await pin.isVisible(), true, 'the mark shows on the filtered source screen')
    let saved = ''
    for (let wait = 0; wait < 40 && !saved.includes('Filtered source comment'); wait++) {
      saved = await readFile(join(canvas, 'screens', 'reports', 'marks.json'), 'utf8').catch(() => '')
      if (!saved.includes('Filtered source comment')) await page.waitForTimeout(100)
    }
    assert.match(saved, /Filtered source comment/, 'the comment is saved on the official screen')
    await page.keyboard.press('Escape')
    if (await page.locator('body[data-variant-focus]').count()) await page.keyboard.press('Escape')
    await page.locator('body:not([data-variant-focus])').waitFor()

    // 7. Keyboard: Tab to the pill opens the popover, Enter moves in, arrows walk rows, Escape returns to the pill.
    await page.locator('.flow-frame[data-frame="about"]').focus()
    let reached = false
    for (let press = 0; press < 80 && !reached; press++) {
      await page.keyboard.press('Tab')
      reached = await page.evaluate(() => document.activeElement?.closest('.se-anchor')?.dataset.explorationsFrame === 'reports')
    }
    assert.ok(reached, 'Tab reaches the Reports pill')
    await popover.waitFor()
    await page.keyboard.press('Enter')
    assert.equal(await filterButton.evaluate(node => node === document.activeElement), true)
    await page.keyboard.press('ArrowDown')
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Idea 1just now')
    await page.keyboard.press('ArrowDown')
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Idea 22h')
    await page.keyboard.press('ArrowUp')
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden' })
    assert.equal(await pill('reports').evaluate(node => node === document.activeElement), true)
    assert.equal(await page.locator('body[data-variant-focus]').count(), 0, 'Escape in the popover does not filter')

    // 8. Sixteen versions scroll inside a capped list that stays on screen.
    await moveTo('.flow-frame[data-frame="inbox"] img', viewportBox.x + 380, viewportBox.y + viewportBox.height - 260)
    await pill('inbox').hover()
    const many = page.getByRole('dialog', { name: 'Variants of Inbox' })
    await many.waitFor()
    const list = await many.locator('.ep-list').evaluate(node => ({ client: node.clientHeight, scroll: node.scrollHeight, rows: node.children.length }))
    assert.equal(list.rows, 16)
    assert.ok(list.client <= 240 && list.scroll > list.client, 'the list scrolls inside its cap')
    const room = await many.boundingBox()
    assert.ok(room.x >= 0 && room.y >= 0 && room.x + room.width <= 1440 && room.y + room.height <= 900, 'the popover stays on screen')
    await many.locator('.ep-list').evaluate(node => { node.scrollTop = node.scrollHeight })
    const last = await many.locator('.ep-row').last().boundingBox()
    assert.ok(last.y >= room.y && last.y + last.height <= room.y + room.height + 1, 'the last row scrolls into view')

    // A row filters to its section and selects that exploration.
    await many.locator('.ep-row', { hasText: 'Inbox take 16' }).click()
    await page.locator('body[data-variant-focus]').waitFor()
    await page.locator('[data-variant="many-16"][data-paint-selected]').waitFor()
    const chosen = await page.locator('[data-variant="many-16"]').boundingBox()
    assert.ok(chosen.x >= viewportBox.x && chosen.y >= viewportBox.y && chosen.y + chosen.height <= viewportBox.y + viewportBox.height,
      'the chosen exploration is on screen')
    assert.match(await page.locator('.variant-focus-bar').textContent(), /Inbox ideas/)
    assert.equal(await page.locator('.flow-frame[data-frame="inbox"]').isVisible(), true)
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await page.locator('body:not([data-variant-focus])').waitFor()

    // 9. From the sidebar queue, a far-off section fits its explorations and the screen above them.
    await page.mouse.move(viewportBox.x + 24, viewportBox.y + viewportBox.height / 2)
    await page.mouse.wheel(1500, 1500)
    await page.waitForTimeout(150)
    if (!(await page.locator('body[data-sidebar-open]').count())) await page.locator('#inspector-toggle').click()
    await page.getByRole('navigation', { name: 'Variant sections' }).getByRole('button', { name: 'Reports ideas', exact: true }).click()
    await page.locator('body[data-variant-focus]').waitFor()
    await settle(page)
    // The same room the fit uses: the canvas minus the right-hand panel.
    const exposed = await page.evaluate(() => {
      const view = document.querySelector('#viewport')
      const panel = document.querySelector('#variant-properties')?.offsetWidth || document.querySelector('#localhost-inspector-dock').offsetWidth
      return { left: view.getBoundingClientRect().left, right: view.getBoundingClientRect().left + view.clientWidth - panel }
    })
    for (const selector of ['.flow-frame[data-frame="reports"] img', '[data-variant="idea-1"]', '[data-variant="idea-3"]']) {
      const fitted = await page.locator(selector).boundingBox()
      assert.ok(fitted && fitted.x >= exposed.left - 1 && fitted.x + fitted.width <= exposed.right + 1 &&
        fitted.y >= viewportBox.y && fitted.y + fitted.height <= viewportBox.y + viewportBox.height, selector + ' fits in view')
    }
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('popover tracks pan/zoom, pill fits offscreen lanes, Fit keeps source, and Grid->Layers/cross-flow audits stay synced', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-slice3-p1-')))
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER || undefined })
  let server
  try {
    const canvas = await prepareCanvas(root, browser)
    server = await startServer(canvas)
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(server.origin + '/__inspector-flow/#context=1&frame=home&page=%2F&view=canvas')
    await page.locator('body[data-workspace-ready][data-expanded]').waitFor()
    await zoomTo(page, '0.25')
    await settle(page)
    const viewportBox = await page.locator('#viewport').boundingBox()
    const pill = id => page.locator(`.se-anchor[data-explorations-frame="${id}"] .se-pill`)
    const popover = page.locator('.exploration-popover')

    // P1-1: Open popover with keyboard focus, then wheel-pan the canvas -> popover stays pinned (~6px gap).
    await pill('reports').focus()
    await popover.waitFor()
    await page.mouse.move(viewportBox.x + 24, viewportBox.y + viewportBox.height / 2)
    await page.mouse.wheel(0, 80)
    await page.waitForTimeout(120)
    await settle(page)
    const pBox = await pill('reports').boundingBox()
    const popBox = await popover.boundingBox()
    const gap = Math.min(Math.abs(popBox.y - (pBox.y + pBox.height)), Math.abs(pBox.y - (popBox.y + popBox.height)))
    assert.ok(gap <= 12, `popover stays attached to pill after wheel pan (gap ${gap.toFixed(1)}px)`)
    await page.keyboard.press('Escape')

    // P1-2: At 50% zoom where Reports is in view but its lane sits off-screen right, clicking the pill fits so at least one exploration is on screen.
    await zoomTo(page, '0.5')
    await settle(page)
    const repBefore = await page.locator('.flow-frame[data-frame="reports"] img').boundingBox()
    if (repBefore) {
      await page.mouse.move(viewportBox.x + 24, viewportBox.y + viewportBox.height / 2)
      await page.mouse.wheel(-(380 - repBefore.x) / 2, -(260 - repBefore.y) / 2)
      await page.waitForTimeout(150)
      await settle(page)
    }
    await pill('reports').click()
    await page.locator('body[data-variant-focus]').waitFor()
    await settle(page)
    const idea1 = await page.locator('[data-variant="idea-1"]').boundingBox()
    assert.ok(idea1 && idea1.x + idea1.width > 0 && idea1.x < 1440 && idea1.y + idea1.height > 0 && idea1.y < 900,
      `at least one exploration is visible after clicking pill (${JSON.stringify(idea1)})`)

    // P1-6: Zoom Fit while filtered keeps BOTH the source screen and its explorations on screen.
    await zoomTo(page, 'fit')
    await settle(page)
    const repFit = await page.locator('.flow-frame[data-frame="reports"] img').boundingBox()
    const ideaFit = await page.locator('[data-variant="idea-1"]').boundingBox()
    assert.ok(repFit.x >= 0 && repFit.x + repFit.width <= 1440, `Fit keeps source screen on screen (${JSON.stringify(repFit)})`)
    assert.ok(ideaFit.x >= 0 && ideaFit.x + ideaFit.width <= 1440, `Fit keeps exploration on screen (${JSON.stringify(ideaFit)})`)

    // P1-4: Switch to Grid view while filtered, then click the source screen in Layers -> lens pill switches back to Canvas!
    if (!(await page.locator('body[data-sidebar-open]').count())) await page.locator('#inspector-toggle').click()
    await page.getByRole('button', { name: 'Grid view', exact: true }).click()
    await page.locator('body[data-variant-review]').waitFor()
    const tree = page.getByRole('tree', { name: 'Layers', exact: true })
    await tree.locator('[data-outline-key="frame:reports"] > .workspace-layer-line .workspace-layer-label').click()
    await page.locator('body:not([data-variant-review])').waitFor()
    assert.equal(await page.getByRole('button', { name: 'Canvas view', exact: true }).getAttribute('aria-pressed'), 'true', 'lens pill switches back to Canvas')
    assert.equal(await page.getByRole('button', { name: 'Grid view', exact: true }).getAttribute('aria-pressed'), 'false')
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await page.locator('body:not([data-variant-focus])').waitFor()

    // P1-5: Cross-flow audit keeps the Audit section in Layers even after clicking a source screen from another flow.
    await page.getByRole('navigation', { name: 'Variant sections' }).getByRole('button', { name: 'Audit', exact: true }).click()
    await page.locator('body[data-variant-focus]').waitFor()
    await settle(page)
    const auditInLayers = tree.locator('[role="treeitem"]', { hasText: 'Audit' })
    await auditInLayers.first().waitFor()
    await tree.locator('[data-outline-key="frame:home"] > .workspace-layer-line .workspace-layer-label').click()
    await settle(page)
    assert.ok(await auditInLayers.count() >= 1, 'Audit section remains in Layers after clicking source screen')

    // P1-7: Clicking a far-off row in the 16-version popover pans so the chosen exploration is fully in view.
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await page.locator('body:not([data-variant-focus])').waitFor()
    await zoomTo(page, '0.25')
    await settle(page)
    await pill('inbox').hover()
    const many = page.getByRole('dialog', { name: 'Variants of Inbox' })
    await many.waitFor()
    await many.locator('.ep-row', { hasText: 'Inbox take 16' }).click()
    await page.locator('[data-variant="many-16"][data-paint-selected]').waitFor()
    await settle(page)
    const full = await page.locator('[data-variant="many-16"]').boundingBox()
    assert.ok(full && full.x >= 0 && full.x + full.width <= 1440 && full.y >= 0 && full.y + full.height <= 900,
      `chosen exploration fits fully inside viewport (${JSON.stringify(full)})`)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
})
