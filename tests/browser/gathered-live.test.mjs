import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { fixture, freePort } from './fixtures/proxy-project.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const project = fileURLToPath(new URL('../../', import.meta.url))
const exec = promisify(execFile)
const canvasCli = (...args) => exec(process.execPath, [join(project, 'scripts/flow/canvas.mjs'), ...args], { cwd: project })
const status = {
  live: 'Live screen · edits real app', photo: 'Photo only', missing: 'Screen no longer in this map', failed: 'Could not reopen · showing photo',
}

// One route with two states (the Options menu is reached by a click), a
// second route, a photo-only edge state and a state that cannot reopen.
const step = label => ({ role: 'button', label, inMain: true })
const frames = [
  { id: 'home', route: '/', label: 'Home', heading: 'Home', steps: [], checkpoint: [] },
  { id: 'menu', route: '/', label: 'Options', heading: 'Home', steps: [step('Options')], checkpoint: [{ role: 'menu', label: 'Options' }] },
  { id: 'checkout', route: '/checkout', label: 'Checkout', heading: 'Checkout', steps: [], checkpoint: [] },
  { id: 'empty', route: '/checkout', label: 'Checkout empty', heading: 'Checkout', steps: [], checkpoint: [], edgeState: 'empty' },
  { id: 'broken', route: '/', label: 'Broken', heading: 'Home', steps: [step('Nope')], checkpoint: [{ role: 'dialog', label: 'Nope' }] },
].map((frame, index) => ({ ...frame, checkpointVersion: 2, image: 'frame-' + (index + 1) + '-desktop.webp' }))

// Layers opens on a folded flow overview: drill into the flow that holds a row before clicking it.
async function openLayerFlow(page, flowKey) {
  const flow = page.locator('[aria-roledescription="flow"][data-outline-key="flow:' + flowKey + '"]')
  if (await flow.getAttribute('aria-expanded') !== 'true') await flow.locator(':scope > .workspace-layer-line .workspace-layer-caret').click()
}

async function prepareCanvas(browser, canvas) {
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', frames, connections: [], viewport: { width: 900, height: 600 } }))
  const painter = await browser.newPage({ viewport: { width: 900, height: 600 } })
  for (const [index, frame] of frames.entries()) {
    await painter.setContent(`<body style="margin:0;background:hsl(${index * 70} 60% 85%);font:40px sans-serif"><h1>${frame.label} photo</h1></body>`)
    await writeFile(join(canvas, frame.image), await painter.screenshot())
  }
  await painter.close()
  const manifest = async (name, steps) => {
    const file = join(canvas, '..', name + '.json')
    await writeFile(file, JSON.stringify({ section: name === 'audit' ? 'Audit' : 'Second look', steps }))
    await canvasCli('gather', canvas, name, 'checkout', file)
  }
  await manifest('audit', ['home', 'menu', 'empty', 'broken'].map(key => ({ key, frameId: key })))
  await manifest('second', [{ key: 'home', frameId: 'home', label: 'Home again', marks: [{ rect: [0.05, 0.05, 0.4, 0.3], comment: 'Suggested: check this heading' }] }])
  // That box was drawn on an older photo: it must stay visible and say so.
  const marksFile = join(canvas, 'variants/second/steps/home/marks.json')
  const marks = JSON.parse(await readFile(marksFile, 'utf8'))
  marks.marks[0].snapshotDigest = '0'.repeat(64)
  await writeFile(marksFile, JSON.stringify(marks))
  // A step whose screen was removed from the map by a later capture.
  const record = JSON.parse(await readFile(join(canvas, 'variants/audit/frame.json'), 'utf8'))
  record.steps.push({ key: 'ghost', label: 'Ghost', route: '/', sourceFrame: 'frame-404' })
  await mkdir(join(canvas, 'variants/audit/steps/ghost'))
  await writeFile(join(canvas, 'variants/audit/frame.json'), JSON.stringify(record))
}

async function openPage(t, browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1800, height: 1100 } })
  page.setDefaultTimeout(10000)
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      return attach.call(this, this.id === 'localhost-inspector' ? { ...options, mode: 'open' } : options)
    }
  })
  page.on('pageerror', error => t.diagnostic('page error: ' + error.message))
  // Every request stays on the one canvas origin: no preview server is started.
  const foreign = new Set()
  page.on('request', request => {
    const url = new URL(request.url())
    if (/^(https?|wss?):$/.test(url.protocol) && url.origin !== origin) foreign.add(url.origin)
  })
  return { page, foreign }
}

const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))

async function boxesMatch(page, variant) {
  await settle(page)
  const [app, photo] = await Promise.all([page.locator('#app-preview').boundingBox(),
    page.locator(`.gathered-frame[data-variant="${variant}"] .gathered-photo`).boundingBox()])
  for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(app[key] - photo[key]) < 3, `#app-preview ${key} ${app[key]} sits on ${variant} ${photo[key]}`)
}

async function core({ page, foreign, base, origin, canvas }) {
  const card = id => page.locator(`.gathered-frame[data-variant="${id}"]`)
  const statusOf = id => card(id).locator('.gathered-status')
  const live = page.frameLocator('#app-preview')
  const dock = page.locator('#localhost-inspector-dock')
  const journal = async () => {
    const response = await fetch(base + 'workspace-inspector', { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'load', route: '/' }) })
    return (await response.json()).value.edits
  }
  const trail = async () => (await readFile(join(canvas, 'review-marks.jsonl'), 'utf8').catch(() => ''))
    .split('\n').filter(Boolean).map(line => JSON.parse(line))
  const atSize = px => page.waitForFunction(px => {
    const doc = document.querySelector('#app-preview').contentDocument
    return doc.defaultView.getComputedStyle(doc.querySelector('h1')).fontSize === px
  }, px)
  const layer = async key => {
    const row = page.locator(`[data-outline-key="${key}"] > .workspace-layer-line`)
    await openLayerFlow(page, key === 'frame:home' ? '/' : '/checkout')
    if (!await row.isVisible()) await page.locator('[data-outline-key^="section:"][aria-expanded="false"] > .workspace-layer-line').first().click()
    await row.click()
  }

  await page.goto(base + '#context=1&frame=checkout&page=%2Fcheckout&view=canvas')
  await page.locator('body[data-workspace-ready][data-expanded]').waitFor()
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await card('audit~home').waitFor()
  assert.equal(await statusOf('audit~home').textContent(), status.live)
  assert.equal(await statusOf('audit~menu').textContent(), status.live)
  assert.equal(await statusOf('audit~empty').textContent(), status.photo)
  assert.equal(await statusOf('audit~ghost').textContent(), status.missing)
  assert.match(await card('audit~home').locator('img').getAttribute('src'), /^\.\/frame-1-desktop\.webp\?v=[0-9a-f]{64}$/)

  // 1. A plain open wakes the real app over the gathered card; clicks stay blocked.
  await layer('variant:audit~home')
  await page.locator('body[data-live-step]').waitFor()
  await card('audit~home').and(page.locator('[data-live]')).waitFor()
  await live.getByRole('heading', { name: 'Home' }).waitFor()
  await boxesMatch(page, 'audit~home')
  assert.equal(await page.locator('.flow-frame[data-frame="home"] img').evaluate(node => getComputedStyle(node).visibility), 'visible',
    'the source map card keeps its photo while its screen is live elsewhere')
  await live.getByRole('button', { name: 'Options' }).click()
  await settle(page)
  assert.equal(await live.locator('[role=menu]').isHidden(), true, 'a regular click never presses app buttons')
  assert.ok((await trail()).some(event => event.action === 'focus' && event.variantId === 'audit~home'))

  // Command-click picks the exact element; one edit and Undo use the real journal.
  await live.getByRole('heading', { name: 'Home' }).click({ modifiers: ['Meta'] })
  const size = dock.getByRole('spinbutton', { name: 'Font size', exact: true })
  await size.fill('28')
  await size.press('Enter')
  await atSize('28px')
  assert.equal((await journal()).length, 1)
  const picked = (await trail()).filter(event => event.action === 'select_element' && event.variantId === 'audit~home')
  assert.equal(picked.at(-1)?.element.tag, 'h1')

  // 3. Right after the edit, Command-click the photo of the menu state of the same
  // route: it reopens there (the menu is reached by its mapped click) and picks h1.
  const menuPhoto = await card('audit~menu').locator('.gathered-photo').boundingBox()
  assert.ok(menuPhoto.x >= 0 && menuPhoto.x + menuPhoto.width * .2 <= 1800 && menuPhoto.y >= 0, 'menu card is on screen')
  await page.keyboard.down('Meta')
  await page.mouse.click(menuPhoto.x + menuPhoto.width * 100 / 900, menuPhoto.y + menuPhoto.height * 30 / 600)
  await page.keyboard.up('Meta')
  await card('audit~menu').and(page.locator('[data-live]')).waitFor()
  await live.getByRole('menuitem', { name: 'Details' }).waitFor()
  assert.equal(await card('audit~home').getAttribute('data-live'), null)
  await boxesMatch(page, 'audit~menu')
  // The edit stays in the real journal, scoped to the state it was made in.
  assert.equal((await journal()).length, 1)
  for (let i = 0; i < 40 && !(await trail()).some(event => event.action === 'select_element' && event.variantId === 'audit~menu'); i++) await page.waitForTimeout(100)
  assert.equal((await trail()).filter(event => event.action === 'select_element' && event.variantId === 'audit~menu').at(-1)?.element.tag, 'h1')
  // Switching straight back reopens the edited state with its edit, then Undo.
  await card('audit~home').locator(':scope > button').click()
  await card('audit~home').and(page.locator('[data-live]')).waitFor()
  await boxesMatch(page, 'audit~home')
  await atSize('28px')
  await dock.locator('#edits-tab').click()
  await dock.getByRole('button', { name: 'Undo last preview', exact: true }).click()
  await atSize('20px')
  assert.equal((await journal()).length, 0)

  // 2. The original map card takes the live app back with no blank card left
  // behind; another gathered card of the same screen takes it at once.
  await layer('frame:home')
  await page.locator('body:not([data-live-step])').waitFor()
  await live.getByRole('heading', { name: 'Home' }).waitFor()
  await settle(page)
  const [app, source] = await Promise.all([page.locator('#app-preview').boundingBox(), page.locator('.flow-frame[data-frame="home"] img').boundingBox()])
  assert.ok(Math.abs(app.x - source.x) < 3 && Math.abs(app.y - source.y) < 3, 'live app sits on the map card')
  for (const id of ['audit~home', 'audit~menu']) assert.equal(await card(id).locator('.gathered-photo').isVisible(), true)
  await layer('variant:second~home')
  await card('second~home').and(page.locator('[data-live]')).waitFor()
  await boxesMatch(page, 'second~home')
  await layer('variant:audit~home')
  await card('audit~home').and(page.locator('[data-live]')).waitFor()
  await boxesMatch(page, 'audit~home')
  assert.equal(await card('second~home').getAttribute('data-live'), null)

  // Hover over another map screen never pulls the live app off the card.
  const checkout = await page.locator('.flow-frame[data-frame="checkout"] img').boundingBox()
  await page.mouse.move(checkout.x + checkout.width / 2, checkout.y + checkout.height / 2)
  await page.waitForTimeout(800)
  await card('audit~home').and(page.locator('[data-live]')).waitFor({ timeout: 100 })
  // Pan: the live app follows its card.
  await page.mouse.move(900, 1050)
  await page.mouse.wheel(120, 80)
  await page.waitForTimeout(300)
  await boxesMatch(page, 'audit~home')
  // A drawing tool returns the card to its photo.
  await page.getByRole('button', { name: 'Draw rectangle' }).click()
  await page.locator('body:not([data-live-step])').waitFor()
  assert.equal(await card('audit~home').locator('.gathered-photo').isVisible(), true)
  await page.getByRole('button', { name: 'Draw rectangle' }).click()
  if (await page.locator('#viewport[data-sketch-tool]').count()) await page.keyboard.press('Escape')
  await page.locator('#viewport:not([data-sketch-tool])').waitFor()

  // 5. Screens that cannot open live stay on their photo with a message.
  await layer('variant:audit~broken')
  await statusOf('audit~broken').filter({ hasText: status.failed }).waitFor({ timeout: 20000 })
  assert.equal(await card('audit~broken').getAttribute('data-live'), null)
  assert.equal(await card('audit~broken').locator('.gathered-photo').isVisible(), true)
  for (const [id, text] of [['audit~empty', status.photo], ['audit~ghost', status.missing]]) {
    await layer('variant:' + id)
    await settle(page)
    assert.equal(await card(id).getAttribute('data-live'), null)
    assert.equal(await statusOf(id).textContent(), text)
  }

  // 4. Section focus: cold Command-click from the Feedback tab switches to
  // Design and keeps the live app visible on its gathered card; Grid returns to photo.
  await page.getByRole('button', { name: 'Focus Audit on canvas' }).first().dispatchEvent('click')
  await page.locator('body[data-variant-focus]').waitFor()
  await dock.locator('#feedback-tab[aria-selected="true"]').waitFor()
  const focusPhoto = await card('audit~home').locator('.gathered-photo').boundingBox()
  await page.keyboard.down('Meta')
  await page.mouse.click(focusPhoto.x + focusPhoto.width * 100 / 900, focusPhoto.y + focusPhoto.height * 30 / 600)
  await page.keyboard.up('Meta')
  await card('audit~home').and(page.locator('[data-live]')).waitFor()
  assert.equal(await page.locator('#app-preview').isVisible(), true)
  await boxesMatch(page, 'audit~home')
  await dock.locator('#design-tab[aria-selected="true"]').waitFor()
  for (let i = 0; i < 40 && (await trail()).filter(event => event.action === 'select_element' && event.variantId === 'audit~home').length < 2; i++) await page.waitForTimeout(100)
  assert.equal((await trail()).filter(event => event.action === 'select_element' && event.variantId === 'audit~home').length, 2)
  await page.getByRole('radio', { name: 'Grid' }).or(page.getByRole('button', { name: 'Grid' })).first().click()
  await page.locator('body:not([data-live-step])').waitFor()
  await page.locator('body[data-variant-review]').waitFor()
  // Switching to another section from the sidebar preserves Grid view instead of snapping back to Canvas.
  await page.locator('#workspace-sidebar [data-review-section]').filter({ hasText: 'Second look' }).first().click()
  await page.locator('body[data-variant-review]').waitFor()
  await page.locator('.variant-review-card[data-variant-id="second~home"]').waitFor()
  await page.locator('#workspace-sidebar [data-review-section]').filter({ hasText: 'Audit' }).first().click()
  await page.locator('body[data-variant-review]').waitFor()
  await page.locator('.variant-review-card[data-variant-id="audit~home"]').waitFor()

  assert.deepEqual([...foreign], [], 'no request left the canvas origin')
  assert.equal(await page.locator('.linked-frame iframe').count(), 0, 'gathered cards add no app documents')
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('iframe')].filter(frame => frame.src && new URL(frame.src).origin !== location.origin).length), 0)
}

// The same screens as the proxy fixture app, served by Vite from source.
const viteApp = `<!doctype html><html><head><title>Gathered app</title></head><body><main>
<h1 style="font-size:20px">Home</h1><p>Guest</p>
<button aria-haspopup="menu">Options</button><div role="menu" aria-label="Options" hidden><span role="menuitem">Details</span></div>
</main><script type="module">
document.querySelector('h1').textContent = location.pathname === '/checkout' ? 'Checkout' : 'Home'
document.querySelector('button').onclick = () => { document.querySelector('[role=menu]').hidden = false }
</script></body></html>`

test('gathered screens move the one live app on a Vite source canvas', { timeout: 180000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-gathered-vite-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'app'), canvas = join(root, 'canvas')
  await mkdir(join(app, '.git'), { recursive: true })
  await writeFile(join(app, 'package.json'), '{"name":"gathered-app","type":"module"}')
  await writeFile(join(app, 'index.html'), viteApp)
  await symlink(join(project, 'node_modules'), join(app, 'node_modules'))
  const browser = await launchBrowser()
  t.after(() => browser.close())
  await prepareCanvas(browser, canvas)
  const port = await freePort()
  const env = { ...process.env, INSPECTOR_NO_AI: '1', INSPECTOR_STATE_DIR: join(root, 'state') }
  const host = spawn(process.execPath, [join(project, 'scripts/flow/serve.mjs'), '--source', app, String(port), canvas], { env, stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = once(host, 'exit')
  t.after(async () => { if (host.exitCode === null) host.kill(); await exited })
  let output = ''
  await new Promise((resolve, reject) => {
    host.stdout.on('data', chunk => { output += chunk; if (output.includes('listening on')) resolve() })
    host.stderr.on('data', chunk => { output += chunk })
    exited.then(([code]) => reject(Error('serve.mjs exited ' + code + ': ' + output)))
  })
  const origin = 'http://127.0.0.1:' + port
  const { page, foreign } = await openPage(t, browser, origin)
  await core({ page, foreign, base: origin + '/__inspector-flow/', origin, canvas })

  // Waking a gathered card keeps its highlight boxes visible above #app-preview,
  // and clicking a Feedback chip or canvas mark keeps/wakes the live screen while syncing Feedback.
  await page.getByRole('radio', { name: 'Canvas' }).or(page.getByRole('button', { name: 'Canvas' })).first().click()
  await page.locator('body[data-variant-focus]:not([data-variant-review])').waitFor()
  const auditBox = await page.locator('[data-variant="audit~home"]').boundingBox()
  await page.keyboard.press('r')
  await page.mouse.move(auditBox.x + auditBox.width * 0.2, auditBox.y + auditBox.height * 0.25)
  await page.mouse.down()
  await page.mouse.move(auditBox.x + auditBox.width * 0.5, auditBox.y + auditBox.height * 0.5)
  await page.mouse.up()
  await page.locator('[data-variant="audit~home"] .canvas-mark-host .variant-review-box').first().waitFor()
  const chip = page.locator('.vr-feedback-rail .vr-fb-handle').first()
  await chip.waitFor()
  await page.locator('[data-variant="audit~home"] > button').click({ position: { x: 20, y: 20 } })
  await page.locator('[data-variant="audit~home"][data-live]').waitFor()
  await page.locator('#live-step-marks[data-live-variant="audit~home"] .canvas-mark-host .variant-review-box').first().waitFor({ state: 'visible' })
  await chip.click()
  await page.locator('[data-variant="audit~home"][data-live]').waitFor()
  await page.locator('#live-step-marks[data-live-variant="audit~home"] .canvas-mark-host .variant-review-box').first().waitFor({ state: 'visible' })
  await page.getByRole('button', { name: 'Exit section focus' }).or(page.locator('.variant-focus-bar button')).first().click()
  await page.locator('body:not([data-variant-focus])').waitFor()
  const staleBox = page.locator('[data-variant="second~home"] .canvas-mark-host .variant-review-box[data-stale="true"]')
  await staleBox.waitFor({ state: 'visible' })
  assert.match(await staleBox.getAttribute('aria-label'), /Photo changed — check this mark/)
  // Hovering/activating a stale box keeps dashed border while restoring white-on-blue tag contrast.
  await settle(page)
  const staleHoverTag = await page.evaluate(() => {
    const node = document.querySelector('[data-variant="second~home"] .canvas-mark-host .variant-review-box[data-stale="true"]')
    node.setAttribute('data-hover', 'true')
    const tag = node.querySelector('.variant-review-mark-tag')
    const result = {
      connected: node.isConnected,
      color: tag ? getComputedStyle(tag).color : null,
      borderStyle: getComputedStyle(node).borderStyle,
    }
    node.removeAttribute('data-hover')
    return result
  })
  assert.equal(staleHoverTag.color, 'rgb(255, 255, 255)')
  assert.equal(staleHoverTag.borderStyle, 'dashed')
  // Clicking a mark on another section switches Feedback to that section, highlights its comment, and wakes the live screen.
  await page.locator('#zoom-preset').selectOption('fit')
  await staleBox.click()
  await page.locator('.vr-feedback-rail .vr-fb-msg[data-active="true"]', { hasText: 'Suggested: check this heading' }).waitFor({ state: 'visible' })
  await page.locator('[data-variant="second~home"][data-live]').waitFor()
  await page.locator('#live-step-marks[data-live-variant="second~home"] .canvas-mark-host .variant-review-box[data-stale="true"]').waitFor({ state: 'visible' })

  // P2 #3 rollback: when the map is in Phone mode and a fast-reuse open fails
  // while sitting on a gathered card, rollback restores the gathered card's desktop size.
  const openLayer = async key => {
    const row = page.locator(`#workspace-sidebar [data-outline-key="${key}"]`).first()
    await openLayerFlow(page, key === 'frame:home' ? '/' : '/checkout')
    await row.waitFor()
    await row.click()
  }
  const viewTrigger = page.getByRole('button', { name: 'Canvas view settings' })
  const chooseView = async name => {
    await viewTrigger.click()
    await page.getByRole('menuitemradio', { name }).click()
    await page.locator('#frame-view-toggle[aria-disabled="false"]').waitFor()
  }
  await openLayer('frame:home')
  await page.locator('body:not([data-live-step])').waitFor()
  await chooseView(/Phone/)
  await openLayer('variant:audit~home')
  await page.locator('[data-variant="audit~home"][data-live]').waitFor()
  await boxesMatch(page, 'audit~home')
  await openLayer('variant:audit~broken')
  await page.locator('.gathered-frame[data-variant="audit~broken"] .gathered-status').filter({ hasText: status.failed }).waitFor({ timeout: 20000 })
  await page.locator('[data-variant="audit~home"][data-live]').waitFor()
  await boxesMatch(page, 'audit~home')
  await openLayer('frame:home')
  await page.locator('body:not([data-live-step])').waitFor()
  await chooseView(/Desktop/)

  // P1 + P2 #2: Slow full-page loads must survive mid-load clicks across two
  // cards of the same screen (both orders) and mid-load section collapse.
  // Force full-page iframe preparation by making SPA reuse miss twice on /checkout <-> /.
  await openLayer('frame:checkout')
  await page.frameLocator('#app-preview').getByRole('heading', { name: 'Checkout' }).waitFor()
  await openLayer('frame:home')
  await page.frameLocator('#app-preview').getByRole('heading', { name: 'Home' }).waitFor()
  await openLayer('frame:checkout')
  await page.frameLocator('#app-preview').getByRole('heading', { name: 'Checkout' }).waitFor()

  let slowHome = true
  await page.route(url => url.origin === origin && url.pathname === '/', async route => {
    if (slowHome && route.request().resourceType() === 'document') await new Promise(r => setTimeout(r, 700))
    await route.continue()
  })
  // Order 1: gathered card A -> gathered card B while still loading.
  await openLayer('variant:audit~home')
  await page.waitForTimeout(150)
  await openLayer('variant:second~home')
  await page.locator('[data-variant="second~home"][data-live]').waitFor({ timeout: 15000 })
  await page.waitForTimeout(900)
  assert.equal(await page.locator('#app-preview').count(), 1, '#app-preview survives gathered->gathered mid-load race')
  assert.equal(await page.locator('[data-variant="second~home"]').getAttribute('data-live'), '')

  // Order 2: gathered card A -> original map card while still loading.
  await openLayer('frame:checkout')
  await page.frameLocator('#app-preview').getByRole('heading', { name: 'Checkout' }).waitFor()
  await openLayer('variant:audit~home')
  await page.waitForTimeout(150)
  await openLayer('frame:home')
  await page.frameLocator('#app-preview').getByRole('heading', { name: 'Home' }).waitFor({ timeout: 15000 })
  await page.waitForTimeout(900)
  assert.equal(await page.locator('#app-preview').count(), 1, '#app-preview survives gathered->map mid-load race')
  assert.equal(await page.locator('body').getAttribute('data-live-step'), null)

  // Follow-up activation still succeeds cleanly after both races.
  await openLayer('variant:audit~menu')
  await page.locator('[data-variant="audit~menu"][data-live]').waitFor({ timeout: 15000 })
  await page.frameLocator('#app-preview').getByRole('menuitem', { name: 'Details' }).waitFor()

  // P2 #2: Collapsing a section while one of its row-2 cards is loading keeps liveStep off.
  const row2Manifest = join(root, 'row2.json')
  await writeFile(row2Manifest, JSON.stringify({
    section: 'CollapseRace',
    steps: [
      { key: 's1', frameId: 'checkout', label: 'S1' },
      { key: 's2', frameId: 'checkout', label: 'S2' },
      { key: 's3', frameId: 'checkout', label: 'S3' },
      { key: 's4', frameId: 'home', label: 'S4 Home' },
    ],
  }))
  await exec(process.execPath, [join(project, 'scripts/flow/canvas.mjs'), 'gather', canvas, 'crace', 'checkout', row2Manifest])
  await page.locator('[data-variant="crace~s4"]').waitFor({ timeout: 10000 })
  await openLayer('frame:checkout')
  await page.frameLocator('#app-preview').getByRole('heading', { name: 'Checkout' }).waitFor()
  await openLayer('variant:crace~s4')
  await page.waitForTimeout(150)
  await page.locator('.variant-section[aria-label="CollapseRace"] .section-disclosure').dispatchEvent('click')
  await page.waitForTimeout(1200)
  assert.equal(await page.locator('#app-preview').count(), 1)
  assert.equal(await page.locator('[data-variant="crace~s4"]').isHidden(), true)
  assert.equal(await page.locator('body').getAttribute('data-live-step'), null)
  slowHome = false
})

test('gathered screens move the one live app on Proxy-Canvas', { timeout: 180000 }, async t => {
  const { root, origin, create, open } = await fixture(t)
  const { repo } = await create('gathered')
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const canvas = join(root, 'canvas')
  await prepareCanvas(browser, canvas)
  await open(repo, ['--approve-commands', '--canvas', canvas])
  const { page, foreign } = await openPage(t, browser, origin)
  await core({ page, foreign, base: origin + '/__inspector-flow/', origin, canvas })
})
