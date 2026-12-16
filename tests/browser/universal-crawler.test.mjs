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

const exec = promisify(execFile)

// One reusable dialog per page; every probe that "opens something" fills it.
const helper = `<dialog id="shared"><p></p></dialog><script>
  function openDialog(label, text) {
    const dialog = document.getElementById('shared')
    dialog.setAttribute('aria-label', label)
    dialog.querySelector('p').textContent = text
    if (!dialog.open) dialog.showModal()
  }
</script>`
const page = (title, body) => `<!doctype html><title>${title}</title><main><h1>${title}</h1>${body}</main>${helper}`
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

const queryLinks = [
  ...range(1, 15).map(n => '/pages?page=' + n),
  ...range(0, 4).map(n => '/numbered?tab=' + n),
  ...['members', 'billing', 'security', 'audit'].map(tab => '/named?tab=' + tab), '/named?modal=invite',
  '/filters', ...['open', 'closed', 'stale', 'draft'].flatMap(status => ['ann', 'bo', 'cy', 'di', 'ed'].map(owner => `/filters?status=${status}&owner=${owner}`)),
]
const pageLinks = ['/records', '/session', '/live', '/rows', '/labels', '/toolbar', '/cards', '/menu']
const tools = [['Filters', 'Status Owner Priority'], ['Columns', 'Name Size Modified'], ['Share', 'Invite Link Permissions'],
  ['History', 'Yesterday Older Restore'], ['Help', 'Shortcuts Guides Contact']]
const customers = ['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli', 'Vandelay']

const pages = {
  '/': page('Home', [...pageLinks, ...queryLinks].map(href => `<a href="${href}">${href}</a>`).join(' ')),
  // A destructive control behind a confirmation, and one that writes at once.
  '/records': page('Records', `<p>Two drafts are waiting.</p>
    <button aria-haspopup="dialog" onclick="document.getElementById('confirm').showModal()">Delete draft</button>
    <dialog id="confirm" aria-label="Are you sure?"><p>This removes the draft for good.</p>
      <button onclick="removeDraft()">Continue</button></dialog>
    <button onclick="deleteNow()">Delete now</button>
    <button onclick="saveLater()">Save later</button>
    <script>
      function removeDraft() { fetch('/api/drafts/1', { method: 'DELETE' }).catch(() => {}) }
      function deleteNow() { fetch('/api/items/1', { method: 'DELETE' }).catch(() => {}); openDialog('Deletion requested', 'Item 1 is being deleted.') }
      function saveLater() { openDialog('Saving soon', 'Autosave scheduled.'); setTimeout(() => fetch('/api/delayed', { method: 'POST', body: '{"draft":1}' }).catch(() => {}), 1000) }
    </script>`),
  // Sign-out and destructive paths reached with a plain GET.
  '/session': page('Session', `<p>Signed in as a synthetic user.</p>
    <button onclick="leave()">Leave workspace</button><button onclick="purge()">Purge cache</button>
    <script>
      function leave() { fetch('/logout').catch(() => {}); openDialog('Leaving workspace', 'You are leaving.') }
      function purge() { fetch('/delete?id=7').catch(() => {}); openDialog('Purge requested', 'The cache purge was requested.') }
    </script>`),
  '/live': page('Live', `<p>Live project room.</p>
    <button onclick="ping()">Ping teammates</button><button onclick="stats()">Refresh stats</button><button onclick="rename()">Rename project</button>
    <script>
      const socket = new WebSocket('ws://' + location.host + '/socket')
      const gql = query => fetch('/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }) }).catch(() => {})
      // A load-time analytics write on /graphql must never mask a later mutation on the same path.
      gql('mutation TrackVisit { trackVisit { ok } }')
      function ping() { try { socket.send('ping') } catch {} openDialog('Ping sent', 'Teammates were pinged.') }
      function stats() { gql('query Stats { stats { count } }'); openDialog('Stats', 'Twelve open tasks.') }
      function rename() { gql('mutation Rename { rename(name: "Next") { id } }'); openDialog('Renamed', 'The project was renamed.') }
    </script>`),
  // Row 1 is disabled and every row has its own classes (zebra stripes, active state, hashed names).
  '/rows': page('Rows', `<ul class="list">
    <li class="row odd"><span>Alpha</span> <button class="open odd" aria-haspopup="dialog" disabled onclick="openDialog('Alpha details', 'Alpha record')">Open</button></li>
    <li class="row even"><span>Beta</span> <button class="open even is-active" aria-haspopup="dialog" onclick="openDialog('Beta details', 'Beta record')">Open</button></li>
    <li class="row odd css-9x1"><span>Gamma</span> <button class="open odd css-4k2" aria-haspopup="dialog" onclick="openDialog('Gamma details', 'Gamma record')">Open</button></li>
  </ul>`),
  // An uppercase-styled label (MUI's default) and a label with a hidden shortcut hint and icon.
  '/labels': page('Labels', `<p>Report tools.</p>
    <button style="text-transform: uppercase" aria-haspopup="dialog" onclick="openDialog('Export options', 'Choose a format.')">Export report</button>
    <button onclick="openDialog('Search everything', 'Type to search.')">Search <kbd aria-hidden="true">⌘K</kbd> <svg aria-hidden="true" width="8" height="8"></svg></button>`),
  // Two no-op buttons followed by five toolbar buttons in the same slot: no-ops must not halt the rest.
  '/toolbar': page('Toolbar', `<div class="toolbar"><div class="tool"><button onclick="void 0">Refresh</button></div><div class="tool"><button onclick="void 0">Sync</button></div>${tools.map(([name, words]) =>
    `<div class="tool"><button onclick="openDialog('${name} panel', '${words}')">${name}</button></div>`).join('')}</div>`),
  // Six record cards that all open the same invoice template.
  '/cards': page('Cards', `<section class="cards">${range(1, 6).map(n =>
    `<article class="card"><h3>Invoice #${n}</h3><p>${customers[n - 1]}</p><button onclick="openInvoice(${n})">Invoice #${n}</button></article>`).join('')}</section>
    <script>
      const customers = ${JSON.stringify(customers)}
      function openInvoice(n) { openDialog('Invoice #' + n, 'Invoice ' + n + ' Customer ' + customers[n - 1] + ' Amount ' + n * 40 + ' Due date Status Paid') }
    </script>`),
  // A menu whose second item does nothing: a depth-2 gap.
  '/menu': page('Menu', `<p>Project menu.</p>
    <button aria-haspopup="menu" onclick="document.getElementById('actions').hidden = false">Actions</button>
    <div id="actions" role="menu" aria-label="Project actions" hidden>
      <button role="menuitem" onclick="openDialog('Rename dialog', 'Pick a new name.')">Rename</button>
      <button role="menuitem" onclick="void 0">Pin</button></div>`),
}

test('universal crawler: confirmations, write counting, query caps, shared control lookup and repeat groups', { timeout: 300000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-universal-crawler-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const hits = []
  const server = createServer(async (request, response) => {
    const { pathname, search } = new URL(request.url, 'http://127.0.0.1')
    hits.push(request.method + ' ' + pathname)
    if (/^\/__lib\/[\w-]+\.mjs$/.test(pathname)) {
      response.setHeader('content-type', 'text/javascript')
      return response.end(await readFile(join(project, 'scripts/flow', pathname.slice(7))))
    }
    response.setHeader('content-type', 'text/html; charset=utf-8')
    if (['/pages', '/numbered', '/named', '/filters'].includes(pathname)) {
      return response.end(page(pathname.slice(1) + ' ' + search, `<p>Showing ${search || 'everything'}</p>`))
    }
    response.end(pages[pathname] ?? pages['/'])
  }).listen(0, '127.0.0.1')
  server.on('upgrade', (request, socket) => { hits.push('UPGRADE ' + request.url); socket.destroy() })
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const output = join(root, 'map')
  await exec(process.execPath, [join(project, 'scripts/flow/map.mjs'), root, origin, output, '--presets', 'desktop',
    '--concurrency', '2', '--preview-concurrency', '1'], { timeout: 280000 })
  const map = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
  const previews = JSON.parse(await readFile(join(output, 'previews.json'), 'utf8'))
  const frame = (route, ...labels) => map.frames.find(item => item.route === route && JSON.stringify(item.steps.map(step => step.label)) === JSON.stringify(labels))
  const reached = line => hits.filter(hit => hit === line).length

  for (const item of map.frames) assert.equal(typeof item.writeCount, 'number', item.label + ' says whether it writes')

  // 1. A confirmation is captured and never pressed; a write without one is counted, never sent.
  const confirm = frame('/records', 'Delete draft')
  assert.deepEqual(confirm?.checkpoint, [{ role: 'dialog', label: 'Are you sure?' }])
  assert.equal(confirm.writeCount, 0)
  assert.ok(!map.frames.some(item => item.steps.some(step => step.label === 'Continue')), 'depth 2 never presses Continue inside a confirmation')
  const deleteNow = frame('/records', 'Delete now')
  assert.ok(deleteNow?.writeCount >= 1 && deleteNow.liveAllowed === false, JSON.stringify(deleteNow))
  const saveLater = frame('/records', 'Save later')
  assert.ok(saveLater?.writeCount >= 1 && saveLater.liveAllowed === false, '1 s delayed write is counted: ' + JSON.stringify(saveLater))
  assert.equal(hits.filter(hit => hit.startsWith('DELETE ') || hit === 'POST /api/delayed').length, 0, 'no write reached the server')

  // 2. Destructive GETs after a click are refused and counted, in the crawl and in Pass 2.
  assert.ok(frame('/session', 'Leave workspace')?.writeCount >= 1)
  assert.ok(frame('/session', 'Purge cache')?.writeCount >= 1)
  assert.equal(reached('GET /logout'), 0)
  assert.equal(reached('GET /delete'), 0)

  // 3. Socket sends and GraphQL mutations are writes; a GraphQL query is a read.
  assert.ok(frame('/live', 'Ping teammates')?.writeCount >= 1)
  assert.equal(frame('/live', 'Refresh stats')?.writeCount, 0)
  assert.ok(frame('/live', 'Rename project')?.writeCount >= 1)
  assert.equal(reached('POST /graphql'), 0)
  assert.equal(hits.filter(hit => hit.startsWith('UPGRADE')).length, 0)

  // 4. Query URLs: record-like values collapse, screen keys stay, and each page keeps at most 8.
  const bases = pattern => map.frames.filter(item => !item.steps.length && pattern.test(item.route)).length
  assert.equal(bases(/^\/pages\?page=/), 2)
  assert.equal(bases(/^\/numbered\?tab=/), 5)
  assert.equal(bases(/^\/named\?/), 5)
  assert.equal(bases(/^\/filters\?/), 8)
  assert.ok(map.gaps.some(gap => gap.route === '/pages?page=:id' && gap.skipped === 13))
  assert.ok(map.gaps.some(gap => gap.route === '/filters' && gap.reason === 'Query URLs capped at 8 per page' && gap.skipped === 12))

  // 5 and 6. The mapper, Pass 2 and the Canvas pick the same element: the first enabled row, an
  // uppercase-styled label and a label with a hidden shortcut.
  const row = frame('/rows', 'Open')
  assert.equal(row?.steps[0].nth, 0)
  assert.deepEqual(row.checkpoint, [{ role: 'dialog', label: 'Beta details' }], 'nth 0 is row 2 when row 1 is disabled')
  const upper = frame('/labels', 'EXPORT REPORT')
  const search = frame('/labels', 'Search ⌘K')
  assert.deepEqual(upper?.checkpoint, [{ role: 'dialog', label: 'Export options' }])
  assert.deepEqual(search?.checkpoint, [{ role: 'dialog', label: 'Search everything' }])
  for (const item of [row, upper, search, deleteNow, frame('/session', 'Leave workspace')]) {
    assert.ok(previews[item.id]?.desktop?.fixed, item.label + ' replayed in Pass 2: ' + JSON.stringify(previews[item.id]))
  }
  const browser = await chromium.launch({ headless: true, ...(process.env.INSPECTOR_BROWSER ? { executablePath: process.env.INSPECTOR_BROWSER } : {}) })
  t.after(() => browser.close())
  const tab = await browser.newPage()
  await tab.goto(origin + '/rows')
  assert.equal(await tab.evaluate(async step => (await import('/__lib/replay.mjs')).findControl(document, step)?.closest('li').querySelector('span').textContent, row.steps[0]), 'Beta')
  await tab.goto(origin + '/labels')
  assert.deepEqual(await tab.evaluate(async steps => {
    const { findControl } = await import('/__lib/replay.mjs')
    return steps.map(step => findControl(document, step)?.textContent.trim().slice(0, 13))
  }, [upper.steps[0], search.steps[0]]), ['Export report', 'Search ⌘K'])

  // 7. Open two, then decide: different toolbar panels keep going; alike record cards stop at two.
  assert.equal(map.frames.filter(item => item.route === '/toolbar' && item.steps.length).length, 5)
  assert.ok(!map.gaps.some(gap => gap.route === '/toolbar' && gap.reason === 'Similar items not opened'))
  assert.equal(map.frames.filter(item => item.route === '/cards' && item.steps.length).length, 2)
  assert.ok(map.gaps.some(gap => gap.route === '/cards' && gap.reason === 'Similar items not opened' && gap.skipped === 4), JSON.stringify(map.gaps.filter(gap => gap.route === '/cards')))

  // 8. A depth-2 control that opens nothing is a gap, not a silent drop.
  assert.ok(frame('/menu', 'Actions', 'Rename'))
  assert.ok(map.gaps.some(gap => gap.route === '/menu' && gap.action === 'Pin' && gap.depth === 2 && gap.reason === 'No distinct state appeared after activation' &&
    JSON.stringify(gap.path) === '["Actions","Pin"]'), JSON.stringify(map.gaps.filter(gap => gap.route === '/menu')))
})
