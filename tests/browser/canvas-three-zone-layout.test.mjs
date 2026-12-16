import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { groupFlowFrames } from '../../scripts/flow/render-frames.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const project = fileURLToPath(new URL('../../', import.meta.url))
const exec = promisify(execFile)
const canvasCli = (...args) => exec(process.execPath, [join(project, 'scripts/flow/canvas.mjs'), ...args], { cwd: project })
const step = label => ({ role: 'button', label, inMain: true })
const title = id => id[0].toUpperCase() + id.slice(1)
const screen = (id, extra = {}) => ({ id, route: '/', label: title(id), heading: title(id), steps: [step(id)], checkpoint: [], ...extra })
const edge = (from, to) => ({ from, to, action: to, observed: true })
const keysOf = rows => rows.map(row => row.key)

test('rows split on observed hubs only, ignore state copies, wrap at 8 and keep stable keys', () => {
  const frames = Array.from({ length: 12 }, (_, index) => screen('s' + index))
  // No observed links: the long URL row stays as it was.
  assert.deepEqual(groupFlowFrames(frames, [edge('s0', 's1')].map(link => ({ ...link, observed: false }))).map(row => row.frames.length), [12])
  // Direct children only: a chain has many descendants but no hub, so the row only wraps.
  const chain = frames.slice(1).map((frame, index) => edge('s' + index, frame.id))
  const wrapped = groupFlowFrames(frames, chain)
  assert.deepEqual(wrapped.map(row => row.frames.length), [8, 4])
  assert.deepEqual(keysOf(wrapped), ['/', '/~2'])
  assert.equal(wrapped[1].origin.id, 's0')
  // Dark and empty copies never make a hub: s1 has 2 plain children and 2 copies.
  const copies = [screen('s1', { id: 'dark', theme: 'dark' }), screen('s1', { id: 'empty', edgeState: 'empty' })]
  const links = [edge('s0', 's1'), edge('s1', 's2'), edge('s1', 's3'), edge('s1', 'dark'), edge('s1', 'empty'),
    edge('s0', 's4'), edge('s4', 's5'), edge('s4', 's6'), edge('s4', 's7')]
  const rows = groupFlowFrames([...frames, ...copies], links)
  assert.deepEqual(keysOf(rows), ['/', '/~2', '/>s4'])
  assert.equal(rows[2].label, 'S4')
  assert.deepEqual(rows[2].origin, { id: 's0', label: 'S0' })
  assert.deepEqual(rows[2].frames.map(frame => frame.id), ['s4', 's5', 's6', 's7'])
  const home = [...rows[0].frames, ...rows[1].frames].map(frame => frame.id)
  assert.ok(home.includes('dark') && home.includes('empty'), 'state copies follow their base screen')
  assert.equal(new Set(keysOf(rows)).size, rows.length)
  assert.deepEqual(keysOf(groupFlowFrames([...frames, ...copies], links)), keysOf(rows), 'keys are stable')
  assert.ok(rows.every(row => row.source.frames.length === 14), 'each row keeps its whole URL group for reference')
  // Up to 8 screens a URL group stays intact even with a hub, and capture in flight never splits.
  assert.deepEqual(groupFlowFrames(frames.slice(0, 8), links).map(row => row.frames.length), [8])
  assert.deepEqual(groupFlowFrames(frames, chain, { split: false }).map(row => row.frames.length), [12])
})

const frames = [
  screen('home', { steps: [] }), screen('inbox'), screen('reports'),
  screen('m1'), screen('m2'), screen('m3'), screen('m4'),
  screen('r1'), screen('r2'), screen('r3'), screen('r4'), screen('r5'),
  screen('reports', { id: 'reports-dark', theme: 'dark' }), screen('reports', { id: 'reports-empty', edgeState: 'empty' }),
  { id: 'about', route: '/about', label: 'About', heading: 'About', steps: [], checkpoint: [] },
].map((frame, index) => ({ ...frame, checkpointVersion: 2, image: 'frame-' + (index + 1) + '.png' }))
const connections = [edge('home', 'inbox'), edge('home', 'reports'), ...['m1', 'm2', 'm3', 'm4'].map(id => edge('inbox', id)),
  edge('reports', 'r1'), edge('reports', 'r2'), edge('r2', 'r3'), edge('r3', 'r4'), edge('r4', 'r5'),
  edge('reports', 'reports-dark'), edge('reports', 'reports-empty')]
const viewport = { width: 900, height: 600 }
// A sketch saved over m3 in the reference layout: one URL row, m3 is its 6th screen.
const sketch = { id: '00000000-0000-4000-8000-0000000000a3', kind: 'rectangle', x: 5 * (900 + 240) + 100, y: 80 + 150, width: 200, height: 100,
  paint: { color: '#D6DAE2', opacity: 100, visible: true }, stroke: '#23252D', weight: 0, radius: 0, parentId: null, anchorFrame: 'm3' }

async function startServer(canvas) {
  const port = 5100 + Math.floor(Math.random() * 300)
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

async function prepareCanvas(root, browser) {
  const canvas = join(root, 'canvas'), preview = join(root, 'preview')
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await mkdir(preview)
  await writeFile(join(preview, 'index.html'), '<!doctype html><title>Idea</title><main><h1>Idea</h1></main>\n')
  await writeFile(join(canvas, 'index.html'), '<!doctype html><title>App</title><main><h1>Home</h1></main>\n')
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', viewport, frames, connections }))
  await writeFile(join(canvas, 'sketches.json'), JSON.stringify({ version: 1, revision: 1, objects: [sketch] }))
  const painter = await browser.newPage({ viewport })
  for (const [index, frame] of frames.entries()) {
    await painter.setContent(`<body style="margin:0;background:hsl(${index * 40} 60% 85%);font:40px sans-serif"><h1>${frame.label}</h1></body>`)
    await writeFile(join(canvas, frame.image), await painter.screenshot())
  }
  await painter.close()
  for (const index of [1, 2, 3, 4]) await canvasCli('add', canvas, 'idea-' + index, 'reports', 'Idea ' + index, preview, '/', '--section', 'Reports ideas')
  await canvasCli('add', canvas, 'tweak', 'm2', 'Tweak', preview, '/', '--section', 'Inbox tweak')
  const gather = async (id, anchor, section, steps) => {
    const file = join(root, id + '.json')
    await writeFile(file, JSON.stringify({ section, steps: steps.map(frameId => ({ key: frameId, frameId })) }))
    await canvasCli('gather', canvas, id, anchor, file)
  }
  await gather('audit', 'home', 'Audit', ['home', 'inbox', 'm1'])
  await gather('second', 'inbox', 'Second look', ['inbox'])
  return canvas
}

// Screen rectangles of every official card, row heading and top-level exploration.
function board(page) {
  return page.evaluate(sketchId => {
    const rect = node => { const r = node.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
    const cards = Object.fromEntries([...document.querySelectorAll('#map > .flow-frame')].map(node => [node.dataset.frame, rect(node)]))
    const headings = [...document.querySelectorAll('#map > h2.flow-heading')].map(node => ({ text: node.textContent, ...rect(node) }))
      .sort((a, b) => a.top - b.top)
    const sections = Object.fromEntries([...document.querySelectorAll('#map > .variant-section')]
      .map(node => [node.getAttribute('aria-label'), rect(node.firstElementChild)]))
    const drawing = document.querySelector(`[data-sketch-id="${sketchId}"]`)
    const sketches = Object.fromEntries([...document.querySelectorAll('[data-sketch-id]')].map(node => [node.dataset.sketchId, rect(node)]))
    const hidden = id => document.querySelector(`[data-variant="${id}"]`)?.hidden
    return { cards, headings, sections, sketch: drawing && rect(drawing), sketches, hidden: { idea4: hidden('idea-4') } }
  }, sketch.id)
}

const overlaps = (a, b) => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5
const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
const near = (a, b, message) => assert.ok(Math.abs(a - b) < 2, `${message}: ${a} vs ${b}`)

function assertZones(geometry) {
  const { cards, headings, sections } = geometry
  const rows = Map.groupBy(Object.entries(cards), ([, box]) => Math.round(box.top))
  const bands = [...rows.values()].map(entries => ({ top: Math.min(...entries.map(([, box]) => box.top)),
    bottom: Math.max(...entries.map(([, box]) => box.bottom)), ids: entries.map(([id]) => id) }))
  // Zone 1: official rows hold only official screens.
  for (const box of Object.values(sections)) {
    for (const band of bands) assert.ok(box.bottom <= band.top || box.top >= band.bottom, 'no exploration sits inside an official row')
  }
  const rowOf = id => bands.findIndex(band => band.ids.includes(id))
  const nextTop = index => Math.min(...bands.filter(band => band.top > bands[index].top).map(band => band.top), Infinity)
  // Zone 2: an anchored section sits in the lane right under its screen's row.
  for (const [name, anchor] of [['Reports ideas', 'reports'], ['Inbox tweak', 'm2'], ['Second look', 'inbox']]) {
    const box = sections[name], index = rowOf(anchor)
    assert.ok(box.top > bands[index].bottom, name + ' sits below its row')
    const following = headings.filter(heading => heading.top > bands[index].bottom).map(heading => heading.top)
    assert.ok(box.bottom < Math.min(nextTop(index), ...following), name + ' ends before the next row')
  }
  // Zone 3: only the section gathered from 2 or more screens sits under everything else.
  const lowest = Math.max(...bands.map(band => band.bottom), ...['Reports ideas', 'Inbox tweak', 'Second look'].map(name => sections[name].bottom))
  assert.ok(sections.Audit.top > lowest, 'the cross-screen audit sits at the bottom')
  const boxes = [...Object.values(sections), ...Object.values(cards), ...headings]
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) assert.ok(!overlaps(boxes[i], boxes[j]), 'boxes never overlap')
}

test('Canvas lays out task rows, lanes under each row, a bottom audit zone, and keeps sketches with their screens', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-three-zone-')))
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER || undefined })
  let server
  try {
    const canvas = await prepareCanvas(root, browser)
    server = await startServer(canvas)
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(server.origin + '/__inspector-flow/#context=1&frame=home&page=%2F&view=canvas')
    await page.locator('body[data-workspace-ready][data-expanded]').waitFor()
    await page.locator(`[data-sketch-id="${sketch.id}"]`).waitFor({ state: 'attached' })
    await page.locator('#map > .variant-section[aria-label="Audit"]').waitFor({ state: 'attached' })
    await page.waitForTimeout(300)

    let geometry = await board(page)
    assert.deepEqual(geometry.headings.map(heading => heading.text), ['Home', 'Home · part 2From Home', 'InboxFrom Home'])
    assertZones(geometry)
    const offset = g => ({ x: g.sketch.left - g.cards.m3.left, y: g.sketch.top - g.cards.m3.top })
    const scale = (geometry.cards.m3.right - geometry.cards.m3.left) / viewport.width
    const start = offset(geometry)
    near(start.x, 100 * scale, 'the saved sketch sits over m3 in its new row')
    near(start.y, 150 * scale, 'the saved sketch sits over m3 in its new row')

    // Collapsing a lane above moves the lower rows up; the sketch moves with its screen.
    const disclosure = page.getByRole('button', { name: 'Collapse Reports ideas rows' })
    await disclosure.evaluate(button => button.click())
    await settle(page)
    const collapsed = await board(page)
    assert.ok(collapsed.cards.m3.top < geometry.cards.m3.top - 10, 'm3 moved up')
    assert.deepEqual(offset(collapsed), start)
    assert.equal(collapsed.hidden.idea4, true)
    assertZones(collapsed)
    // Saving while collapsed keeps the stored position in the reference layout.
    await page.getByRole('button', { name: 'Draw rectangle' }).click()
    const left = await page.locator('#viewport').evaluate(node => node.getBoundingClientRect().left)
    await page.mouse.click(left + 420, 140)
    await page.waitForFunction(async () => (await (await fetch('./sketches.json')).json()).revision > 1)
    const saved = JSON.parse(await readFile(join(canvas, 'sketches.json'), 'utf8')).objects.find(object => object.id === sketch.id)
    assert.deepEqual({ x: saved.x, y: saved.y }, { x: sketch.x, y: sketch.y })
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Expand Reports ideas rows' }).evaluate(button => button.click())
    await settle(page)
    geometry = await board(page)
    assert.deepEqual(offset(geometry), start, 'expanding keeps the sketch on m3')
    await page.reload()
    await page.locator(`[data-sketch-id="${sketch.id}"]`).waitFor({ state: 'attached' })
    await page.waitForTimeout(300)
    near(offset(await board(page)).y, start.y, 'a reload keeps the sketch on m3')

    // The From link pans to the screen a split row starts from.
    await page.locator('#map .flow-origin[data-origin-frame="home"]').first().evaluate(button => button.click())
    await settle(page)
    const home = (await board(page)).cards.home
    const room = await page.evaluate(() => document.querySelector('#viewport').clientWidth - document.querySelector('#localhost-inspector-dock').offsetWidth)
    near((home.left + home.right) / 2, room / 2, 'the parent screen is centered')

    // Clearing a filter never hides or moves the card in focus, even inside a collapsed section.
    await page.getByRole('button', { name: 'Collapse Reports ideas rows' }).evaluate(button => button.click())
    await page.locator('#map').getByRole('button', { name: 'Focus Reports ideas on canvas' }).evaluate(button => button.click())
    await page.locator('body[data-variant-focus]').waitFor()
    await page.getByRole('button', { name: 'Select Idea 4 frame' }).evaluate(button => button.click())
    await settle(page)
    const before = await page.locator('[data-variant="idea-4"]').boundingBox()
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await page.locator('body:not([data-variant-focus])').waitFor()
    await settle(page)
    const after = await page.locator('[data-variant="idea-4"]').boundingBox()
    assert.ok(after, 'the focused card stays visible')
    near(after.x, before.x, 'the focused card keeps its place')
    near(after.y, before.y, 'the focused card keeps its place')
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('lane sketches stay put across Undo and reload, legacy sketches follow old inline layout, and recorded-journey loads flow-rows.mjs', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-three-zone-p1-')))
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER || undefined })
  let server
  try {
    const canvas = join(root, 'canvas'), preview = join(root, 'preview')
    await mkdir(join(canvas, 'variants'), { recursive: true })
    await mkdir(preview)
    await writeFile(join(preview, 'index.html'), '<!doctype html><title>Idea</title><h1>Idea</h1>\n')
    await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
    await writeFile(join(canvas, 'index.html'), '<!doctype html><title>App</title><main><h1>Home</h1></main>\n')
    // Legacy pre-split layout had `dialog` pushed right by 2 inline variants, shifting `tasks` to x = 2*(900+240)+900+240.
    const frames = [
      { id: 'home', route: '/', label: 'Home', heading: 'Home', steps: [], checkpoint: [] },
      { id: 'dialog', route: '/', label: 'Dialog', heading: 'Dialog', steps: [step('Dialog')], checkpoint: [] },
      { id: 'tasks', route: '/tasks', label: 'Tasks', heading: 'Tasks', steps: [], checkpoint: [] },
    ]
    await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', viewport, frames, connections: [] }))
    await canvasCli('add', canvas, 'v1', 'home', 'Idea 1', preview, '/', '--section', 'Home ideas')
    await canvasCli('add', canvas, 'v2', 'home', 'Idea 2', preview, '/', '--section', 'Home ideas')
    // P1-2: Legacy sketch saved on main over `dialog` (which sat after 2 inline variants: x = (900+240)*3 = 3420, y = 80).
    const legacyDialogSketch = {
      id: '22222222-2222-4222-8222-222222222222', kind: 'rectangle', x: 3500, y: 180, width: 120, height: 60,
      radius: 0, weight: 2, stroke: '#111111', paint: { color: '#ddeeff', opacity: 100, visible: true },
    }
    await writeFile(join(canvas, 'sketches.json'), JSON.stringify({ version: 1, revision: 1, objects: [legacyDialogSketch] }))
    // P1-3: Recorded journey fixture served by recorded-test-assets.mjs.
    const journeyId = 'a'.repeat(64)
    const frameHex = 'b'.repeat(64)
    const jDir = join(canvas, 'recorded-tests', 'journeys', journeyId)
    await mkdir(jDir, { recursive: true })
    await writeFile(join(canvas, 'recorded-tests', 'suite.json'), JSON.stringify({ version: 1, rows: [{ status: 'flow', journey: journeyId }] }))
    await writeFile(join(jDir, 'journey.json'), JSON.stringify({
      version: 1, id: journeyId, status: 'passed', title: 'Checkout flow',
      source: { runner: 'playwright', target: 'local', file: 'checkout.spec.ts' },
      viewport: { width: 400, height: 300 }, connections: [],
      frames: [
        { id: frameHex, label: 'Step 1', width: 400, height: 300, image: `frame-${frameHex}.png`, assertions: [] },
        { id: 'c'.repeat(64), label: 'Step 2', width: 400, height: 300, image: `frame-${frameHex}.png`, assertions: [] },
      ],
    }))
    await writeFile(join(jDir, `frame-${frameHex}.png`), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8X8AAAAASUVORK5CYII=', 'base64'))

    server = await startServer(canvas)
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))

    // Verify P1-3: recorded-journey page loads flow-rows.mjs (200) and renders both recorded frames.
    const recSock = createServer().listen(0, '127.0.0.1')
    await once(recSock, 'listening')
    const recPort = recSock.address().port
    await new Promise(resolve => recSock.close(resolve))
    const recProc = spawn(process.execPath, ['scripts/flow/serve.mjs', '--journey', jDir, String(recPort)])
    await Promise.race([once(recProc.stdout, 'data'), once(recProc, 'exit').then(([code]) => { throw Error('Recorded server exited ' + code) })])
    try {
      const res404 = []
      page.on('response', res => { if (res.status() === 404 && res.url().includes('flow-rows.mjs')) res404.push(res.url()) })
      await page.goto(`http://127.0.0.1:${recPort}/__inspector-flow/`)
      await page.locator('.flow-frame').nth(1).waitFor()
      assert.deepEqual(res404, [], 'recorded-journey loads flow-rows.mjs cleanly')
      assert.equal(await page.locator('.flow-frame').count(), 2)
    } finally {
      recProc.kill()
      await once(recProc, 'close').catch(() => {})
    }

    // Verify P1-2: legacy sketch saved over Dialog on main lands over Dialog in the new layout.
    await page.goto(server.origin + '/__inspector-flow/#context=1&frame=home&page=%2F&view=canvas')
    await page.locator('body[data-workspace-ready][data-expanded]').waitFor()
    await page.locator(`[data-sketch-id="${legacyDialogSketch.id}"]`).waitFor({ state: 'attached' })
    await page.waitForTimeout(250)
    const afterLegacy = await board(page)
    const diag = afterLegacy.cards.dialog
    const legRect = afterLegacy.sketches[legacyDialogSketch.id]
    assert.ok(legRect.left >= diag.left && legRect.right <= diag.right && legRect.top >= diag.top && legRect.bottom <= diag.bottom,
      `legacy sketch lands on Dialog (${JSON.stringify(legRect)} vs ${JSON.stringify(diag)})`)

    // Verify P1-1: drawing Note A beside an exploration in a lane, drawing Note B, pressing Cmd+Z, and reloading never jumps Note A.
    const v2 = await page.locator('[data-variant="v2"]').boundingBox()
    assert.ok(v2)
    await page.getByRole('button', { name: 'Draw rectangle' }).click()
    await page.mouse.move(v2.x + v2.width + 40, v2.y + 40)
    await page.mouse.down()
    await page.mouse.move(v2.x + v2.width + 110, v2.y + 90, { steps: 3 })
    await page.mouse.up()
    await page.locator('#sketch-save').waitFor({ state: 'hidden' })
    const idsAfterA = await page.locator('#canvas-sketch [data-sketch-id]').evaluateAll(nodes => nodes.map(n => n.dataset.sketchId))
    const noteAId = idsAfterA.find(id => id !== legacyDialogSketch.id)
    assert.ok(noteAId)
    const noteABefore = (await board(page)).sketches[noteAId]

    await page.getByRole('button', { name: 'Draw rectangle' }).click()
    await page.mouse.move(v2.x + v2.width + 140, v2.y + 40)
    await page.mouse.down()
    await page.mouse.move(v2.x + v2.width + 200, v2.y + 90, { steps: 3 })
    await page.mouse.up()
    await page.locator('#sketch-save').waitFor({ state: 'hidden' })

    const undoKey = await page.evaluate(() => /Mac|iPhone|iPad/i.test(navigator.platform) ? 'Meta+z' : 'Control+z')
    await page.keyboard.press(undoKey)
    await page.locator('#sketch-save').waitFor({ state: 'hidden' })
    const noteAAfterUndo = (await board(page)).sketches[noteAId]
    near(noteAAfterUndo.left, noteABefore.left, 'Note A does not jump horizontally after Undo')
    near(noteAAfterUndo.top, noteABefore.top, 'Note A does not jump vertically after Undo')

    await page.reload()
    await page.locator('body[data-workspace-ready][data-expanded]').waitFor()
    await page.locator(`[data-sketch-id="${noteAId}"]`).waitFor({ state: 'attached' })
    await page.waitForTimeout(250)
    const noteAAfterReload = (await board(page)).sketches[noteAId]
    near(noteAAfterReload.left, noteABefore.left, 'Note A does not jump horizontally after reload')
    near(noteAAfterReload.top, noteABefore.top, 'Note A does not jump vertically after reload')
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('2,000 screens re-lay out within a frame', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-three-zone-2k-')))
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER || undefined })
  let server
  try {
    const canvas = join(root, 'canvas'), preview = join(root, 'preview')
    await mkdir(join(canvas, 'variants'), { recursive: true })
    await mkdir(preview)
    await writeFile(join(preview, 'index.html'), '<!doctype html><title>Idea</title><h1>Idea</h1>\n')
    await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
    await writeFile(join(canvas, 'index.html'), '<!doctype html><title>App</title><main><h1>Home</h1></main>\n')
    // 50 URL groups of 40 screens; each group splits on its observed hubs and wraps at 8.
    const many = Array.from({ length: 2000 }, (_, index) => ({ id: 'f' + index, route: index < 40 ? '/' : '/g' + Math.floor(index / 40),
      label: 'Screen ' + index, heading: index ? 'Screen ' + index : 'Home', steps: index % 40 ? [step('s' + index)] : [], checkpoint: [] }))
    const links = many.filter((_, index) => index % 40).map((frame, index) => edge('f' + (Math.floor(index / 39) * 40 + (index % 39 < 9 ? 0 : 1 + (index % 39) % 3)), frame.id))
    await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', viewport, frames: many, connections: links }))
    for (const index of [1, 2, 3, 4]) await canvasCli('add', canvas, 'v' + index, 'f0', 'Idea ' + index, preview, '/', '--section', 'Ideas')
    server = await startServer(canvas)
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.goto(server.origin + '/__inspector-flow/#context=1&frame=f0&page=%2F&view=canvas')
    await page.locator('body[data-workspace-ready][data-expanded]').waitFor({ timeout: 30000 })
    await page.locator('.section-disclosure').waitFor({ state: 'attached' })
    const times = await page.evaluate(async () => {
      const toggle = document.querySelector('.section-disclosure')
      const samples = []
      for (let i = 0; i < 21; i++) {
        const start = performance.now()
        toggle.click()
        samples.push(performance.now() - start)
        await new Promise(done => requestAnimationFrame(done))
      }
      return samples.sort((a, b) => a - b)
    })
    const median = times[Math.floor(times.length / 2)]
    t.diagnostic('2,000-screen relayout median ' + median.toFixed(2) + ' ms')
    assert.ok(median < 16, '2,000 screens re-lay out in ' + median.toFixed(2) + ' ms')
  } finally {
    await browser.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
})
