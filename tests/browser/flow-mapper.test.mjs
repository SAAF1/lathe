import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { serveWorkspaceAsset } from '../../scripts/flow/workspace-assets.mjs'
import test from 'node:test'
import { promisify } from 'node:util'
import { project } from '../../scripts/check-modules.mjs'

const exec = promisify(execFile)

test('mapper preserves URL states and waits for a delayed rendered branch', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'inspector-mapper-test-'))
  const output = join(temporary, 'map')
  let actionRequests = 0
  let browser
  const server = createServer(async (request, response) => {
    if (await serveWorkspaceAsset(request.url, response)) return
    const asset = /^\/__inspector-flow\/(map\.json|previews\.json|audit\.json|frame-\d+[-\w]*\.(?:webp|png))$/.exec(request.url)
    if (asset) {
      const file = await readFile(join(output, asset[1])).catch(() => null)
      response.writeHead(file ? 200 : 404, { 'content-type': asset[1].endsWith('.json') ? 'application/json' :
        asset[1].endsWith('.png') ? 'image/png' : 'image/webp' }).end(file)
      return
    }
    const url = new URL(request.url, 'http://127.0.0.1')
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (url.pathname === '/approve') actionRequests++
    if (url.pathname === '/project') {
      const name = url.searchParams.get('tab') === 'usage' ? 'Usage' : 'Members'
      response.end('<main><h1>Loading…</h1><script>setTimeout(() => document.querySelector("h1").textContent="' +
        name + '", 300)</script></main>')
    } else if (url.pathname === '/hash') {
      response.end('<main><h1></h1><script>document.querySelector("h1").textContent=location.hash.slice(2)</script></main>')
    } else {
      response.end(`<style>@media(max-width: 1000px) { #show-details { display: none } }</style><main><h1>Home</h1>
        <a href="/project?tab=usage">Usage</a><a href="/project?tab=members">Members</a>
        <a href="/hash#/details">Details</a><a href="/hash#/billing">Billing</a>
        <a href="/approve?id=4">Approve</a><a href="/hidden-link" style="visibility:hidden">Hidden link</a>
        <span id="details-button" hidden>Show details</span>
        <button id="show-details" aria-haspopup="dialog" aria-labelledby="details-button" onclick="setTimeout(() => document.getElementById('details').showModal(), 450)">⚙</button>
        <dialog id="details" aria-label="Delayed details">Loaded</dialog>
        <div role="tablist">
          <button role="tab" aria-selected="true" id="open-tab">Open</button>
          <button role="tab" aria-selected="false" onclick="this.setAttribute('aria-selected', 'true'); document.getElementById('open-tab').setAttribute('aria-selected', 'false')">Paid</button>
        </div>
        </main>`)
    }
  })
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = 'http://127.0.0.1:' + server.address().port
    // The mapper launches Chromium and captures multiple routes and viewport sizes.
    await exec(process.execPath, [join(project, 'scripts/flow/map.mjs'), temporary, origin, output],
      { timeout: 45000 })
    const { frames, connections } = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
    const labels = new Map(frames.filter(frame => !frame.steps.length).map(frame => [frame.route, frame.label]))
    assert.deepEqual([...labels.entries()], [
      ['/', 'Home'],
      ['/project?tab=usage', 'Usage'],
      ['/project?tab=members', 'Members'],
      ['/hash#/details', 'details'],
      ['/hash#/billing', 'billing'],
    ])
    const { scans } = JSON.parse(await readFile(join(output, 'audit.json'), 'utf8'))
    assert.deepEqual(scans.map(scan => scan.page.id), [...labels.keys()])
    const home = scans.find(scan => scan.page.id === '/')
    assert.ok(home.entries.some(entry => entry.category === 'typography' &&
      entry.occurrences.some(use => use.label === 'Home' && !('node' in use))))
    const delayed = frames.find(frame => frame.label === 'Show details')
    assert.deepEqual(delayed?.checkpoint, [{ role: 'dialog', label: 'Delayed details' }])
    assert.ok(connections.some(edge => edge.to === delayed.id && edge.observed))
    const paid = frames.find(frame => frame.label === 'Paid')
    assert.equal(paid?.route, '/')
    assert.deepEqual(paid?.checkpoint, [{ role: 'selected-tab', label: 'Paid' }])
    const previews = JSON.parse(await readFile(join(output, 'previews.json'), 'utf8'))
    assert.ok(previews[delayed.id].desktop.fixed)
    assert.equal(previews[delayed.id].phone.unavailable, 'hidden-control')
    assert.equal(previews[delayed.id].tablet.unavailable, 'hidden-control')
    browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
    await page.goto(origin + '/__inspector-flow/')
    await page.frameLocator('#app-preview').getByRole('heading', { name: 'Home' }).waitFor()
    await page.getByRole('button', { name: 'Expand flow', exact: true }).click()
    const fitCanvas = () => page.locator('#zoom-preset').evaluate(control => {
      control.value = 'fit'
      control.dispatchEvent(new Event('change'))
    })
    await fitCanvas()
    await page.getByRole('button', { name: 'Show details', exact: true }).click()
    const dialog = page.frameLocator('#app-preview').getByRole('dialog', { name: 'Delayed details' })
    await dialog.waitFor()
    await page.getByRole('button', { name: 'Canvas view settings' }).click()
    await page.getByRole('menuitemradio', { name: /Phone/ }).click()
    const switchToDesktop = page.getByRole('button', { name: /Desktop only.*Switch canvas to Desktop/ })
    await switchToDesktop.waitFor()
    await dialog.waitFor({ state: 'hidden' })
    await page.locator('#frame-view-toggle[aria-disabled=false]').waitFor()
    await fitCanvas()
    await switchToDesktop.click()
    await fitCanvas()
    await page.getByRole('button', { name: 'Show details', exact: true }).click()
    await dialog.waitFor()
    await fitCanvas()
    await page.getByRole('button', { name: 'Paid', exact: true }).click()
    await page.frameLocator('#app-preview').getByRole('tab', { name: 'Paid', selected: true }).waitFor()
    assert.equal(actionRequests, 0)
  } finally {
    await browser?.close()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await rm(temporary, { recursive: true, force: true })
  }
})

test('mapper detects Base UI popovers, native popovers, disclosures, blocks write requests, and reports coverage', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'inspector-mapper-general-'))
  const output = join(temporary, 'map')
  let writeRequests = 0
  const server = createServer((request, response) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      writeRequests++
      response.writeHead(200).end('ok')
      return
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end(`<main>
      <h1>Workspace</h1>
      <button aria-haspopup="menu" onclick="fetch('/mutate', { method: 'POST' }).catch(() => {}); document.getElementById('base-pop').setAttribute('data-open', ''); document.getElementById('base-pop').hidden = false">Base menu</button>
      <div id="base-pop" data-slot="menu-popup" hidden>Base items</div>
      <button popovertarget="native-pop">Native popover</button>
      <div id="native-pop" popover>Native content</div>
      <button aria-expanded="false" aria-controls="panel-1" onclick="this.setAttribute('aria-expanded', 'true'); document.getElementById('panel-1').hidden = false">Advanced</button>
      <section id="panel-1" hidden>Advanced options</section>
    </main>`)
  })
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = 'http://127.0.0.1:' + server.address().port
    await exec(process.execPath, [join(project, 'scripts/flow/map.mjs'), temporary, origin, output], { timeout: 45000 })
    const { frames, coverage } = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
    const labels = frames.filter(f => f.steps.length).map(f => f.label).sort()
    assert.deepEqual(labels, ['Advanced', 'Base menu', 'Native popover'])
    assert.equal(writeRequests, 0)
    assert.equal(coverage.interactiveStatesCaptured, 3)
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await rm(temporary, { recursive: true, force: true })
  }
})

test('mapper captures sidebar/header triggers, inline redirects, 2-step menu-to-dialog flows, and keeps canvas unlocked when live page is unmapped', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'inspector-mapper-m1-'))
  const output = join(temporary, 'map')
  let browser
  let redirectLive = false
  const server = createServer(async (request, response) => {
    if (await serveWorkspaceAsset(request.url, response)) return
    const asset = /^\/__inspector-flow\/(map\.json|previews\.json|audit\.json|frame-\d+[-\w]*\.(?:webp|png))$/.exec(request.url)
    if (asset) {
      const file = await readFile(join(output, asset[1])).catch(() => null)
      response.writeHead(file ? 200 : 404, { 'content-type': asset[1].endsWith('.json') ? 'application/json' :
        asset[1].endsWith('.png') ? 'image/png' : 'image/webp' }).end(file)
      return
    }
    const url = new URL(request.url, 'http://127.0.0.1')
    if (redirectLive && url.pathname === '/') {
      response.writeHead(302, { location: '/pair' }).end()
      return
    }
    if (url.pathname === '/pair') {
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.end('<main><h1>Pair</h1></main>')
      return
    }
    if (url.pathname === '/settings') {
      response.writeHead(302, { location: '/settings/general' }).end()
      return
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (url.pathname === '/settings/general') {
      response.end('<main><h1>General Settings</h1><p>Preferences</p></main>')
      return
    }
    response.end(`
      <header>
        <button aria-haspopup="menu" onclick="document.getElementById('hdr-menu').hidden = false">Workspace menu</button>
        <div id="hdr-menu" role="menu" hidden>
          <button role="menuitem" onclick="document.getElementById('hdr-menu').hidden = true; document.getElementById('access-dlg').showModal()">Manage access</button>
        </div>
        <dialog id="access-dlg" aria-label="Access settings">Team members</dialog>
      </header>
      <aside>
        <button onclick="document.getElementById('add-proj').showModal()">Add project</button>
        <dialog id="add-proj" aria-label="New project">Project form</dialog>
      </aside>
      <main>
        <h1>Dashboard</h1>
        <a href="/settings">Settings</a>
      </main>
    `)
  })
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const origin = 'http://127.0.0.1:' + server.address().port
    await exec(process.execPath, [
      join(project, 'scripts/flow/map.mjs'), temporary, origin, output, '--presets', 'desktop',
    ], { timeout: 45000 })
    const { frames, connections } = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
    const previews = JSON.parse(await readFile(join(output, 'previews.json'), 'utf8'))
    assert.ok(frames.some(f => f.route === '/settings/general' && f.label === 'General Settings'), 'inline redirect captured')
    assert.ok(frames.some(f => f.label === 'Add project' && f.steps.length === 1 && !f.steps[0].inMain), 'sidebar button captured')
    const menuFrame = frames.find(f => f.label === 'Workspace menu' && f.steps.length === 1)
    const nestedDialog = frames.find(f => f.label === 'Manage access' && f.steps.length === 2)
    assert.ok(menuFrame, 'header menu captured')
    assert.ok(nestedDialog, '2-step menu->dialog captured')
    assert.ok(connections.some(e => e.from === menuFrame.id && e.to === nestedDialog.id && e.observed), '2-step edge linked')
    assert.ok(previews[nestedDialog.id]?.desktop?.fixed, 'desktop preview captured for 2-step frame')
    assert.equal(previews[nestedDialog.id]?.phone, undefined, '--presets desktop skipped phone')

    redirectLive = true
    browser = await chromium.launch()
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.goto(origin + '/__inspector-flow/')
    await page.getByRole('button', { name: 'Expand flow', exact: true }).click()
    await page.waitForTimeout(400)
    const state = await page.evaluate(() => ({
      notice: document.querySelector('#notice')?.textContent || '',
      inert: document.querySelector('#localhost-inspector-dock')?.inert,
    }))
    assert.equal(state.notice, '')
    assert.equal(state.inert, false)
  } finally {
    await browser?.close()
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await rm(temporary, { recursive: true, force: true })
  }
})

test('mapper supports --storage-state session attach on synthetic data, --themes light,dark sweeps, and --edge-states synthesis', async () => {
  const { writeFile } = await import('node:fs/promises')
  const temporary = await mkdtemp(join(tmpdir(), 'inspector-mapper-m4-'))
  const output = join(temporary, 'map')
  const storageFile = join(temporary, 'storage.json')
  await writeFile(join(temporary, 'theme.css'), ':root { --ink: #111111; } .dark { --ink: #eeeeee; }\n')
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const authed = (request.headers.cookie || '').includes('session=ok')
    if (url.pathname === '/api/items') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ name: 'Alpha' }]))
      return
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (!authed) {
      response.end('<main><h1>Sign in</h1></main>')
      return
    }
    response.end(`<style>
      :root { --ink: #111111; --surface: #ffffff; }
      .dark { --ink: #eeeeee; --surface: #111111; }
      body { background: var(--surface); color: var(--ink); }
      .hardcoded { color: #111111; }
    </style>
    <main>
      <h1>Items</h1>
      <p class="hardcoded">Fixed dark ink</p>
      <div id="list">Loading...</div>
    </main>
    <script>
      fetch('/api/items').then(r => {
        if (!r.ok) throw new Error('HTTP ' + r.status)
        return r.json()
      }).then(items => {
        document.getElementById('list').textContent = items.length ? items.map(i => i.name).join(', ') : 'No items yet'
      }).catch(() => {
        document.getElementById('list').textContent = 'Failed to load items'
      })
    </script>`)
  })
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const origin = 'http://127.0.0.1:' + port
    await writeFile(storageFile, JSON.stringify({
      cookies: [{ name: 'session', value: 'ok', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }],
      origins: [],
    }))
    await exec(process.execPath, [
      join(project, 'scripts/flow/map.mjs'), temporary, origin, output,
      '--storage-state', storageFile,
      '--data', 'synthetic',
      '--themes', 'light,dark',
      '--edge-states',
      '--presets', 'desktop',
    ], { timeout: 45000 })
    const { frames, connections, coverage } = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
    const { scans } = JSON.parse(await readFile(join(output, 'audit.json'), 'utf8'))
    const base = frames.find(f => f.route === '/' && !f.theme && !f.edgeState)
    const dark = frames.find(f => f.theme === 'dark')
    const empty = frames.find(f => f.edgeState === 'empty')
    const err = frames.find(f => f.edgeState === 'error')
    assert.equal(base?.label, 'Items', 'authenticated route reached via --storage-state')
    assert.ok(dark && dark.reopenable !== false, 'dark theme frame captured as live-reopenable with theme metadata')
    assert.ok(empty && empty.reopenable === false, 'empty edge-state frame captured and marked screenshot-only')
    assert.ok(err && err.reopenable === false, 'error edge-state frame captured and marked screenshot-only')
    assert.ok(connections.some(e => e.from === base.id && e.to === dark.id && e.action === 'Dark theme'))
    assert.ok(connections.some(e => e.from === base.id && e.to === empty.id && e.action === 'Empty state'))
    assert.ok(connections.some(e => e.from === base.id && e.to === err.id && e.action === 'Error state'))
    assert.ok(scans.some(s => s.theme === 'dark'), 'dark theme audit recorded')
    assert.equal(typeof coverage?.timingsMs?.total, 'number', 'records per-stage crawl timings')
    assert.equal(typeof coverage?.timingsMs?.open, 'number', 'records open stage timing')
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve))
    await rm(temporary, { recursive: true, force: true })
  }
})
