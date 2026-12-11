import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { recaptureFrame } from '../../scripts/flow/recapture-frame.mjs'

test('a mapped desktop photo survives projection into the sheet and opens its live source frame', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-photos-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'app'), canvas = join(root, 'canvas')
  const ui = join(app, 'src/components/ui')
  await mkdir(ui, { recursive: true })
  await writeFile(join(app, 'package.json'), '{}')
  const elements = {
    Badge: '<div data-slot="verified-badge">Badge</div>',
    Tag: '<button>Tag</button>',
    Pill: '<button>Pill</button>',
    HiddenMenu: '<dialog data-slot="hidden-menu">Menu</dialog>',
    Wrapper: '<div data-slot="wrapper"><span>Child</span></div>',
    Left: '<div data-slot="shared">Left</div>',
    Right: '<div data-slot="shared">Right</div>',
    Covered: '<button data-slot="covered">Under overlay</button>',
    Empty: '<div data-slot="empty" />',
    Giant: '<div data-slot="giant">Too large</div>',
  }
  for (const [name, jsx] of Object.entries(elements)) {
    await writeFile(join(ui, name + '.jsx'), 'export function ' + name + '() { return ' + jsx + ' }')
  }
  const names = Object.keys(elements)
  await writeFile(join(app, 'App.jsx'), names.map(name => 'import { ' + name + " } from './src/components/ui/" + name + "'").join('\n') +
    '\nexport function App() { return <>' + names.map(name => '<' + name + '/>').join('') + '</> }')
  const html = `<!doctype html><style>
    [data-slot=verified-badge]{margin-top:960px;width:120px;height:36px;background:rgb(16,140,64)}
    [data-slot=wrapper],[data-slot=shared]{width:100px} [data-slot=giant]{width:1200px} [data-slot=empty]{width:40px;height:40px;background:white}
    </style><main><h1>Home</h1><a href="/gallery">Gallery</a><section hidden>
    <button data-inspector-instance="tag-1" data-inspector-source='["src/components/ui/Tag.jsx","Tag"]'>Tag</button>
    <div style="position:relative;width:fit-content"><button data-slot="covered">Under overlay</button>
    <span style="position:absolute;inset:0;background:white;pointer-events:none"></span></div>
    <button id="pill">Pill</button><div data-slot="empty"></div>
    <dialog data-slot="hidden-menu">Menu</dialog><div data-slot="wrapper"><span>Child</span></div>
    <div data-slot="shared">Cannot attribute this</div><div data-slot="giant">Too large</div>
    <div data-slot="verified-badge">Badge</div></section></main><script>
    const pill = document.getElementById('pill')
    const owner = { type: function Pill() {} }
    owner.child = pill.__reactFiber$fixture = { stateNode: pill, return: owner, _debugOwner: owner,
      _debugSource: { fileName: 'src/components/ui/Pill.jsx', lineNumber: 1 } }
    if(location.pathname==='/gallery'){document.querySelector('section').hidden=false;document.querySelector('h1').textContent='Gallery'}
    </script>`
  await writeFile(join(app, 'index.html'), html)
  const server = createServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(html))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  await promisify(execFile)(process.execPath, ['scripts/flow/map.mjs', app, origin, canvas, '--routes', '/,/gallery'])
  const json = async file => JSON.parse(await readFile(join(canvas, file), 'utf8'))
  const map = await json('map.json'), gallery = map.frames.find(frame => frame.route === '/gallery')
  const photos = await json('component-previews.json')
  assert.deepEqual(photos.map(p => p.componentName).sort(), ['Badge', 'Pill', 'Tag'])
  const badge = photos.find(p => p.componentName === 'Badge')
  const bytes = await readFile(join(canvas, 'component-previews', badge.image))
  assert.equal(badge.image, createHash('sha256').update(bytes).digest('hex') + '.webp')
  assert.deepEqual([badge.width, badge.height, badge.frameId, badge.frameLabel, badge.route, badge.source],
    [120, 36, gallery.id, 'Gallery', '/gallery', 'src/components/ui/Badge.jsx'])
  assert.equal((await readdir(join(canvas, 'component-previews'))).length, 3)

  // Exercise the real desktop recapture and reopen its manifest from disk.
  const previews = await json('previews.json')
  const before = previews[gallery.id]
  assert.ok(before.phone.fixed && before.tablet.fixed && before.desktop.hug && before.desktop.hugSharp && before.desktop.height)
  before.desktop.fixed = 'previous-fixed.webp'
  before.extra = { retained: true }
  await writeFile(join(canvas, 'previews.json'), JSON.stringify(previews))
  assert.deepEqual(await recaptureFrame({ origin, mapRoot: canvas, frameId: gallery.id }), [gallery.id])
  before.desktop.fixed = gallery.id + '-desktop.webp'
  assert.deepEqual(await json('previews.json'), previews)

  const saved = join(root, 'saved')
  await promisify(execFile)(process.execPath, ['scripts/flow/canvas.mjs', 'init', saved, canvas])
  const reservation = createServer()
  await new Promise(done => reservation.listen(0, '127.0.0.1', done))
  const port = reservation.address().port
  await new Promise(done => reservation.close(done))
  const host = spawn(process.execPath, ['scripts/flow/serve.mjs', app, String(port), saved],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, INSPECTOR_NO_AI: '1' } })
  const exited = once(host, 'exit')
  t.after(async () => { if (host.exitCode === null) host.kill(); await exited })
  await new Promise((resolve, reject) => {
    host.stdout.on('data', chunk => { if (chunk.toString().includes('listening on')) resolve() })
    exited.then(([code]) => reject(Error('Canvas host exited: ' + code)))
  })
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1500, height: 960 } })
  const base = 'http://127.0.0.1:' + port + '/__inspector-flow/'
  await page.goto(base)
  await page.frameLocator('#app-preview').getByRole('heading', { name: 'Home' }).waitFor()
  const sidebar = page.locator('#workspace-sidebar')
  if (!await sidebar.getByRole('button', { name: 'Variables', exact: true }).isVisible()) await page.locator('#inspector-toggle').click()
  await sidebar.getByRole('button', { name: 'Variables', exact: true }).click()
  const sheet = page.locator('#design-system-sheet')
  const card = name => sheet.locator('.ds-frame').filter({ has: page.getByRole('button', { name: 'Open feedback for ' + name, exact: true }) })
  const img = card('Badge').locator('img')
  await img.scrollIntoViewIfNeeded()
  const picture = await img.evaluate(async image => {
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = image.naturalWidth
    canvas.height = image.naturalHeight
    const ctx = canvas.getContext('2d')
    ctx.drawImage(image, 0, 0)
    return [image.loading, image.naturalWidth, image.naturalHeight, image.offsetWidth, ...ctx.getImageData(210, 58, 1, 1).data]
  })
  assert.deepEqual(picture.slice(0, 4), ['lazy', 240, 72, 120])
  assert.ok(picture[4] < 24 && picture[5] > 134 && picture[6] < 72, 'The crop contains the below-fold green badge')
  for (const name of ['HiddenMenu', 'Wrapper', 'Left', 'Right', 'Giant', 'Empty', 'Covered']) {
    assert.equal(await card(name).locator('.ds-provenance').innerText(), 'No preview')
  }
  const imageResponse = await page.request.get(base + 'api/design-system/component-preview/' + badge.image)
  assert.equal(imageResponse.headers()['x-content-type-options'], 'nosniff')
  assert.equal(imageResponse.headers()['content-type'], 'image/webp')
  assert.deepEqual(await imageResponse.body(), bytes)
  await card('Badge').getByRole('button', { name: 'Seen on Gallery' }).click()
  await sheet.waitFor({ state: 'hidden' })
  await page.frameLocator('#app-preview').getByRole('heading', { name: 'Gallery' }).waitFor()
})

test('MUI root-class photos attribute outermost Button, SVG/media/control descendants, and skip ambiguous/layout/vetoed nodes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-mui-photos-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'app'), canvas = join(root, 'canvas')
  await mkdir(join(app, 'src'), { recursive: true })
  await writeFile(join(app, 'package.json'), '{}')
  await writeFile(join(app, 'src/App.jsx'), `import { Button, ButtonBase, Shared, Box, Card, Checkbox, Badge, Alert, Rating } from '@mui/material'
import { Shared as LabShared } from '@mui/lab'
export function App() { return <><Button /><ButtonBase /><Shared /><LabShared /><Box /><Card /><Checkbox /><Badge /><Alert /><Rating /></> }`)
  const html = `<!doctype html><style>
    .MuiButton-root{width:110px;height:36px;background:rgb(24,119,242);color:white;border:0}
    .MuiShared-root{width:100px;height:32px;background:rgb(180,50,50);color:white}
    .MuiBox-root{width:100px;height:32px;background:rgb(20,120,80);color:white}
    .MuiCard-root{width:120px;height:40px;background:rgb(40,40,40);color:white}
    .MuiCheckbox-root{display:inline-flex;width:24px;height:24px}
    .MuiBadge-root{display:inline-flex;position:relative;width:32px;height:32px}
    .MuiBadge-badge{width:16px;height:16px;background:rgb(220,38,38);color:white;border-radius:999px}
    .MuiAlert-root{display:inline-flex;width:40px;height:24px}
    .MuiRating-root{display:inline-flex;width:40px;height:24px}
    </style><main><h1>MUI Home</h1>
    <button class="MuiButtonBase-root MuiButton-root css-1">Save</button>
    <span class="MuiCheckbox-root"><svg width="20" height="20"><rect width="20" height="20" fill="blue"/></svg></span>
    <span class="MuiBadge-root"><span class="MuiBadge-badge">2</span></span>
    <span class="MuiAlert-root"><span style="width:20px;height:20px;background:red;opacity:0">Hidden</span></span>
    <span class="MuiRating-root"><svg width="20" height="20"></svg></span>
    <div class="MuiShared-root">Ambiguous</div>
    <div class="MuiBox-root">Painted layout box</div>
    <div data-slot="unregistered" class="MuiCard-root">Slot vetoes MUI fallback</div>
    </main>`
  await writeFile(join(app, 'index.html'), html)
  const server = createServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(html))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  await promisify(execFile)(process.execPath, ['scripts/flow/map.mjs', app, origin, canvas, '--routes', '/'])
  const photos = JSON.parse(await readFile(join(canvas, 'component-previews.json'), 'utf8'))
  assert.deepEqual(photos.map(p => [p.source, p.componentName]).sort((a, b) => a[1].localeCompare(b[1])),
    [['@mui/material', 'Badge'], ['@mui/material', 'Button'], ['@mui/material', 'Checkbox']])
})
