import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { innerJournal } from '../../scripts/workbench/frame-replay.mjs'
import { workbenchStates } from '../../scripts/workbench/fixtures.mjs'
import { sampleAppInstalled } from '../../scripts/workbench/open.mjs'
import { freePort } from './fixtures/proxy-project.mjs'

const project = fileURLToPath(new URL('../../', import.meta.url))
const exec = promisify(execFile)
const skip = !sampleAppInstalled(project) && 'designs/shadcn-admin dependencies are not installed'
const coreIds = new Set(workbenchStates.map(([id]) => id))

test('a tree row is pressed on its visible line, so a listener on the line or on the treeitem fires', async t => {
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.route('http://lathe.test/**', async route => {
    const { pathname } = new URL(route.request().url())
    if (pathname.startsWith('/lib/')) return route.fulfill({ contentType: 'text/javascript', body: await readFile(join(project, 'scripts/flow', pathname.slice(5))) })
    // Lathe's Layers shape plus common icon-first and checkbox-first rows (must select without crashing or toggling).
    return route.fulfill({ contentType: 'text/html', body: `<div role="tree">
      <div role="treeitem" aria-label="Parent"><div class="line">Parent</div>
        <div role="group"><div role="treeitem" aria-label="Child"><div class="line">Child</div></div></div></div>
      <div role="treeitem" aria-label="Icon row"><svg width="12" height="12"><rect width="12" height="12"/></svg><span>Icon row</span></div>
      <div role="treeitem" aria-label="Check row"><input type="checkbox" id="row-box"><span>Check row</span></div></div>
      <script>
        window.hits = []
        for (const line of document.querySelectorAll('.line')) line.addEventListener('click', () => hits.push('line:' + line.textContent))
        for (const item of document.querySelectorAll('[role="treeitem"]')) item.addEventListener('click', () => hits.push('item:' + item.getAttribute('aria-label')))
      </script>` })
  })
  await page.goto('http://lathe.test/')
  const hits = await page.evaluate(async () => {
    const { openControl, runRecipeStep, hasVisibleText } = await import('/lib/replay-actions.mjs')
    const { observePage } = await import('/lib/page-state.mjs')
    openControl(document.querySelector('[aria-label="Parent"]'))
    const parent = [...hits]
    hits.length = 0
    await runRecipeStep(document, { op: 'click', role: 'treeitem', label: 'Child' }, { observe: observePage, hasText: hasVisibleText })
    const child = [...hits]
    hits.length = 0
    await runRecipeStep(document, { op: 'click', role: 'treeitem', label: 'Icon row' }, { observe: observePage, hasText: hasVisibleText })
    await runRecipeStep(document, { op: 'click', role: 'treeitem', label: 'Check row' }, { observe: observePage, hasText: hasVisibleText })
    return { parent, child, extra: [...hits], checked: document.getElementById('row-box').checked }
  })
  assert.deepEqual(hits, {
    parent: ['line:Parent', 'item:Parent'],
    child: ['line:Child', 'item:Child', 'item:Parent'],
    extra: ['item:Icon row', 'item:Check row'],
    checked: false,
  })
})

test('the real mapper links a verified recipe card to the state it continues from', { timeout: 180000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-recipe-links-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.git'))
  await writeFile(join(root, 'inspector.recipes.json'), JSON.stringify({ recipes: [{ name: 'Greeting preview', route: '/',
    steps: [{ op: 'click', role: 'button', label: 'Open form' }, { op: 'fill', label: 'Name', value: 'Ada' }, { op: 'click', role: 'button', label: 'Preview' }],
    expectText: 'Hello Ada' }] }))
  const server = createServer((_, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(`<!doctype html><title>Home</title><main><h1>Home</h1><button aria-haspopup="dialog" onclick="byId('greeting').showModal()">Open form</button></main>
      <dialog id="greeting" aria-label="Greeting form"><label>Name <input id="person"></label><button onclick="preview()">Preview</button><p id="said"></p></dialog>
      <script>
        const byId = id => document.getElementById(id)
        function preview() { byId('said').textContent = byId('person').value ? 'Hello ' + byId('person').value : '' }
      </script>`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  const output = join(root, 'map')
  await exec(process.execPath, [join(project, 'scripts/flow/map.mjs'), root, 'http://127.0.0.1:' + server.address().port, output,
    '--presets', 'desktop', '--approve-recipes', '--concurrency', '1'], { env: { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state') }, timeout: 170000 })
  const map = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
  const recipe = map.frames.find(frame => frame.label === 'Greeting preview')
  const opened = map.frames.find(frame => frame.route === '/' && frame.steps.map(step => step.label).join() === 'Open form')
  assert.ok(recipe?.recipe?.readOnly && opened, JSON.stringify(map.frames.map(frame => frame.label)))
  assert.deepEqual(map.connections.filter(edge => edge.to === recipe.id), [{ from: opened.id, to: recipe.id, action: 'Preview', observed: true }])
})

// Starts npm run workbench on ephemeral ports (never 5485/5490); resolves its stdout JSON lines in order.
async function startWorkbench(t, extra = []) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-workbench-deep-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state'), INSPECTOR_CANVAS_HOME: join(root, 'links') }
  const child = spawn(process.execPath, ['scripts/workbench/open.mjs', '--workbench-port', String(await freePort()), '--port', String(await freePort()), '--no-ai', ...extra],
    { cwd: project, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGTERM')
    await closed
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => {
    const { value, done } = await Promise.race([lines.next(), closed.then(() => ({ done: true }))])
    if (done) throw Error('Workbench exited: ' + stderr)
    return JSON.parse(value)
  }
  const ready = await next()
  return { ready, next, origin: new URL(ready.url).origin, address: ready.url, stderr: () => stderr }
}

// Outer Lathe in headless Chromium: Lathe page errors and Lathe console errors are collected.
async function openOuter(t, address) {
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } })
  page.setDefaultTimeout(20000)
  const errors = []
  const appErrors = []
  page.on('pageerror', error => errors.push('pageerror: ' + error.message))
  page.on('console', message => {
    if (message.type() !== 'error') return
    const source = URL.parse(message.location().url)?.pathname ?? ''
    if (message.text().startsWith('Failed to load resource') && source === '/__lathe-outer/previews.json') return
    // The sample app's own specimens (rendered in the Design System Sheet) are not Lathe.
    if (/^\/__(lathe-outer|inspector-flow)\//.test(source)) errors.push('console: ' + message.text().slice(0, 200) + ' @ ' + source)
    else appErrors.push(source)
  })
  await page.goto(address)
  await page.locator('body[data-workspace-ready]').waitFor()
  return { page, errors, appErrors }
}

async function waitForMap(address, done, tries = 360) {
  let map
  for (let i = 0; i < tries; i++) {
    map = await (await fetch(address + 'map.json')).json()
    if (done(map)) return map
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  return map
}

// Clicks a card's row in Outer's Layers panel, then waits until Outer's live Inner iframe shows that card's
// own checkpoint (Outer's served matchesCheckpoint, as the Canvas uses). A recipe always replays from a
// fresh load, so its document must be new; any other card must not have matched before the click.
const innerShows = async frame => {
  const app = document.querySelector('#app-preview')
  const doc = app?.contentDocument
  if (!app?.hasAttribute('data-inspector-document') || !doc?.body || doc.location.pathname !== '/__inspector-flow/') return false
  if (frame.recipe && doc === top.__previousInnerDoc) return false
  const { matchesCheckpoint } = await import('/__lathe-outer/replay.mjs')
  return matchesCheckpoint(doc, frame)
}

async function openLive(page, frame) {
  const button = page.getByRole('button', { name: 'Open Inspector', exact: true })
  if (await button.isVisible()) await button.click()
  await page.evaluate(() => { top.__previousInnerDoc = document.querySelector('#app-preview')?.contentDocument })
  if (!frame.recipe) assert.equal(await page.evaluate(innerShows, frame).catch(() => false), false, frame.label + ' was already showing')
  await page.locator('[data-outline-key="frame:' + frame.id + '"] > .workspace-layer-line').click()
  const deadline = Date.now() + 30000
  for (;;) {
    const shown = await page.evaluate(innerShows, frame).catch(() => false)
    if (shown) return
    if (Date.now() > deadline) {
      const notice = await page.locator('#outer-lathe-inspector-dock').innerText().catch(() => '')
      throw Error(frame.label + ' did not replay live: ' + notice.slice(0, 160))
    }
    await page.waitForTimeout(150)
  }
}

test('npm run workbench serves the connected board, and every deep recipe replays live in Outer with no errors and no edits', { timeout: 600000, skip }, async t => {
  const started = Date.now()
  const { address, origin } = await startWorkbench(t)
  t.diagnostic('Ready in ' + (Date.now() - started) + ' ms')
  const map = await (await fetch(address + 'map.json')).json()
  const ids = new Set(map.frames.map(frame => frame.id))
  assert.ok(map.frames.length >= 20, map.frames.length + ' cards')
  assert.ok(map.connections.every(edge => ids.has(edge.from) && ids.has(edge.to)))
  const journalBefore = await innerJournal(origin)

  const { page, errors, appErrors } = await openOuter(t, address)
  // Every card and every arrow is on Outer's Canvas: an arrow inside a task row is one wire, and a
  // row split off from another one links back with a From link instead.
  async function assertBoard() {
    const board = await page.evaluate(() => ({
      rows: Object.fromEntries(Array.from(document.querySelectorAll('.flow-frame[data-frame]'),
        card => [card.dataset.frame, Math.round(card.getBoundingClientRect().top)])),
      wires: document.querySelector('svg.connections path')?.getAttribute('d')?.match(/M /g)?.length ?? 0,
      links: Array.from(document.querySelectorAll('#map .flow-origin'), link => link.dataset.originFrame),
    }))
    const crossing = map.connections.filter(edge => board.rows[edge.from] !== board.rows[edge.to])
    const rows = new Set(Object.values(board.rows)).size
    t.diagnostic('Board: ' + Object.keys(board.rows).length + ' cards, ' + rows + ' rows, ' + board.wires + ' arrows, ' +
      board.links.length + ' From links; map: ' + map.frames.length + ' frames, ' + map.connections.length + ' connections')
    assert.equal(Object.keys(board.rows).length, map.frames.length)
    assert.equal(board.wires + crossing.length, map.connections.length)
    for (const edge of crossing) assert.ok(board.links.includes(edge.from), 'a split row links back to ' + edge.from)
    return rows
  }
  await assertBoard()

  // Every deep recipe across all three branches, clicked live in Outer's Canvas.
  const recipes = map.frames.filter(frame => frame.recipe)
  const opened = []
  for (const frame of recipes) {
    await openLive(page, frame)
    opened.push(frame.id)
  }
  t.diagnostic('Replayed live: ' + opened.join(', '))
  for (const id of ['inspector-selected', 'fill-color-picker', 'auto-layout-settings', 'independent-corners', 'layers-menu',
    'design-system-filter', 'design-system-grid', 'design-system-feedback', 'design-system-uses']) assert.ok(opened.includes(id), id)

  assert.deepEqual(errors, [])
  t.diagnostic('Sample-app console errors outside Lathe (Design System specimens): ' + appErrors.length)
  const journalAfter = await innerJournal(origin)
  assert.deepEqual(journalAfter, journalBefore, 'no edit reached Inner\'s journal')
  assert.deepEqual([journalAfter.edits, journalAfter.pending], [0, 0])

  // The core states are captured first, then every card gets a crisp 1x/2x preview.
  const captured = await waitForMap(address, current => !current.capturing)
  const previews = await (await fetch(address + 'previews.json')).json()
  assert.equal(captured.frames.filter(frame => frame.image).length, captured.frames.length)
  assert.ok(captured.frames.every(frame => previews[frame.id]?.desktop?.fixed && previews[frame.id].desktop.sharp))
  t.diagnostic('Previews: ' + Object.keys(previews).length + ' 1x+2x in ' + (Date.now() - started) + ' ms')
  // Once capture settles, the open board splits its one long row into task rows, without a reload.
  await page.locator('#map .flow-origin').first().waitFor({ state: 'attached' })
  assert.ok(await assertBoard() > 1, 'the board split into task rows')
  assert.deepEqual(errors, [])
})

test('npm run workbench -- --map crawls Inner with the real mapper, verifies every recipe live, and connects them', { timeout: 600000, skip }, async t => {
  const { address, origin, next } = await startWorkbench(t, ['--map'])
  const { mapped } = await next()
  t.diagnostic('Mapped: ' + JSON.stringify({ ...mapped, recipes: mapped.recipes.length }))
  // The crawl's exact count can vary by a state under heavy CPU load (its surface window is short);
  // it must always reach the states the three recipe branches continue from.
  for (const label of ['Live app', 'Inspector workspace', 'Design System Sheet']) assert.ok(mapped.liveFrames.includes(label), label)
  assert.ok(mapped.mappedFrames >= 8 && mapped.mappedConnections === mapped.mappedFrames - 1, JSON.stringify(mapped))
  assert.deepEqual(mapped.screenshotOnly, [])
  assert.deepEqual(mapped.droppedRecipes, [])
  assert.ok(mapped.recipes.length >= 20)
  assert.equal(mapped.frames, mapped.mappedFrames + mapped.recipes.length)
  assert.equal(mapped.connections, mapped.frames - 1)

  const map = await (await fetch(address + 'map.json')).json()
  const ids = new Set(map.frames.map(frame => frame.id))
  const incoming = Map.groupBy(map.connections, edge => edge.to)
  assert.ok(map.connections.every(edge => ids.has(edge.from) && ids.has(edge.to)))
  assert.equal(map.frames.filter(frame => !incoming.has(frame.id)).length, 1, 'one root, no orphan cards')
  assert.ok(map.frames.every(frame => frame.writeCount === 0 && frame.liveAllowed === undefined))
  assert.equal(map.frames.filter(frame => coreIds.has(frame.id)).length, 0, 'the crawl supplies its own frame ids')

  // A crawled state and a deep recipe on the fresh board both replay live in Outer.
  const journalBefore = await innerJournal(origin)
  const { page, errors } = await openOuter(t, address)
  for (const label of ['Design System Sheet', 'Fill color picker', 'Design System: Component uses']) {
    await openLive(page, map.frames.find(frame => frame.label === label))
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(await innerJournal(origin), journalBefore)
  const captured = await waitForMap(address, current => !current.capturing)
  assert.equal(captured.frames.filter(frame => frame.image).length, captured.frames.length)
})
