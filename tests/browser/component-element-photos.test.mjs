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
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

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
    TextWrapper: '<div data-slot="text-wrapper"><span>Visible text</span></div>',
    WideTable: '<div data-slot="wide-table">Wide desktop table</div>',
    HiddenMenu: '<dialog data-slot="hidden-menu">Menu</dialog>',
    HiddenWrapper: '<div data-slot="hidden-wrapper"><span style={{opacity:0}}>Hidden</span></div>',
    Left: '<div data-slot="shared">Left</div>',
    Right: '<div data-slot="shared">Right</div>',
    Covered: '<button data-slot="covered">Under overlay</button>',
    Empty: '<div data-slot="empty" />',
    Giant: '<div data-slot="giant">Too tall</div>',
  }
  for (const [name, jsx] of Object.entries(elements)) {
    await writeFile(join(ui, name + '.jsx'), 'export function ' + name + '() { return ' + jsx + ' }')
  }
  const names = Object.keys(elements)
  await writeFile(join(app, 'App.jsx'), names.map(name => 'import { ' + name + " } from './src/components/ui/" + name + "'").join('\n') +
    '\nexport function App() { return <>' + names.map(name => '<' + name + '/>').join('') + '</> }')
  const html = `<!doctype html><style>
    [data-slot=verified-badge]{margin-top:380px;width:120px;height:36px;background:rgb(16,140,64)}
    [data-slot=text-wrapper],[data-slot=hidden-wrapper],[data-slot=shared]{width:100px}
    [data-slot=wide-table]{width:1060px;height:80px;background:rgb(245,245,245)}
    [data-slot=giant]{width:1200px;height:540px;background:rgb(240,240,240)} [data-slot=empty]{width:40px;height:40px;background:white}
    </style><main><h1>Home</h1><a href="/gallery">Gallery</a><section hidden>
    <button data-inspector-instance="tag-1" data-inspector-source='["src/components/ui/Tag.jsx","Tag"]'>Tag</button>
    <div style="position:relative;width:fit-content"><button data-slot="covered">Under overlay</button>
    <span style="position:absolute;inset:0;background:white;pointer-events:none"></span></div>
    <button id="pill">Pill</button><div data-slot="empty"></div>
    <dialog data-slot="hidden-menu">Menu</dialog>
    <div data-slot="text-wrapper"><span>Visible text</span></div>
    <div data-slot="hidden-wrapper"><span style="opacity:0">Hidden</span></div>
    <div data-slot="wide-table">Wide desktop table</div>
    <div data-slot="shared">Cannot attribute this</div><div data-slot="giant">Too tall</div>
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
  assert.deepEqual(photos.map(p => p.componentName).sort(), ['Badge', 'Pill', 'Tag', 'TextWrapper', 'WideTable'])
  const badge = photos.find(p => p.componentName === 'Badge')
  const bytes = await readFile(join(canvas, 'component-previews', badge.image))
  assert.equal(badge.image, createHash('sha256').update(bytes).digest('hex') + '.webp')
  assert.deepEqual([badge.width, badge.height, badge.frameId, badge.frameLabel, badge.route, badge.source],
    [120, 36, gallery.id, 'Gallery', '/gallery', 'src/components/ui/Badge.jsx'])
  assert.equal((await readdir(join(canvas, 'component-previews'))).length, 5)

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
  assert.ok(await card('WideTable').locator('img').count() === 1, 'Wide desktop table photo survives projection into the sheet')
  for (const name of ['HiddenMenu', 'HiddenWrapper', 'Left', 'Right', 'Giant', 'Empty', 'Covered']) {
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
  await mkdir(join(app, 'src/BarrelCard'), { recursive: true })
  await writeFile(join(app, 'src/WidgetCard.jsx'), 'export function WidgetCard() { return <div /> }')
  await writeFile(join(app, 'src/SplitPair.jsx'), 'export function SplitPair() { return <><div /><div /></> }')
  await writeFile(join(app, 'src/AuthProvider.jsx'), 'export function AuthProvider({ children }) { return children }')
  await writeFile(join(app, 'src/BarrelCard/BarrelCard.jsx'), 'export function BarrelCard() { return <div /> }')
  await writeFile(join(app, 'src/BarrelCard/index.jsx'), "export { BarrelCard } from './BarrelCard'")
  await writeFile(join(app, 'src/DupA.jsx'), 'export function Dup() { return <div /> }')
  await writeFile(join(app, 'src/DupB.jsx'), 'export function Dup() { return <div /> }')
  await writeFile(join(app, 'src/App.jsx'), `import { Button, ButtonBase, Shared, Box, Card, Checkbox, Badge, Alert, Rating, SvgIcon, Drawer, Popover, Tooltip } from '@mui/material'
import { Shared as LabShared } from '@mui/lab'
import { WidgetCard } from './WidgetCard'
import { SplitPair } from './SplitPair'
import { AuthProvider } from './AuthProvider'
import { BarrelCard } from './BarrelCard'
import { Dup as DupA } from './DupA'
import { Dup as DupB } from './DupB'
export function App() { return <AuthProvider><Button /><ButtonBase /><Shared /><LabShared /><Box /><Card /><Checkbox /><Badge /><Alert /><Rating /><SvgIcon /><Drawer /><Popover /><Tooltip /><WidgetCard /><SplitPair /><BarrelCard /><DupA /><DupB /></AuthProvider> }`)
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
    .MuiDrawer-docked .MuiDrawer-paper{position:fixed;top:0;left:0;width:160px;height:200px;background:#f8fafc}
    .MuiModal-root.MuiDrawer-root,.MuiModal-root.MuiPopover-root{position:fixed;inset:0}
    .MuiModal-root > .MuiDrawer-paper{position:fixed;top:0;right:0;width:280px;height:900px;background:white}
    .MuiModal-root > .MuiPopover-paper{position:fixed;top:64px;right:24px;width:200px;height:180px;background:white}
    </style><header style="margin-left:180px"><button id="acct"><img alt="Alex" width="24" height="24" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></button><button id="hdr-save">Save</button></header>
    <div class="MuiDrawer-root MuiDrawer-docked"><div class="MuiPaper-root MuiDrawer-paper"><p>Sidebar nav</p></div></div>
    <main style="margin-left:180px"><h1>MUI Home</h1>
    <article><header><button id="run-report">Run report</button></header></article>
    <button id="filters">Filters</button>
    <button id="btn-save" class="MuiButtonBase-root MuiButton-root css-1">Save</button>
    <span class="MuiCheckbox-root"><svg width="20" height="20"><rect width="20" height="20" fill="blue"/></svg></span>
    <span class="MuiBadge-root"><span class="MuiBadge-badge">2</span></span>
    <svg class="MuiSvgIcon-root" aria-hidden="true" width="20" height="20"><path d="M2 2h16v16H2z" fill="black"/></svg>
    <div id="widget" style="width:140px;height:44px;background:rgb(30,90,150);color:white">Widget</div>
    <div id="barrel" style="width:140px;height:44px;background:rgb(60,120,90);color:white">Barrel</div>
    <div id="dup" style="width:100px;height:32px;background:rgb(120,80,40);color:white">Dup</div>
    <div id="split-a" style="width:80px;height:28px;background:rgb(90,90,90);color:white">A</div>
    <div id="split-b" style="width:80px;height:28px;background:rgb(90,90,90);color:white">B</div>
    <span class="MuiAlert-root"><span style="width:20px;height:20px;background:red;opacity:0">Hidden</span></span>
    <span class="MuiRating-root"><svg width="20" height="20"></svg></span>
    <div class="MuiShared-root">Ambiguous</div>
    <div class="MuiBox-root">Painted layout box</div>
    <div data-slot="unregistered" class="MuiCard-root">Slot vetoes MUI fallback</div>
    </main><script>
    const root = { tag: 3, stateNode: {} }
    root.stateNode.current = root
    const appComp = { tag: 0, type: function App() {}, return: root }
    const mainHost = { tag: 5, stateNode: document.querySelector('main'), return: appComp, _debugOwner: appComp }
    // Realistic MUI Button fiber chain: Tooltip -> Button -> ButtonBase -> <button>; only Button (outermost) should capture.
    const btn = document.getElementById('btn-save')
    const tipComp = { tag: 0, type: function Tooltip() {}, return: mainHost, _debugOwner: appComp }
    const btnComp = { tag: 11, type: { render: function Button2() {} }, return: tipComp, _debugOwner: appComp }
    const baseComp = { tag: 11, type: { render: function ButtonBase2() {} }, return: btnComp, _debugOwner: btnComp }
    const btnHost = { tag: 5, stateNode: btn, return: baseComp, _debugOwner: baseComp }
    tipComp.child = btnComp; btnComp.child = baseComp; baseComp.child = btnHost
    btn.__reactFiber$fixture = btnHost
    // AuthProvider passes through WidgetCard without owning it; WidgetCard owns Styled(div) + Emotion Insertion sibling.
    const widget = document.getElementById('widget')
    const authComp = { tag: 0, type: function AuthProvider() {}, return: mainHost, _debugOwner: appComp }
    const widgetComp = { tag: 0, type: function WidgetCard() {}, return: authComp, _debugOwner: appComp }
    const styled = { tag: 11, type: { displayName: 'Styled(div)' }, return: widgetComp, _debugOwner: widgetComp }
    const insertion = { tag: 0, type: function Insertion() {}, return: styled, _debugOwner: styled }
    const host = { tag: 5, stateNode: widget, return: styled, _debugOwner: styled }
    insertion.sibling = host; styled.child = insertion; widgetComp.child = styled; authComp.child = widgetComp
    widget.__reactFiber$fixture = host
    // Barrel-exported local component (index.jsx + BarrelCard.jsx) resolves as one unique component.
    const barrel = document.getElementById('barrel')
    const barrelComp = { tag: 0, type: function BarrelCard() {}, return: mainHost, _debugOwner: appComp }
    const barrelHost = { tag: 5, stateNode: barrel, return: barrelComp, _debugOwner: barrelComp }
    barrelComp.child = barrelHost; barrel.__reactFiber$fixture = barrelHost
    // Duplicate name across two files must not match via fiberName.
    const dup = document.getElementById('dup')
    const dupComp = { tag: 0, type: function Dup() {}, return: mainHost, _debugOwner: appComp }
    const dupHost = { tag: 5, stateNode: dup, return: dupComp, _debugOwner: dupComp }
    dupComp.child = dupHost; dup.__reactFiber$fixture = dupHost
    // Multi-host Fragment component must not photograph one half.
    const splitA = document.getElementById('split-a'), splitB = document.getElementById('split-b')
    const splitComp = { tag: 0, type: function SplitPair() {}, return: mainHost, _debugOwner: appComp }
    const hostA = { tag: 5, stateNode: splitA, return: splitComp, _debugOwner: splitComp }
    const hostB = { tag: 5, stateNode: splitB, return: splitComp, _debugOwner: splitComp }
    hostA.sibling = hostB; splitComp.child = hostA
    splitA.__reactFiber$fixture = hostA; splitB.__reactFiber$fixture = hostB
    document.getElementById('hdr-save').onclick = () => { document.title = 'CLICKED-HEADER-SAVE' }
    document.getElementById('run-report').onclick = () => { document.title = 'CLICKED-RUN-REPORT' }
    document.getElementById('filters').onclick = () => {
      if (document.querySelector('.MuiModal-root.MuiDrawer-root')) return
      document.body.insertAdjacentHTML('beforeend', '<div role="presentation" class="MuiDrawer-root MuiModal-root"><div class="MuiPaper-root MuiDrawer-paper"><h2>Filters</h2><p>Category</p></div></div>')
    }
    document.getElementById('acct').onclick = () => {
      if (document.querySelector('.MuiModal-root.MuiPopover-root')) return
      document.body.insertAdjacentHTML('beforeend', '<div role="presentation" class="MuiPopover-root MuiModal-root"><div class="MuiPaper-root MuiPopover-paper"><p>Profile settings</p></div></div>')
    }
    </script>`
  await writeFile(join(app, 'index.html'), html)
  const server = createServer((_, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(html))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  await promisify(execFile)(process.execPath, ['scripts/flow/map.mjs', app, origin, canvas, '--routes', '/'])
  const map = JSON.parse(await readFile(join(canvas, 'map.json'), 'utf8'))
  const baseFrame = map.frames.find(f => !f.steps.length)
  assert.deepEqual(baseFrame.checkpoint, [], 'Docked permanent Drawer is not treated as an open modal surface')
  assert.ok(!map.frames.some(f => ['Save', 'Run report'].includes(f.label)), 'No-op header action buttons do not produce false frames')
  assert.ok(map.gaps.some(g => g.action === 'Run report' && g.reason === 'No distinct state appeared after activation'), 'No-op header buttons are probed under the universal rule and recorded as gaps')
  const photos = JSON.parse(await readFile(join(canvas, 'component-previews.json'), 'utf8'))
  assert.deepEqual(photos.map(p => [p.source, p.componentName]).sort((a, b) => a[1].localeCompare(b[1])),
    [['@mui/material', 'Badge'], ['src/BarrelCard/BarrelCard.jsx', 'BarrelCard'], ['@mui/material', 'Button'],
      ['@mui/material', 'Checkbox'], ['@mui/material', 'Drawer'], ['@mui/material', 'Popover'],
      ['@mui/material', 'SvgIcon'], ['src/WidgetCard.jsx', 'WidgetCard']])
  const drawer = photos.find(p => p.componentName === 'Drawer')
  assert.deepEqual([drawer.width, drawer.height], [280, 512], 'Tall narrow Drawer panel clamps cleanly to 512px height')
  const popover = photos.find(p => p.componentName === 'Popover')
  assert.deepEqual([popover.width, popover.height], [200, 180], 'Popover captures its visible panel, not the full-screen backdrop')
})
