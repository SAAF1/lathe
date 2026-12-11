import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { freePort } from './fixtures/proxy-project.mjs'

const project = fileURLToPath(new URL('../../', import.meta.url))
const exec = promisify(execFile)

// Package components resolve by their MUI root class, so the Vite canvas keeps them as in-app photos.
const page = (cardText = 'Card body') => `<!doctype html><html><head><title>Dashboard - Minimal UI Overview</title><style>
  body { margin: 0; font: 14px/20px sans-serif; } main { padding: 24px; }
  .row { display: flex; align-items: center; gap: 6px; margin-top: 16px; }
  .MuiButton-root { height: 36px; padding: 0 16px; border: 0; background: rgb(24, 119, 242); color: white; }
  .MuiChip-root { display: inline-flex; align-items: center; height: 32px; padding: 0 12px; border-radius: 16px; background: rgb(230, 230, 240); }
  #chip2 { padding: 0 28px; }
  .MuiCard-root { width: 160px; height: 48px; background: rgb(40, 40, 40); color: white; }
  .MuiToolbar-root { width: 320px; height: 44px; padding: 0 12px; background: rgb(244, 246, 248); display: flex; align-items: center; margin-top: 12px; }
  .MuiModal-root.MuiDrawer-root { position: fixed; inset: 0; }
  .MuiModal-root > .MuiDrawer-paper { position: fixed; top: 0; right: 0; width: 280px; height: 900px; background: white; }
  </style></head><body><main><h1>Dashboard - Minimal UI Overview</h1><button id="filters">Filters</button>
  <img alt="slow" width="1" height="1" src="/slow.gif">
  <div class="row"><button class="MuiButtonBase-root MuiButton-root">Save</button>
  <span class="MuiChip-root" id="chip1">Beta</span>
  <span class="MuiChip-root" id="chip2"><span class="MuiChip-label" id="chip2-label">Featured chip label</span></span>
  <div class="MuiCard-root">${cardText}</div></div>
  <div class="MuiToolbar-root">Wide toolbar title bar</div></main><script>
  document.getElementById('filters').onclick = () => {
    if (document.querySelector('.MuiModal-root.MuiDrawer-root')) return
    document.body.insertAdjacentHTML('beforeend', '<div role="presentation" class="MuiDrawer-root MuiModal-root"><div class="MuiPaper-root MuiDrawer-paper"><h2>Filters</h2><p>Category</p></div></div>')
  }
  </script></body></html>`

const settle = target => target.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))

test('a photo card goes live in place, edits through the shared journal and returns honestly', { timeout: 180000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-live-photo-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'app'), mapped = join(root, 'mapped'), canvas = join(root, 'canvas')
  await mkdir(join(app, 'src'), { recursive: true })
  await mkdir(join(app, '.git'))
  await writeFile(join(app, 'package.json'), '{"name":"live-photo-app","type":"module"}')
  await writeFile(join(app, 'src/App.jsx'), "import { Button, Card, Chip, Drawer, Toolbar } from '@mui/material'\n" +
    'export function App() { return <><Button /><Chip /><Card /><Drawer /><Toolbar /></> }')
  await writeFile(join(app, 'index.html'), page())
  await symlink(join(project, 'node_modules'), join(app, 'node_modules'))

  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  await mkdir(join(app, 'public'), { recursive: true })
  await writeFile(join(app, 'public/slow.gif'), gif)
  // Capture with the real mapper, then serve the saved canvas from the Vite canvas host.
  const server = createServer(async (request, response) => {
    if (request.url === '/slow.gif') return response.writeHead(200, { 'content-type': 'image/gif' }).end(gif)
    response.writeHead(200, { 'content-type': 'text/html' }).end(await readFile(join(app, 'index.html')))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise(done => server.close(done)))
  await exec(process.execPath, ['scripts/flow/map.mjs', app, 'http://127.0.0.1:' + server.address().port, mapped, '--routes', '/'], { cwd: project })
  const photos = JSON.parse(await readFile(join(mapped, 'component-previews.json'), 'utf8'))
  const photo = name => photos.find(entry => entry.componentName === name)
  assert.deepEqual(photo('Chip').locator, { matchKind: 'muiClass', key: 'muiClass:{"muiClass":"MuiChip-root"}', index: 1, total: 2,
    textHash: photo('Chip').locator.textHash }, 'The wider second Chip is the photographed instance')
  assert.match(photo('Chip').locator.textHash, /^[0-9a-f]{8}$/)
  assert.ok(!JSON.stringify(photos).includes('Featured chip label'), 'Locators store no raw text')
  assert.equal(photo('Drawer').frameLabel, 'Filters')
  await exec(process.execPath, ['scripts/flow/canvas.mjs', 'init', canvas, mapped], { cwd: project })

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
  const base = 'http://127.0.0.1:' + port + '/__inspector-flow/'
  const map = await (await fetch(base + 'map.json')).json()
  assert.equal(map.livePhotoInspect, true)
  const home = map.frames.find(frame => !frame.steps.length)

  const browser = await launchBrowser()
  t.after(() => browser.close())
  const tab = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  tab.setDefaultTimeout(15000)
  tab.on('pageerror', error => t.diagnostic(error.message))
  await tab.addInitScript(() => {
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      return attach.call(this, this.id === 'localhost-inspector' ? { ...options, mode: 'open' } : options)
    }
  })
  await tab.goto(base)
  const preview = tab.frameLocator('#app-preview')
  await preview.getByRole('heading', { name: 'Dashboard - Minimal UI Overview' }).waitFor()
  const sidebar = tab.locator('#workspace-sidebar')
  if (!await sidebar.getByRole('button', { name: 'Variables', exact: true }).isVisible()) await tab.locator('#inspector-toggle').click()
  await tab.locator('#app-preview[data-inspector-document]').waitFor()
  const dock = tab.locator('#localhost-inspector-dock')
  const appHost = await tab.locator('#localhost-inspector-dock > *').first().elementHandle()

  // 1. Opening the sheet loads no app iframes: photos stay photos until Command-click.
  await sidebar.getByRole('button', { name: 'Variables', exact: true }).click()
  const sheet = tab.locator('#design-system-sheet')
  const card = name => sheet.locator('.ds-frame').filter({ has: tab.getByRole('button', { name: 'Open feedback for ' + name, exact: true }) })
  await card('Chip').locator('.ds-photo img').waitFor()
  await settle(tab)
  const appFrames = () => sheet.locator('iframe').evaluateAll(nodes => nodes.filter(node => !new URL(node.src || 'about:blank', location.href).pathname.startsWith('/__inspector-components/')).length)
  assert.equal(await appFrames(), 0)

  // 2. Command-click the second Chip's photo: it goes live in place and no card moves.
  const rects = () => sheet.locator('.ds-frame').evaluateAll(nodes => nodes.map(node => JSON.stringify(node.getBoundingClientRect())))
  const chipImage = card('Chip').locator('.ds-photo img')
  assert.ok(await card('Chip').evaluate(node => [...node.closest('.ds-board').querySelectorAll('.ds-frame')].indexOf(node)) > 0,
    'Chip is not the first card of its board')
  await chipImage.scrollIntoViewIfNeeded()
  await settle(tab)
  const before = await rects()
  const photoBox = await chipImage.evaluate(node => JSON.stringify([node.offsetWidth, node.offsetHeight]))
  await chipImage.click({ modifiers: ['Meta'] })
  await card('Chip').locator('.ds-photo[data-live]').waitFor()
  assert.equal(await card('Chip').locator('.ds-provenance').textContent(), 'Live in app · ' + home.label)
  assert.equal(await card('Chip').getByRole('button', { name: 'Seen on ' + home.label }).count(), 1)
  assert.equal(await card('Chip').getByRole('button', { name: 'Close live Chip' }).count(), 1)
  await settle(tab)
  assert.deepEqual(await rects(), before, 'Neighboring cards move 0px')
  const wrap = card('Chip').locator('.ds-live-photo')
  assert.equal(await wrap.evaluate(node => JSON.stringify([node.offsetWidth, node.offsetHeight])), photoBox)
  const liveFrame = await (await sheet.locator('.ds-live-iframe').elementHandle()).contentFrame()
  await liveFrame.waitForFunction(() => document.getElementById('chip2'))
  await dock.locator('[data-specimen-inspector]').waitFor()
  await liveFrame.evaluate(() => {
    document.addEventListener('workspace-inspector-selection', event => { window.__selected = event.composedPath()[0]?.id }, true)
  })
  // The activating click lands where it was on the photo: the Chip's label, shown selected in its Layers.
  const tree = sidebar.getByRole('region', { name: 'Chip layers' })
  const selectedLayer = tree.locator('[role=treeitem][data-selection="direct"]')
  await selectedLayer.and(tree.getByRole('treeitem', { name: 'Featured chip label' })).waitFor()
  // The live crop aligns the matched instance with the photo's own box.
  const aligned = await liveFrame.evaluate(() => {
    const frame = window.frameElement, chip = document.getElementById('chip2').getBoundingClientRect()
    const box = frame.getBoundingClientRect(), wrap = frame.closest('.ds-live-photo').getBoundingClientRect()
    const scale = box.width / frame.offsetWidth
    return [box.left + chip.left * scale - wrap.left, box.top + chip.top * scale - wrap.top]
  })
  assert.ok(aligned.every(offset => Math.abs(offset) < 1), 'Chip sits at the photo origin: ' + aligned)
  // A Command-click inside the 16px rim, over the neighboring Chip, still selects the photographed Chip itself.
  const box = await wrap.boundingBox()
  await tab.mouse.move(box.x - 8, box.y + box.height / 2)
  await tab.keyboard.down('Meta')
  await tab.mouse.click(box.x - 8, box.y + box.height / 2)
  await tab.keyboard.up('Meta')
  await liveFrame.waitForFunction(() => window.__selected === 'chip2')
  await selectedLayer.and(tree.getByRole('treeitem', { name: 'Chip', exact: true })).waitFor()

  // 7. The left sidebar shows only the live Chip's real DOM layers; a child row selects in Inspect.
  await tree.getByRole('treeitem', { name: 'Chip', exact: true }).waitFor()
  assert.equal(await tree.getByRole('treeitem').count(), 2)
  assert.equal(await sidebar.getByRole('tree', { name: 'Design system layers' }).isVisible(), false)
  await tree.getByRole('treeitem', { name: 'Featured chip label' }).click()
  await liveFrame.waitForFunction(() => window.__selected === 'chip2-label')
  await sidebar.getByRole('button', { name: '← Back to Design System' }).click()
  await sidebar.getByRole('tree', { name: 'Design system layers' }).waitFor()
  assert.equal(await tree.isVisible(), false)

  // 4. A CSS edit and its Undo apply in place, inside the live card.
  await wrap.click({ modifiers: ['Meta'], position: { x: 4, y: 4 } })
  await liveFrame.waitForFunction(() => window.__selected === 'chip2')
  const radius = () => liveFrame.evaluate(() => getComputedStyle(document.getElementById('chip2')).borderRadius)
  const liveRadius = value => liveFrame.waitForFunction(value => getComputedStyle(document.getElementById('chip2')).borderRadius === value, value)
  const corner = dock.getByRole('textbox', { name: 'Corner radius', exact: true })
  await corner.fill('4')
  await corner.press('Enter')
  await liveRadius('4px')
  await dock.locator('#edits-tab').click()
  await dock.getByRole('button', { name: 'Undo last preview', exact: true }).click()
  await liveRadius('16px')
  await dock.locator('#design-tab').click()
  await corner.fill('6')
  await corner.press('Enter')
  await liveRadius('6px')
  assert.equal(await radius(), '6px')

  // Wide photo with long frame label must not wrap Seen on or shift any card, and a slow image must not close live.
  await tab.route('**/slow.gif', async route => {
    await new Promise(done => setTimeout(done, 900))
    await route.fulfill({ status: 200, contentType: 'image/gif', body: gif })
  })
  const toolbarImage = card('Toolbar').locator('.ds-photo img')
  await toolbarImage.scrollIntoViewIfNeeded()
  await settle(tab)
  const beforeToolbar = await rects()
  await toolbarImage.click({ modifiers: ['Meta'] })
  await card('Toolbar').locator('.ds-photo[data-live]').waitFor()
  await settle(tab)
  assert.deepEqual(await rects(), beforeToolbar, 'Wide photo card with long label moves 0px on activation')
  await tab.waitForTimeout(1100)
  assert.equal(await card('Toolbar').locator('.ds-photo[data-live]').count(), 1, 'Slow image finishing after activation does not close live card')
  await tab.unroute('**/slow.gif')

  // 3 + 5. The modal Drawer replays its Filters step; opening it unloads the previous card, and tall (>256px) photos scale to fit height.
  const drawerImage = card('Drawer').locator('.ds-photo img')
  await drawerImage.scrollIntoViewIfNeeded()
  await drawerImage.click({ modifiers: ['Meta'] })
  await card('Drawer').locator('.ds-photo[data-live]').waitFor()
  assert.equal(await sheet.locator('.ds-live-iframe').count(), 1, 'At most one live photo iframe')
  assert.equal(await card('Chip').locator('.ds-provenance').textContent(), 'Edited since photo')
  assert.equal(await card('Chip').locator('.ds-photo img').isVisible(), true)
  const drawerScale = await card('Drawer').locator('.ds-live-iframe').evaluate(node => node.getBoundingClientRect().width / node.offsetWidth)
  assert.ok(drawerScale < 0.75, 'Tall 512px Drawer scales down to fit the 256px max photo height (got ' + drawerScale + ')')
  const drawerFrame = await (await sheet.locator('.ds-live-iframe').elementHandle()).contentFrame()
  assert.equal(await drawerFrame.locator('.MuiDrawer-paper h2').textContent(), 'Filters')
  await drawerFrame.evaluate(() => { window.__kept = true })
  // The Button card can sit under the sidebar on the canvas; its title button is activated directly.
  await card('Button').getByRole('button', { name: 'Open feedback for Button', exact: true }).evaluate(node => node.click())
  await card('Button').and(sheet.locator('[data-selected]')).waitFor()
  await card('Drawer').locator('.ds-photo[data-live]').waitFor()
  assert.equal(await drawerFrame.evaluate(() => window.__kept), true, 'The live Drawer survives a re-render without reloading')
  assert.equal(await card('Drawer').locator('.ds-provenance').textContent(), 'Live in app · Filters')

  // Leaving the sheet restores the app Inspector; File view shows the saved edit and saves a new one.
  await sidebar.getByRole('button', { name: 'File', exact: true }).click()
  await sheet.waitFor({ state: 'hidden' })
  assert.equal(await sheet.locator('.ds-live-iframe').count(), 0)
  assert.ok(await appHost.evaluate(node => node.isConnected && node.parentElement?.id === 'localhost-inspector-dock'))
  const mainRadius = value => tab.waitForFunction(value => {
    const doc = document.querySelector('#app-preview').contentDocument
    return doc.defaultView.getComputedStyle(doc.getElementById('chip2')).borderRadius === value
  }, value)
  await mainRadius('6px')
  await preview.locator('#chip2').click({ modifiers: ['Meta'], position: { x: 4, y: 16 } })
  await corner.fill('10')
  await corner.press('Enter')
  await mainRadius('10px')
  await settle(tab)
  assert.doesNotMatch(await dock.locator('#status').innerText(), /another tab/)
  const journal = await tab.evaluate(async () => (await fetch('/__inspector-flow/workspace-inspector', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'load', route: '/' }) })).json())
  assert.ok(journal.value.edits.some(edit => edit.requested === '10px'), 'File view saved after the live card')

  // 6. After the app changes, Command-click keeps the photo and says so.
  await writeFile(join(app, 'index.html'), page('Card body, renamed'))
  const reloaded = tab.waitForResponse(response => new URL(response.url()).pathname.endsWith('/api/design-system'))
  await sidebar.getByRole('button', { name: 'Variables', exact: true }).click()
  await reloaded
  await settle(tab)
  await sidebar.getByRole('treeitem', { name: 'Overlays & Containers', exact: true }).click()
  await settle(tab)
  const cardImage = card('Card').locator('.ds-photo img')
  await cardImage.click({ modifiers: ['Meta'] })
  await card('Card').getByRole('status').filter({ hasText: 'Changed since its photo' }).waitFor()
  assert.equal(await cardImage.isVisible(), true)
  assert.equal(await sheet.locator('.ds-live-iframe').count(), 0)
  assert.equal(await card('Card').locator('.ds-provenance').textContent(), 'In-app photo')
})
