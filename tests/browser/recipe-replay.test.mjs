import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { runRecipePass, verifyRecipe } from '../../scripts/flow/recipe-runner.mjs'
import { createHarness } from './harness.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1'

// React-like controlled fields: the instance value setter updates a tracker, an input event with no
// tracked change is reverted to state, and only a real change reaches state.
const controlled = `<script>
  const state = {}
  function controlled(field, key) {
    const native = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')
    let tracked = native.get.call(field)
    field._valueTracker = { setValue: value => { tracked = String(value) }, getValue: () => tracked }
    Object.defineProperty(field, 'value', { configurable: true, get() { return native.get.call(this) },
      set(value) { tracked = String(value); native.set.call(this, value) } })
    state[key] = tracked
    const handle = () => {
      const actual = native.get.call(field)
      if (actual === tracked) { queueMicrotask(() => { field.value = state[key] }); return }
      tracked = actual
      state[key] = actual
    }
    field.addEventListener('input', handle)
    field.addEventListener('change', handle)
  }
  // Where the Canvas's keyboard focus was while each step ran in this hidden app.
  for (const type of ['input', 'click']) document.addEventListener(type, () => {
    if (parent !== window) (parent.__focusLog ??= []).push(parent.document.activeElement?.dataset?.frame ?? parent.document.activeElement?.tagName)
  }, true)
</script>`

const wizard = `${controlled}<main><h1 id="title">Start</h1><button type="button" id="begin">Begin</button>
<form id="wizard" hidden onsubmit="return false">
  <label for="name">Project name</label><input id="name">
  <label for="pw">Password</label><input id="pw" type="password">
  <label>Region <select id="region"><option value="">Choose</option><option value="eu">Europe</option><option value="us">United States</option></select></label>
  <label><input type="checkbox" id="private"> Private</label>
  <label><input type="radio" name="plan" value="free" checked> Free</label><label><input type="radio" name="plan" value="pro"> Pro</label>
  <span id="size-label">Size</span><button type="button" id="size" role="combobox" aria-labelledby="size-label size" aria-expanded="false">Pick a size</button>
  <div id="sizes" role="listbox" hidden><div role="option">Small</div><div role="option">Large</div></div>
  <div id="rows"></div><button type="button" id="add">Add row</button>
  <settings-tabs></settings-tabs>
  <button type="button" id="review">Review</button><p id="summary"></p>
</form></main>
<script>
  const show = () => { document.getElementById('wizard').hidden = false; document.getElementById('title').textContent = 'New project' }
  // Like an autofocused field, the app itself moves focus when the form appears.
  document.getElementById('begin').onclick = () => {
    history.pushState({}, '', '/form')
    show()
    document.getElementById('name').focus()
    parent.__focusLog?.push('moved:' + parent.document.activeElement?.tagName)
  }
  if (location.pathname === '/form') show()
  for (const [id, key] of [['name', 'name'], ['pw', 'password'], ['region', 'region']]) controlled(document.getElementById(id), key)
  const addRow = () => {
    const row = document.createElement('div')
    row.innerHTML = '<label>Item <input class="item"></label><button type="button">Mark</button>'
    row.querySelector('button').onclick = () => { row.dataset.marked = '' }
    controlled(row.querySelector('input'), 'item' + document.querySelectorAll('.item').length)
    document.getElementById('rows').append(row)
  }
  addRow()
  document.getElementById('add').onclick = addRow
  // Radix Select: opens on a mouse press, then swallows the next pointerup; an option picked by
  // touch selects on click, and a mouse pick on a pointerup that was not swallowed.
  const size = document.getElementById('size')
  const sizes = document.getElementById('sizes')
  size.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.pointerType !== 'mouse') return
    event.preventDefault()
    setTimeout(() => {
      sizes.hidden = false
      size.setAttribute('aria-expanded', 'true')
      document.addEventListener('pointerup', release => release.preventDefault(), { capture: true, once: true })
    })
  })
  for (const option of sizes.children) {
    let pointerType = 'touch'
    const pick = () => { size.textContent = option.textContent; sizes.hidden = true; size.setAttribute('aria-expanded', 'false') }
    option.addEventListener('pointerdown', event => { pointerType = event.pointerType })
    option.addEventListener('pointerup', event => { if (!event.defaultPrevented && pointerType === 'mouse') pick() })
    option.addEventListener('click', () => { if (pointerType !== 'mouse') pick() })
  }
  customElements.define('settings-tabs', class extends HTMLElement {
    connectedCallback() {
      const root = this.attachShadow({ mode: 'open' })
      root.innerHTML = '<div role="tablist"><button role="tab" aria-selected="true">General</button><button role="tab" aria-selected="false">Advanced</button></div><p>General settings</p>'
      for (const tab of root.querySelectorAll('[role=tab]')) tab.onclick = () => {
        for (const other of root.querySelectorAll('[role=tab]')) other.setAttribute('aria-selected', String(other === tab))
        root.querySelector('p').textContent = tab.textContent + ' settings'
      }
    }
  })
  document.getElementById('review').onclick = () => {
    const tab = document.querySelector('settings-tabs').shadowRoot.querySelector('[aria-selected=true]').textContent
    const plan = document.querySelector('[name=plan]:checked').value
    document.getElementById('summary').textContent = 'Ready to create ' + state.name + ' in ' + state.region + ' (' +
      [document.getElementById('private').checked ? 'private' : 'public', plan, size.textContent, state.item1, tab].join(', ') + ')'
  }
</script>`

const wizardSteps = [
  { op: 'click', role: 'button', label: 'Begin' },
  { op: 'fill', label: 'Project name', value: 'Demo project' },
  { op: 'fill', label: 'Password', value: 'sample-pass-1' },
  { op: 'select', label: 'Region', option: 'Europe' },
  { op: 'check', label: 'Private' },
  { op: 'check', label: 'Pro' },
  { op: 'select', label: 'Size', option: 'Large' },
  { op: 'click', label: 'Add row' },
  { op: 'fill', label: 'Item', nth: 1, value: 'Second' },
  { op: 'click', label: 'Mark', nth: 0 },
  { op: 'click', role: 'tab', label: 'Advanced' },
  { op: 'click', label: 'Review' },
]
const expectText = 'Ready to create Demo project'
const recipeFrame = (id, fields) => ({ id, label: id, image: id + '.png', checkpointVersion: 2, ...fields,
  checkpoint: [{ role: 'text', label: fields.expectText }] })
const home = { id: 'home', route: '/', label: 'Home', steps: [], checkpoint: [], image: 'home.png' }

async function chooseCard(page, id) {
  const card = page.locator('[data-frame="' + id + '"]')
  const viewport = page.locator('#viewport')
  const rect = await card.boundingBox()
  const view = await viewport.boundingBox()
  await viewport.dispatchEvent('wheel', { deltaX: (rect.x - view.x - 75) / 2, deltaY: (rect.y - view.y - 75) / 2, bubbles: true, cancelable: true })
  return card
}
const live = page => page.frameLocator('#app-preview')
const activeFrame = page => page.locator('.flow-frame.active').getAttribute('data-frame')

test('a recipe replays controlled fields, pickers, rows and an open-shadow tab from its start route, then survives Edit and Undo', async t => {
  const frames = [home, recipeFrame('wizard', { route: '/form', startRoute: '/start', steps: wizardSteps, expectText, recipe: { readOnly: true } })]
  const h = await createHarness({ canvas: true, dock: true, flowFrames: frames, flowPages: { '/': { body: '<h1>Home</h1>' }, '/start': { body: wizard }, '/form': { body: wizard } } })
  try {
    await h.page.locator('#flow-toggle').click()
    const card = await chooseCard(h.page, 'wizard')
    await card.locator('span').click()
    await h.page.locator('[data-frame="wizard"].active').waitFor({ timeout: 15000 })
    const app = live(h.page)
    assert.equal(await app.locator('#summary').textContent(),
      'Ready to create Demo project in eu (private, pro, Large, Second, Advanced)')
    assert.equal(await app.locator('#pw').inputValue(), 'sample-pass-1')
    assert.equal(await app.locator('#rows > div').count(), 2)
    assert.equal(await app.locator('#rows > div').first().getAttribute('data-marked'), '')
    assert.equal(await app.locator('body').evaluate(() => location.pathname), '/form')
    // Each step started with the Canvas's own focus, even after the app moved focus into the hidden frame.
    const focusLog = await h.page.evaluate(() => window.__focusLog)
    assert.ok(focusLog.length >= wizardSteps.length)
    assert.ok(focusLog.every(entry => entry === 'wizard' || entry.startsWith('moved:')), JSON.stringify(focusLog))
    t.diagnostic('app focus() inside the inert candidate gave Canvas focus to: ' + focusLog.find(entry => entry.startsWith('moved:')))
    assert.equal(await h.page.evaluate(() => document.activeElement?.tagName === 'IFRAME'), false)
    // The live recipe state takes an Inspector edit and its Undo without losing entered values.
    await h.attach(h.page.frames().find(frame => frame.parentFrame() === h.page.mainFrame() && frame.url().endsWith('/form')))
    await h.open()
    const before = await h.css('font-size', '#other')
    await h.select('#other')
    await h.enter('Font size', 30)
    await h.settled()
    assert.equal(await h.css('font-size', '#other'), '30px')
    await h.previewAction('Undo last preview')
    await h.settled()
    assert.equal(await h.css('font-size', '#other'), before)
    assert.equal(await app.locator('#name').inputValue(), 'Demo project')
    assert.equal(await app.locator('#region').inputValue(), 'eu')
    assert.equal(await app.locator('#private').isChecked(), true)
    assert.match(await app.locator('#summary').textContent(), /^Ready to create Demo project/)
    assert.equal(await activeFrame(h.page), 'wizard')
  } finally { await h.close() }
})

const twoRecipes = `${controlled}<h1>Board</h1>
  <button type="button" onclick="fetch('/api/alpha'); document.getElementById('alpha').textContent = 'Alpha ready'">Show alpha</button><p id="alpha"></p>
  <label for="note">Note</label><input id="note"><button type="button" id="save">Save note</button><p id="saved"></p>
  <label for="title-field">Title</label><input id="title-field"><button type="button" id="create">Create</button><p id="created"></p>
  <script>
    controlled(document.getElementById('note'), 'note')
    controlled(document.getElementById('title-field'), 'title')
    document.getElementById('save').onclick = () => { document.getElementById('saved').textContent = 'Saved: ' + state.note }
    document.getElementById('create').onclick = () => {
      fetch('/api/create', { method: 'POST', body: state.title })
      document.getElementById('created').textContent = 'Created ' + state.title
    }
  </script>`

function counting() {
  const counts = { alpha: 0, create: 0 }
  const onRequest = (request, response) => {
    if (request.url === '/api/alpha') counts.alpha++
    else if (request.url === '/api/create' && request.method === 'POST') counts.create++
    else return false
    response.writeHead(204).end()
    return true
  }
  return { counts, onRequest }
}

test('the Canvas tells a base screen and two recipes on the same route apart by their checkpoints', async () => {
  const frames = [home,
    recipeFrame('alpha', { route: '/', steps: [{ op: 'click', label: 'Show alpha' }], expectText: 'Alpha ready', recipe: { readOnly: true } }),
    recipeFrame('beta', { route: '/', steps: [{ op: 'fill', label: 'Note', value: 'Beta' }, { op: 'click', label: 'Save note' }],
      expectText: 'Saved: Beta', recipe: { readOnly: true } })]
  const { onRequest } = counting()
  const h = await createHarness({ canvas: true, dock: true, flowFrames: frames, flowPages: { '/': { body: twoRecipes } }, onRequest })
  const toggle = h.page.locator('#flow-toggle')
  const roundTrip = async () => { await toggle.click(); await toggle.click() }
  try {
    await toggle.click()
    assert.equal(await activeFrame(h.page), 'home')
    await roundTrip()
    assert.equal(await activeFrame(h.page), 'home')
    for (const id of ['alpha', 'beta', 'home']) {
      await (await chooseCard(h.page, id)).locator('span').click()
      await h.page.locator(`[data-frame="${id}"].active`).waitFor({ timeout: 15000 })
      await roundTrip()
      assert.equal(await activeFrame(h.page), id)
    }
    assert.equal(await live(h.page).locator('#alpha').textContent(), '')
  } finally { await h.close() }
})

test('a write-capable recipe stays a screenshot without synthetic data, and hover never runs recipe steps', async () => {
  const frames = [home,
    recipeFrame('create', { route: '/', steps: [{ op: 'fill', label: 'Title', value: 'Real' }, { op: 'click', label: 'Create' }],
      expectText: 'Created Real', recipe: { readOnly: false, nonGetRequests: 1 }, reopenReason: 'Recipe preview (screenshot only).' }),
    recipeFrame('alpha', { route: '/', steps: [{ op: 'click', label: 'Show alpha' }], expectText: 'Alpha ready', recipe: { readOnly: true } })]
  const { counts, onRequest } = counting()
  const h = await createHarness({ canvas: true, dock: true, flowFrames: frames, flowPages: { '/': { body: twoRecipes } }, onRequest })
  try {
    await h.page.locator('#flow-toggle').click()
    const create = await chooseCard(h.page, 'create')
    await create.locator('span').click()
    await h.page.locator('#notice', { hasText: 'Recipe preview (screenshot only).' }).waitFor()
    for (const id of ['create', 'alpha']) {
      const card = await chooseCard(h.page, id)
      await card.locator('span').hover()
      await h.page.waitForTimeout(500)
      await h.page.keyboard.down('Meta')
      await h.page.mouse.move(5, 5)
      await card.locator('span').hover()
      await h.page.waitForTimeout(700)
      await h.page.keyboard.up('Meta')
    }
    assert.deepEqual(counts, { alpha: 0, create: 0 })
    assert.equal(await activeFrame(h.page), 'home')
    await (await chooseCard(h.page, 'alpha')).locator('span').click()
    await h.page.locator('[data-frame="alpha"].active').waitFor({ timeout: 15000 })
    assert.deepEqual(counts, { alpha: 1, create: 0 })
  } finally { await h.close() }
})

test('real input stops a recipe replay, and a reload mid-replay retries once only with synthetic data', async () => {
  const slow = `${controlled}<h1>Slow</h1><button type="button" id="start">Start</button><p id="done"></p>
    <script>document.getElementById('start').onclick = () => {
      if (!sessionStorage.reloaded && location.search.includes('reload')) { sessionStorage.reloaded = '1'; location.reload(); return }
      setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<button type=button onclick="document.getElementById(\\'done\\').textContent = \\'Finished\\'">Finish</button>'), location.search.includes('reload') ? 0 : 1500)
    }</script>`
  const steps = [{ op: 'click', label: 'Start' }, { op: 'click', label: 'Finish' }]
  for (const synthetic of [false, true]) {
    const frames = [home, recipeFrame('slow', { route: '/slow', steps, expectText: 'Finished', recipe: { readOnly: true } }),
      recipeFrame('reload', { route: '/slow?reload=1', steps, expectText: 'Finished', recipe: { readOnly: true } })]
    const page = { body: slow }
    const h = await createHarness({ canvas: true, dock: true, flowFrames: frames, flowSyntheticData: synthetic,
      flowPages: { '/': { body: '<h1>Home</h1>' }, '/slow': page, '/slow?reload=1': page } })
    try {
      await h.page.locator('#flow-toggle').click()
      if (!synthetic) {
        await (await chooseCard(h.page, 'slow')).locator('span').click()
        await h.page.locator('.flow-candidate').waitFor({ state: 'attached' })
        await h.page.waitForTimeout(500)
        await h.page.keyboard.press('q')
        await h.page.locator('#notice', { hasText: 'stopped by your input' }).waitFor()
        assert.equal(await h.page.locator('.flow-candidate').count(), 0)
        assert.equal(await activeFrame(h.page), 'home')
      }
      await (await chooseCard(h.page, 'reload')).locator('span').click()
      if (synthetic) {
        await h.page.locator('[data-frame="reload"].active').waitFor({ timeout: 15000 })
        assert.equal(await live(h.page).locator('#done').textContent(), 'Finished')
      } else {
        await h.page.locator('#notice', { hasText: 'Could not reopen reload' }).waitFor({ timeout: 15000 })
      }
    } finally { await h.close() }
  }
})

test('verification runs a recipe twice in the guarded browser, records writes, and fails cleanly once a button is renamed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-recipe-verify-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.git'))
  // `ask` below is a stub, so allowing AI here never starts the real CLI.
  const previous = { INSPECTOR_STATE_DIR: process.env.INSPECTOR_STATE_DIR, INSPECTOR_NO_AI: process.env.INSPECTOR_NO_AI }
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  delete process.env.INSPECTOR_NO_AI
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) if (value === undefined) delete process.env[name]; else process.env[name] = value
  })
  let buttonName = 'Save note'
  const server = createServer((request, response) => {
    if (request.url.startsWith('/api/')) return response.writeHead(204).end()
    response.setHeader('content-type', 'text/html')
    response.end(twoRecipes.replace('>Save note<', '>' + buttonName + '<'))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const browser = await chromium.launch({ headless: process.env.INSPECTOR_HEADED !== '1' })
  t.after(() => browser.close())
  const viewport = { width: 1000, height: 700 }
  const verify = recipe => verifyRecipe(browser, origin, recipe, { viewport })
  const note = { route: '/', steps: [{ op: 'fill', label: 'Note', value: 'Beta' }, { op: 'click', label: 'Save note' }], expectText: 'Saved: Beta' }

  const readOnly = await verify(note)
  assert.equal(readOnly.ok, true, readOnly.error)
  assert.equal(readOnly.nonGetRequests, 0)
  const writes = await verify({ route: '/', steps: [{ op: 'fill', label: 'Title', value: 'Sample' }, { op: 'click', label: 'Create' }], expectText: 'Created Sample' })
  assert.equal(writes.ok, true, writes.error)
  assert.ok(writes.nonGetRequests >= 2, 'both runs tried the POST, and the guard aborted it')
  const early = await verify({ route: '/', steps: [{ op: 'click', label: 'Show alpha' }], expectText: 'Board' })
  assert.equal(early.ok, false)
  assert.match(early.error, /visible before the last step/)

  const asked = []
  const ask = async prompt => { asked.push(prompt); return '[]' }
  const map = { gaps: [{ route: '/', reason: 'Control budget reached' }], frames: [] }
  const first = await runRecipePass({ appRoot: root, map, verify, ask, compile: true, allowAiData: true })
  assert.equal(first.aiCalls, 1)
  assert.equal(asked.length, 1)
  const { privateRepoState } = await import('../../scripts/flow/repo-config.mjs')
  const cache = join(privateRepoState(await realpath(root)), 'recipes.json')
  await mkdir(join(cache, '..'), { recursive: true })
  await writeFile(cache, JSON.stringify({ version: 1, recipes: [{ name: 'Saved note', ...note }] }))
  const cached = await runRecipePass({ appRoot: root, map, verify, ask, compile: true, allowAiData: true })
  assert.equal(cached.aiCalls, 0)
  assert.equal(cached.verified.length, 1)
  buttonName = 'Store note'
  process.env.INSPECTOR_NO_AI = '1'
  const broken = await runRecipePass({ appRoot: root, map, verify, ask, compile: true, allowAiData: true })
  assert.equal(broken.verified.length, 0)
  assert.equal(broken.aiCalls, 0)
  assert.match(broken.gaps.at(-1).reason, /Recipe did not verify: control: Control "Save note" not found/)
  assert.equal(asked.length, 1)
})

test('verification catches delayed autosave POSTs and blocks/counts WebSocket writes even with allowSameOriginWebSocket', { timeout: 60_000 }, async t => {
  const { recipeLiveAllowed } = await import('../../scripts/flow/replay.mjs')
  const { recipeFrameFields } = await import('../../scripts/flow/recipe-runner.mjs')
  const wsUpgrades = []
  const autosavePage = `<!doctype html><html><body><h1>Editor</h1>
    <label for="a">Draft</label><input id="a">
    <button type="button" id="save">Edit draft</button>
    <button type="button" id="wsbtn">Send via WS</button>
    <div id="out"></div>
    <script>
      const sock = new WebSocket('ws://' + location.host + '/ws/app')
      document.getElementById('save').addEventListener('click', () => {
        document.getElementById('out').textContent = 'Unsaved changes: ' + document.getElementById('a').value
        setTimeout(() => { fetch('/api/autosave', { method: 'POST', body: '{}' }).catch(() => {}) }, 600)
      })
      document.getElementById('wsbtn').addEventListener('click', () => {
        document.getElementById('out').textContent = 'Sent WS message'
        try { sock.send(JSON.stringify({ op: 'create' })) } catch {}
        const sock2 = new WebSocket('ws://' + location.host + '/ws/create')
        sock2.addEventListener('open', () => sock2.send('create'))
      })
    </script></body></html>`
  const server = createServer((request, response) => {
    if (request.url.startsWith('/api/')) return response.writeHead(204).end()
    response.setHeader('content-type', 'text/html')
    response.end(autosavePage)
  })
  server.on('upgrade', (req, socket) => { wsUpgrades.push(req.url); socket.destroy() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const browser = await chromium.launch({ headless: process.env.INSPECTOR_HEADED !== '1' })
  t.after(() => browser.close())
  const viewport = { width: 1000, height: 700 }

  // Delayed 600 ms autosave POST is caught during the settle window and blocked from live replay on real data.
  const autoRecipe = { id: 'auto1', name: 'Autosave', route: '/', steps: [{ op: 'fill', label: 'Draft', value: 'Hello' }, { op: 'click', label: 'Edit draft' }], expectText: 'Unsaved changes: Hello' }
  const autoRes = await verifyRecipe(browser, origin, autoRecipe, { viewport, runs: 1 })
  assert.equal(autoRes.ok, true, autoRes.error)
  assert.ok(autoRes.nonGetRequests >= 1, 'delayed 600 ms autosave POST was counted: ' + autoRes.nonGetRequests)
  assert.equal(recipeLiveAllowed({ ...autoRecipe, ...recipeFrameFields(autoRecipe, autoRes) }, false), false)

  // WebSocket write is blocked from reaching the server (even when allowSameOriginWebSocket: true was passed) AND counted as a write.
  const wsRecipe = { id: 'ws1', name: 'WS create', route: '/', steps: [{ op: 'click', label: 'Send via WS' }], expectText: 'Sent WS message' }
  const wsRes = await verifyRecipe(browser, origin, wsRecipe, { viewport, contextOptions: { allowSameOriginWebSocket: true }, runs: 1, settleMs: 200 })
  assert.equal(wsRes.ok, true, wsRes.error)
  assert.deepEqual(wsUpgrades, [], 'no app WebSocket reached the server during verification')
  assert.ok(wsRes.nonGetRequests >= 1, 'WebSocket write was counted: ' + wsRes.nonGetRequests)
  assert.equal(recipeLiveAllowed({ ...wsRecipe, ...recipeFrameFields(wsRecipe, wsRes) }, false), false)
})

test('a write-capable recipe replays live inside a declarative sandbox Proxy-Canvas without touching the real server', { timeout: 90_000 }, async t => {
  const { fileURLToPath } = await import('node:url')
  const { stubFilePath } = await import('../../scripts/flow/sandbox-guard.mjs')
  const projectRoot = fileURLToPath(new URL('../../', import.meta.url))
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-recipe-sandbox-')))
  const prevState = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  t.after(async () => {
    if (prevState === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = prevState
    await rm(root, { recursive: true, force: true })
  })
  const appDir = join(root, 'app')
  await mkdir(join(appDir, '.git'), { recursive: true })
  await writeFile(join(appDir, 'index.html'), '')
  await mkdir(join(stubFilePath(appDir), '..'), { recursive: true })
  await writeFile(stubFilePath(appDir), JSON.stringify({
    version: 1,
    collections: { notes: { seed: [{ id: 1, title: 'Seed' }] } },
    routes: [
      { method: 'GET', path: '/api/notes', collection: 'notes', op: 'list' },
      { method: 'POST', path: '/api/notes', collection: 'notes', op: 'create', fields: ['title'] },
    ],
  }))
  const { spawn } = await import('node:child_process')
  const { createInterface } = await import('node:readline')
  const serverScript = `import { createServer } from 'node:http'
    const hits = []
    const s = createServer((req, res) => {
      if (req.url === '/__hits') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(hits))
      if (req.url === '/mockServiceWorker.js') return res.writeHead(404).end()
      if (req.url.startsWith('/api/')) { hits.push(req.method + ' ' + req.url); return res.writeHead(200).end('[]') }
      res.writeHead(200, { 'content-type': 'text/html' }).end(${JSON.stringify(`<!doctype html><html><body><h1>Notes</h1>
        <label for="t">Title</label><input id="t"><button id="c">Create</button><div id="msg"></div>
        <script>
          document.getElementById('c').addEventListener('click', async () => {
            const r = await fetch('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: document.getElementById('t').value }) })
            const d = await r.json()
            document.getElementById('msg').textContent = 'Created #' + d.id + ': ' + d.title
          })
        </script></body></html>`)})
    }).listen(0, '127.0.0.1', () => console.log('PORT:' + s.address().port))`
  const up = spawn(process.execPath, ['--input-type=module', '-e', serverScript], { cwd: appDir, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(() => up.kill('SIGTERM'))
  const upLines = createInterface({ input: up.stdout })
  let upPort = 0
  for await (const line of upLines) { if (line.startsWith('PORT:')) { upPort = Number(line.slice(5)); break } }
  upLines.close()
  const appOrigin = 'http://127.0.0.1:' + upPort
  const { writePrivateFile, privateRepoState } = await import('../../scripts/flow/repo-config.mjs')
  await writePrivateFile(join(privateRepoState(appDir), 'config.json'), JSON.stringify({ sandbox: 'declarative', api: ['/api'] }))

  const canvasDir = join(root, 'canvas')
  await mkdir(join(canvasDir, 'variants'), { recursive: true })
  await writeFile(join(canvasDir, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvasDir, 'map.json'), JSON.stringify({
    projectName: 'Sandbox recipe test', origin: appOrigin, viewport: { width: 1000, height: 700 },
    frames: [
      { id: 'frame-000000000001', route: '/', label: 'Notes', steps: [], checkpoint: [], status: 'captured' },
      { id: 'frame-000000000002', route: '/', label: 'Create note',
        steps: [{ op: 'fill', label: 'Title', value: 'Hello sandbox' }, { op: 'click', label: 'Create' }],
        checkpoint: [{ role: 'text', label: 'Created #2: Hello sandbox' }], expectText: 'Created #2: Hello sandbox',
        recipe: { id: 'r1', readOnly: false, nonGetRequests: 2 }, status: 'captured' },
    ],
    connections: [],
  }))
  const free = createServer()
  await new Promise(r => free.listen(0, '127.0.0.1', r))
  const port = free.address().port
  await new Promise(r => free.close(r))
  const srv = spawn(process.execPath, [join(projectRoot, 'scripts/flow/open.mjs'), appOrigin, '--app', appDir, '--canvas', canvasDir, '--port', String(port), '--no-ai'], {
    env: { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state'), INSPECTOR_NO_AI: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let err = ''
  srv.stderr.on('data', d => { err += d })
  t.after(() => { srv.kill('SIGTERM') })
  const lines = createInterface({ input: srv.stdout })
  let ready = null
  for await (const line of lines) { try { const parsed = JSON.parse(line); if (parsed.ok) { ready = parsed; break } } catch {} }
  lines.close()
  assert.ok(ready, 'open.mjs did not start: ' + err)

  const proxyOrigin = new URL(ready.url).origin
  const mapJson = await (await fetch(proxyOrigin + '/__inspector-flow/map.json')).json()
  assert.equal(mapJson.syntheticData, true, 'sandbox mode exposes liveSynthetic as syntheticData for Canvas live replay')
  const savedSignIn = await fetch(proxyOrigin + '/__inspector-flow/saved-sign-in', { method: 'POST', headers: { origin: proxyOrigin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: '{}' })
  assert.equal(savedSignIn.status, 404, 'saved-sign-in endpoint stays closed under sandbox mode (proxySynthetic remains false)')

  const browser = await chromium.launch({ headless: process.env.INSPECTOR_HEADED !== '1' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } })
  await page.goto(proxyOrigin + '/__inspector-flow/')
  await page.locator('body[data-workspace-ready]').waitFor({ timeout: 10_000 })
  await page.locator('#flow-toggle').click()
  await page.getByRole('button', { name: 'Create note' }).click()
  await page.waitForFunction(() => document.querySelector('#app-preview')?.contentDocument?.body?.innerText?.includes('Created #2: Hello sandbox'), undefined, { timeout: 10_000 })
  assert.deepEqual(await (await fetch(appOrigin + '/__hits')).json(), [], 'real server received 0 API hits during live sandbox recipe replay')
})
