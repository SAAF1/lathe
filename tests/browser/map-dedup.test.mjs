import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { project } from '../../scripts/check-modules.mjs'

const exec = promisify(execFile)

// A div sidebar (no <main>) repeats one Account menu on every page. Opening it hides
// the page body, as modal menus do, so closing it un-hides the page's selected tab.
const shell = (title, content) => `<!doctype html><title>${title}</title>
  <style>@media (max-width: 600px) { #tasks-status { display: none } }</style>
  <div class="sidebar">
    <a href="/tasks">Tasks</a><a href="/users">Users</a><a href="/reports">Reports</a><a href="/Admin">Admin</a><a href="/Welcome">Welcome</a>
    <a href="/products?category=a">Products A</a><a href="/products?category=b">Products B</a>
    <a href="/unknown-one">Unknown one</a><a href="/unknown-two">Unknown two</a>
    <button aria-haspopup="menu" onclick="document.getElementById('account').hidden = false; document.getElementById('body').setAttribute('aria-hidden', 'true')">Account</button>
    <div id="account" role="menu" aria-label="Account menu" hidden>
      <button role="menuitem" onclick="closeAccount(); document.getElementById('profile').showModal()">Profile</button>
      <button role="menuitem" onclick="closeAccount()">Switch team</button>
    </div>
    <dialog id="profile" aria-label="Profile settings">Profile form for Ada Lovelace</dialog>
  </div>
  <div id="body">
    <div role="tablist"><button role="tab" aria-selected="true" aria-controls="panel">Overview</button></div>
    <div id="panel" role="tabpanel">${content}</div>
  </div>
  <script>function closeAccount() { document.getElementById('account').hidden = true; document.getElementById('body').removeAttribute('aria-hidden') }</script>`

const menu = (id, name, label, items) => `<button id="${id}" aria-haspopup="menu" onclick="document.getElementById('${id}-menu').hidden = false">${name}</button>
  <div id="${id}-menu" role="menu" aria-label="${label}" hidden>${items.map(item => '<p>' + item + '</p>').join('')}</div>`

const pages = {
  '/': () => shell('Home', '<h1>Home</h1><p>Welcome to the synthetic workspace.</p>'),
  '/reports': () => shell('Home', '<h1>Home</h1><p>Welcome to the synthetic workspace.</p>') +
    '<script>setTimeout(() => { document.title = "Reports"; document.getElementById("panel").innerHTML = "<h1>Reports</h1><p>Quarterly synthetic report numbers.</p>" }, 1600)</script>',
  '/tasks': () => shell('Tasks', '<h1>Tasks</h1><p>Five synthetic tasks.</p>' +
    menu('tasks-view', 'View', 'View options', ['Board', 'Timeline']) + menu('tasks-status', 'Status', 'Status filter', ['Todo', 'Done'])),
  '/users': () => shell('Users', '<h1>Users</h1><p>Three synthetic users.</p>' +
    menu('users-view', 'View', 'View options', ['Grid', 'Table']) + menu('users-status', 'Status', 'Status filter', ['Active', 'Invited'])),
  '/user/login': () => '<!doctype html><title>Sign in</title><h1>Sign in</h1><p>Email and password for the synthetic workspace.</p>',
}

test('mapper keeps one copy of repeated screens and states, but keeps same-named menus with different content', { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-map-dedup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const output = join(root, 'map')
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (['/Admin', '/Welcome'].includes(url.pathname)) {
      return response.writeHead(302, { location: '/user/login?redirect=' + encodeURIComponent(url.pathname) }).end()
    }
    response.setHeader('content-type', 'text/html; charset=utf-8')
    if (url.pathname === '/products') {
      const category = url.searchParams.get('category')
      return response.end(`<!doctype html><title>Products</title><h1>Products</h1><p>Synthetic category ${category} items.</p>`)
    }
    // A fallback page answers unknown routes with the home screen, as SPA hosts do.
    response.end((pages[url.pathname] ?? pages['/'])())
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  const origin = 'http://127.0.0.1:' + server.address().port

  const { stdout } = await exec(process.execPath, [join(project, 'scripts/flow/map.mjs'), root, origin, output, '--presets', 'desktop,phone'],
    { timeout: 110000 })
  const { frames, connections, coverage, gaps } = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
  const bases = frames.filter(frame => !frame.steps.length)
  assert.deepEqual(bases.map(frame => frame.route).sort(),
    ['/', '/products?category=a', '/products?category=b', '/reports', '/tasks', '/user/login', '/users'],
    'redirect echoes collapse to /user/login, slow /reports is kept, products queries stay separate, fallback pages add no card')
  const home = bases.find(frame => frame.route === '/')
  assert.deepEqual([...home.alsoOn].sort(), ['/unknown-one', '/unknown-two'], 'identical fallback pages are listed on the kept screen')
  assert.deepEqual(gaps.filter(gap => gap.reason === 'Same screen as /').map(gap => gap.route).sort(), ['/unknown-one', '/unknown-two'],
    'dropped duplicate base routes are recorded as explicit gaps')
  assert.ok(connections.some(edge => edge.to === home.id && edge.action === 'Unknown one'), 'links to a fallback page join the kept screen')

  const labelled = label => frames.filter(frame => frame.label === label)
  for (const label of ['View', 'Status']) {
    assert.deepEqual(labelled(label).map(frame => frame.route).sort(), ['/tasks', '/users'], label + ' opens different content on each list page')
  }
  const account = labelled('Account')
  assert.equal(account.length, 1, 'the repeated sidebar menu is captured once')
  assert.equal(account[0].alsoOn.length, 3)
  assert.deepEqual([account[0].route, ...account[0].alsoOn].sort(), ['/', '/reports', '/tasks', '/users'])
  const profile = labelled('Profile')
  assert.equal(profile.length, 1, 'depth 2 runs only under the kept copy')
  assert.deepEqual(profile[0].steps.map(step => step.label), ['Account', 'Profile'])
  assert.equal(labelled('Switch team').length, 0, 'closing the menu back to the base page is not a new state')
  assert.ok(coverage.duplicateStatesSkipped >= 2 && coverage.duplicateScreensSkipped >= 2)

  const previews = JSON.parse(await readFile(join(output, 'previews.json'), 'utf8'))
  const tasksStatus = labelled('Status').find(frame => frame.route === '/tasks')
  assert.equal(previews[tasksStatus.id].phone.unavailable, 'hidden-control')
  assert.match(stdout, /Control is hidden on the base screen at this size/, 'the phone base screen marked the hidden control without a reload')
})
