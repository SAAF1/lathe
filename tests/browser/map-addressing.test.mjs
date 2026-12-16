import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { project } from '../../scripts/check-modules.mjs'
import { frameKey, stableFrameId } from '../../scripts/flow/frame-id.mjs'

const exec = promisify(execFile)

// A fixed clock ticks on every page: a changing widget the route already had is never a new state.
const clock = `<div id="clock" style="position:fixed;bottom:8px;left:8px;z-index:30;width:120px;height:30px">00:00:00</div>
  <script>setInterval(() => { document.getElementById('clock').textContent = new Date().toISOString().slice(11, 23) }, 50)</script>`
const page = (title, body) => `<!doctype html><title>${title}</title>${body}${clock}`
const show = (html, delay = 0) => `setTimeout(() => document.body.insertAdjacentHTML('beforeend', '${html}'), ${delay})`
const fixed = 'position:fixed;top:40px;right:40px;z-index:60;width:240px;height:60px'
// The same Account menu (same content) in two routes' shells.
const account = `<aside><button aria-haspopup="menu" onclick="document.getElementById('account').hidden = false">Account</button>
  <div id="account" role="menu" aria-label="Account menu" hidden><p>Signed in as Ada</p></div></aside>`
const row = name => `<tr><td>${name}</td><td><button class="row-menu" aria-haspopup="menu" onclick="openRow('${name}')">Open menu</button></td></tr>`

const pages = {
  // Discovery meets /zeta first and /alpha answers slowly; ownership must still go to /alpha by rank.
  '/': page('Home', '<main><h1>Home</h1><a href="/zeta">Zeta</a> <a href="/alpha">Alpha</a> <a href="/table">Table</a> <a href="/panel">Panel</a></main>'),
  '/panel': page('Panel', `<main><h1>Panel</h1>
    <button onclick="document.getElementById('panel').hidden = false">Show panel</button>
    <div id="panel" style="position:fixed;top:160px;left:40px;z-index:40;width:240px;height:80px" hidden>Floating panel
      <button onclick="openSub('Alpha')">Alpha</button><button onclick="openSub('Beta')">Beta</button></div>
    <dialog id="sub" aria-label="Sub"><p id="sub-body"></p></dialog></main>
    <script>function openSub(name){const sub=document.getElementById('sub');sub.setAttribute('aria-label',name+' detail');document.getElementById('sub-body').textContent=name+' body';sub.showModal()}</script>`),
  '/zeta': page('Zeta', `${account}<main><h1>Zeta</h1><p>Zeta has nothing else to open.</p></main>`),
  '/alpha': page('Alpha', `${account}<main><h1>Alpha</h1><p>Alpha loads slowly.</p></main>`),
  '/table': page('Table', `<main><h1>Table</h1>
    <table><tr><th>Name</th><th>Actions</th></tr>${['Alpha', 'Beta', 'Gamma'].map(row).join('')}</table>
    <div id="row-menu" role="menu" hidden><button role="menuitem" onclick="openRowEditor()">Edit</button></div>
    <dialog id="row-editor" aria-label="Edit row"><p>Row editor</p></dialog>
    <button class="one">Details</button><ul><li><button class="two">Details</button></li></ul>
    <button onclick="${show(`<div class=floating-card style=position:absolute;top:120px;left:300px;z-index:40;width:240px;height:120px>Summary of Alpha</div>`)}">View summary</button>
    <button aria-pressed="false" onclick="this.setAttribute('aria-pressed', 'true')">Toggle bold</button>
    <button onclick="${show(`<div data-sonner-toast style=${fixed}>Saved</div>`)}">Show notifications</button>
    <button onclick="${show(`<div role=tooltip style=${fixed}>Shortcut: B</div>`)}">Show shortcuts</button>
    <button onclick="${show(`<div class=spinner style=${fixed}>Working</div>`)}">Preview report</button>
    <form><input type="hidden" name="id" value="1"></form>
    <button aria-haspopup="dialog" onclick="openSettings()">Open settings</button>
    <button aria-haspopup="dialog" onclick="document.getElementById('editor').showModal()">Open editor</button>
    <dialog id="editor" aria-label="Editor"><p>Editor body</p><button aria-pressed="true">List view</button><button onclick="void 0">No-op</button><button onclick="this.closest('dialog').close()">Done</button></dialog>
    <shadow-tools></shadow-tools><closed-tools></closed-tools><nextjs-portal></nextjs-portal></main>
    <script>
      function openRow(name) {
        const menu = document.getElementById('row-menu')
        menu.setAttribute('aria-label', 'Actions for ' + name)
        menu.hidden = false
      }
      function openRowEditor() {
        document.getElementById('row-menu').hidden = true
        document.getElementById('row-editor').showModal()
      }
      // A non-ARIA backdrop mounts first; the real dialog follows after 550 ms (past the 450 ms settle mark).
      function openSettings() {
        ${show(`<div class=backdrop style=position:fixed;inset:0;z-index:40>Loading settings</div>`)}
        ${show(`<div role=dialog aria-label=Settings style=position:fixed;top:20px;left:20px;z-index:50>Settings body</div>`, 550)}
      }
      customElements.define('shadow-tools', class extends HTMLElement {
        connectedCallback() {
          this.attachShadow({ mode: 'open' }).innerHTML = '<button aria-haspopup="menu" onclick="this.nextElementSibling.hidden = false">Shadow menu</button>' +
            '<div role="menu" aria-label="Shadow actions" hidden><p>Export from shadow</p></div>'
        }
      })
      customElements.define('closed-tools', class extends HTMLElement {
        connectedCallback() {
          this.attachShadow({ mode: 'closed' }).innerHTML = '<button aria-haspopup="menu">Closed menu</button>'
        }
      })
      customElements.define('nextjs-portal', class extends HTMLElement {
        connectedCallback() {
          this.attachShadow({ mode: 'open' }).innerHTML = '<button onclick="this.nextElementSibling.hidden = false">Open Next.js Dev Tools</button>' +
            '<div role="dialog" aria-label="Next.js Dev Tools" hidden><p>1 issue</p></div>'
        }
      })
    </script>`),
}

test('mapper addresses repeated rows, open shadow roots and non-ARIA overlays, and keeps owners stable', { timeout: 180000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-map-addressing-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1')
    // The Canvas's own replay modules, for the in-page checks below.
    if (/^\/__lib\/[\w-]+\.mjs$/.test(pathname)) {
      response.setHeader('content-type', 'text/javascript')
      return response.end(await readFile(join(project, 'scripts/flow', pathname.slice(7))))
    }
    if (pathname === '/alpha') await new Promise(resolve => setTimeout(resolve, 1500))
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(pages[pathname] ?? pages['/'])
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const output = join(root, 'map')
  await exec(process.execPath, [join(project, 'scripts/flow/map.mjs'), root, origin, output, '--presets', 'desktop',
    // Two tabs still let /zeta reach Account while /alpha loads, and keep the parallel suite light.
    '--concurrency', '2', '--preview-concurrency', '1'], { timeout: 150000 })
  const map = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
  const previews = JSON.parse(await readFile(join(output, 'previews.json'), 'utf8'))
  const labelled = label => map.frames.filter(frame => frame.label === label)

  // Shared state: owned by the better-ranked route even though /zeta reaches it first.
  const [accountMenu, ...extraAccounts] = labelled('Account')
  assert.equal(extraAccounts.length, 0)
  assert.equal(accountMenu.route, '/alpha')
  assert.deepEqual(accountMenu.alsoOn, ['/zeta'])

  // Repeated rows: one representative, row 0, and its follow-up.
  const openMenu = labelled('Open menu')
  assert.equal(openMenu.length, 1, 'zero duplicate rows')
  assert.deepEqual(openMenu[0].steps, [{ role: 'button', label: 'Open menu', inMain: true, popup: true, nth: 0 }])
  assert.deepEqual(openMenu[0].checkpoint, [{ role: 'menu', label: 'Actions for Alpha' }], 'row 0, not row 1')
  assert.equal(openMenu[0].id, stableFrameId(frameKey({ route: '/table', steps: openMenu[0].steps })))
  assert.deepEqual(labelled('Edit').map(frame => frame.steps.map(step => step.label)), [['Open menu', 'Edit']])
  assert.deepEqual(labelled('Edit')[0].checkpoint, [{ role: 'dialog', label: 'Edit row' }])
  assert.ok(map.gaps.some(gap => gap.action === 'Details' && gap.reason === 'Control is missing or ambiguous'),
    'same-named controls in different structures (a list item and a bare button) stay ambiguous')

  // Tier 2 only where nothing ARIA opened; the settle guard lets the late dialog win over its backdrop.
  assert.deepEqual(labelled('View summary').map(frame => frame.checkpoint), [[{ role: 'overlay', label: 'Summary of Alpha' }]])
  assert.deepEqual(labelled('Toggle bold').map(frame => frame.checkpoint), [[{ role: 'pressed-button', label: 'Toggle bold' }]])
  assert.deepEqual(labelled('Open settings').map(frame => frame.checkpoint), [[{ role: 'dialog', label: 'Settings' }]])
  // Toast, tooltip, spinner and a no-op button inside a dialog with a pressed toggle add no frame;
  // both depth-2 follow-ups (including the second one that replays step 0) still capture cleanly.
  assert.equal(labelled('Open editor').length, 1)
  assert.equal(labelled('No-op').length, 0, 'do-nothing button inside dialog with pre-pressed toggle adds no false frame')
  assert.deepEqual(labelled('Alpha').filter(f => f.route === '/panel').map(frame => frame.steps.map(step => step.label)), [['Show panel', 'Alpha']], 'first depth-2 follow-up under Tier-2 overlay captures')
  assert.deepEqual(labelled('Beta').filter(f => f.route === '/panel').map(frame => frame.steps.map(step => step.label)), [['Show panel', 'Beta']], 'second depth-2 follow-up under Tier-2 overlay still captures after replaying step 0')
  for (const noise of ['Show notifications', 'Show shortcuts', 'Preview report', 'Done']) {
    assert.equal(labelled(noise).length, 0, noise + ' adds no frame')
  }

  // Open shadow roots are reached; closed ones and Next.js devtools portals stay private.
  assert.deepEqual(labelled('Shadow menu').map(frame => frame.checkpoint), [[{ role: 'menu', label: 'Shadow actions' }]])
  assert.ok(!JSON.stringify(map).includes('Closed menu'))
  assert.ok(!JSON.stringify(map).includes('Open Next.js Dev Tools'))

  // Pass 2 replayed every new kind of step and checkpoint.
  for (const frame of [...openMenu, ...labelled('View summary'), ...labelled('Toggle bold'), ...labelled('Shadow menu')]) {
    assert.ok(previews[frame.id]?.desktop?.fixed, frame.label + ' preview: ' + JSON.stringify(previews[frame.id]))
  }

  // The Canvas's replay: nth picks row 0, and only a Tier-2 checkpoint pays for the style scan.
  const browser = await chromium.launch({ headless: true, ...(process.env.INSPECTOR_BROWSER ? { executablePath: process.env.INSPECTOR_BROWSER } : {}) })
  t.after(() => browser.close())
  const tab = await browser.newPage()
  await tab.goto(origin + '/table')
  const replay = await tab.evaluate(async ({ openMenuStep, quickView, shadowMenu }) => {
    const { findControl, matchesCheckpoint } = await import('/__lib/replay.mjs')
    let styleReads = 0
    const readStyle = window.getComputedStyle
    window.getComputedStyle = (...args) => { styleReads++; return readStyle(...args) }
    const reads = check => { styleReads = 0; const matched = check(); return { matched, styleReads } }
    const row = findControl(document, openMenuStep)
    const result = {
      rowText: row?.closest('tr').firstElementChild.textContent,
      ambiguousWithoutNth: findControl(document, { ...openMenuStep, nth: undefined }),
      shadowFound: Boolean(findControl(document, shadowMenu.steps[0])),
      ordinary: reads(() => matchesCheckpoint(document, shadowMenu)),
      overlayBefore: reads(() => matchesCheckpoint(document, quickView)),
    }
    findControl(document, quickView.steps[0]).click()
    await new Promise(resolve => setTimeout(resolve, 50))
    result.overlayAfter = matchesCheckpoint(document, quickView)
    return result
  }, { openMenuStep: openMenu[0].steps[0], quickView: labelled('View summary')[0], shadowMenu: labelled('Shadow menu')[0] })
  assert.equal(replay.rowText, 'Alpha')
  assert.equal(replay.ambiguousWithoutNth, null)
  assert.equal(replay.shadowFound, true)
  assert.equal(replay.ordinary.matched, false)
  assert.ok(replay.ordinary.styleReads < 20, 'an ordinary checkpoint reads only its surfaces: ' + replay.ordinary.styleReads)
  assert.ok(replay.overlayBefore.styleReads > replay.ordinary.styleReads, 'a Tier-2 checkpoint scans the page')
  assert.equal(replay.overlayBefore.matched, false)
  assert.equal(replay.overlayAfter, true)
})

test('displaced duplicate base routes drop their apiRoutes and base gaps in both arrival orders with --edge-states', { timeout: 180000 }, async t => {
  const buttons = Array.from({ length: 6 }, (_, i) => `<button aria-haspopup="dialog">Open ${i}</button>`).join('')
  const dupPage = `<!doctype html><title>Items</title><main><h1>Items</h1><div id="out">Loading...</div>${buttons}</main>
    <script>
      fetch('/api/items').then(r => r.ok ? r.json() : Promise.reject(new Error('HTTP ' + r.status)))
        .then(d => { document.getElementById('out').textContent = d.items.length ? d.items.join(', ') : 'No items yet' })
        .catch(() => { document.getElementById('out').textContent = 'Could not load items' })
    </script>`
  const runOrder = async (slowRoute) => {
    const root = await mkdtemp(join(tmpdir(), 'inspector-map-displaced-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const server = createServer(async (request, response) => {
      const { pathname } = new URL(request.url, 'http://127.0.0.1')
      if (pathname === slowRoute) await new Promise(resolve => setTimeout(resolve, 900))
      if (pathname === '/api/items') {
        response.setHeader('content-type', 'application/json')
        return response.end(JSON.stringify({ items: ['Widget A', 'Widget B'] }))
      }
      response.setHeader('content-type', 'text/html; charset=utf-8')
      if (pathname === '/') return response.end('<!doctype html><title>Home</title><main><h1>Home</h1><a href="/z">Z</a> <a href="/a">A</a></main>')
      response.end(dupPage)
    }).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise(done => server.close(done)))
    const output = join(root, 'map')
    await exec(process.execPath, [join(project, 'scripts/flow/map.mjs'), root, 'http://127.0.0.1:' + server.address().port, output,
      '--presets', 'desktop', '--edge-states', '--trigger-limit', '4', '--concurrency', '2', '--preview-concurrency', '1'], { timeout: 150000 })
    return JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
  }
  const mapASlow = await runOrder('/a')
  const mapZSlow = await runOrder('/z')
  const edgeStates = m => m.frames.filter(f => f.route === '/a' && (f.edgeState === 'empty' || f.edgeState === 'error')).map(f => f.edgeState).sort()
  assert.deepEqual(edgeStates(mapASlow), ['empty', 'error'], '/a keeps Empty and Error when /z arrives first')
  assert.deepEqual(edgeStates(mapZSlow), ['empty', 'error'], '/a keeps Empty and Error when /a arrives first')
  const budgetRoutes = m => m.gaps.filter(g => g.reason === 'Control budget reached').map(g => g.route)
  assert.deepEqual(budgetRoutes(mapASlow), ['/a'])
  assert.deepEqual(budgetRoutes(mapZSlow), ['/a'])
})

test('a menu that auto-closes during a rank wait is re-observed instead of photographed empty', { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-map-wait-reobs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1')
    if (pathname === '/alpha') await new Promise(resolve => setTimeout(resolve, 1400))
    response.setHeader('content-type', 'text/html; charset=utf-8')
    if (pathname === '/') return response.end('<!doctype html><title>Home</title><main><h1>Home</h1><a href="/zeta">Zeta</a> <a href="/alpha">Alpha</a></main>')
    if (pathname === '/alpha') return response.end('<!doctype html><title>Alpha</title><main><h1>Alpha</h1><button aria-haspopup="menu" onclick="document.getElementById(\'m\').hidden=false">Quick</button><div id="m" role="menu" aria-label="Alpha menu" hidden><p>Alpha quick</p></div></main>')
    // /zeta's Quick menu has different text from /alpha's (so it is NOT deduplicated), and auto-closes after 600 ms while waiting for /alpha.
    response.end('<!doctype html><title>Zeta</title><main><h1>Zeta</h1><button aria-haspopup="menu" onclick="const m=document.getElementById(\'m\');m.hidden=false;setTimeout(()=>m.hidden=true,600)">Quick</button><div id="m" role="menu" aria-label="Zeta menu" hidden><p>Zeta quick</p></div></main>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  const output = join(root, 'map')
  await exec(process.execPath, [join(project, 'scripts/flow/map.mjs'), root, 'http://127.0.0.1:' + server.address().port, output,
    '--presets', 'desktop', '--pass1-only', '--concurrency', '2'], { timeout: 90000 })
  const map = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
  assert.equal(map.frames.filter(f => f.route === '/zeta' && f.label === 'Quick').length, 0, 'auto-closed menu is not saved with a stale open checkpoint')
  assert.ok(map.gaps.some(g => g.route === '/zeta' && g.action === 'Quick' && g.reason === 'State closed before capture'), 'auto-closed menu records a gap')
  assert.equal(map.frames.filter(f => f.route === '/alpha' && f.label === 'Quick').length, 1)
})
