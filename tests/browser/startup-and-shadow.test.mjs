import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { project } from '../../scripts/check-modules.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)

async function freePort() {
  const listener = createNetServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  await new Promise(resolve => listener.close(resolve))
  return port
}

async function startCanvas(t, app, port, mapDir) {
  const host = spawn(process.execPath, [join(project, 'scripts/flow/serve.mjs'), app, String(port), mapDir],
    { stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(() => host.kill())
  await Promise.race([once(host.stdout, 'data'), once(host, 'exit').then(([code]) => {
    throw Error('Canvas server failed to start: ' + code)
  })])
}

async function launch(t) {
  const browser = await chromium.launch({ headless: true, ...(process.env.INSPECTOR_BROWSER ? { executablePath: process.env.INSPECTOR_BROWSER } : {}) })
  t.after(() => browser.close())
  return browser.newPage({ viewport: { width: 1200, height: 800 } })
}

test('a canvas that cannot start shows a visible plain-English error with a Reload button', { timeout: 60000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'inspector-startup-error-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const app = join(temp, 'app')
  const mapDir = join(temp, 'map')
  await Promise.all([mkdir(app, { recursive: true }), mkdir(mapDir, { recursive: true })])
  const port = await freePort()
  await Promise.all([
    writeFile(join(app, 'index.html'), '<!doctype html><h1>Home</h1>'),
    // A map from another origin must never open here.
    writeFile(join(mapDir, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', viewport: { width: 400, height: 225 },
      frames: [{ id: 'home', label: 'Home', route: '/', heading: 'Home', image: 'home.png', steps: [], checkpoint: [] }], connections: [] })),
  ])
  await startCanvas(t, app, port, mapDir)
  const page = await launch(t)
  const url = `http://127.0.0.1:${port}/__inspector-flow/`

  const expectStartupError = async pattern => {
    const notice = page.locator('#notice[data-startup-error]')
    await notice.waitFor({ state: 'visible', timeout: 10000 })
    assert.match(await notice.innerText(), pattern)
    assert.match(await notice.innerText(), /Lathe is still running/)
    const box = await notice.boundingBox()
    assert.ok(box.width > 200 && box.height > 60 && box.y > 0 && box.y + box.height < 800, 'the message is on screen, not hidden')
    assert.equal(await notice.getAttribute('role'), 'alert')
    assert.ok(await notice.getByRole('button', { name: 'Reload' }).isVisible())
    assert.equal(await page.locator('body[data-workspace-ready]').count(), 0)
  }

  // The server itself refuses a map from another origin.
  await page.goto(url)
  await expectStartupError(/Could not load map\.json \(HTTP 500\)/)

  // The page keeps its own strict origin check if such a map ever arrives.
  const foreignMap = await readFile(join(mapDir, 'map.json'), 'utf8')
  await page.route('**/__inspector-flow/map.json', route => route.fulfill({ contentType: 'application/json', body: foreignMap }))
  await page.getByRole('button', { name: 'Reload' }).click()
  await expectStartupError(/mapped from http:\/\/127\.0\.0\.1:1, but this page is open at http:\/\/127\.0\.0\.1:\d+/)

  await page.unroute('**/__inspector-flow/map.json')
  await page.route('**/__inspector-flow/map.json', route => route.abort('connectionrefused'))
  await page.reload()
  await expectStartupError(/Could not reach the Lathe server/)
})

// Every word of this app renders inside an open shadow root, so document.body.innerText is empty.
const shadowApp = `<!doctype html><title>Shadow app</title>
<shadow-app></shadow-app>
<script>
customElements.define('shadow-app', class extends HTMLElement {
  connectedCallback() {
    const name = location.pathname === '/about' ? 'About' : 'Home'
    this.attachShadow({ mode: 'open' }).innerHTML =
      '<main><h1>' + name + ' page</h1><p>This text lives inside an open shadow root.</p></main>'
  }
})
</script>`

test('pages that render only inside open shadow roots capture promptly and reopen live', { timeout: 120000 }, async t => {
  const temp = await mkdtemp(join(tmpdir(), 'inspector-shadow-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const app = join(temp, 'app')
  const mapDir = join(temp, 'map')
  await Promise.all([mkdir(app, { recursive: true }), mkdir(mapDir, { recursive: true })])
  await writeFile(join(app, 'index.html'), shadowApp)
  const port = await freePort()
  const origin = 'http://127.0.0.1:' + port
  await startCanvas(t, app, port, mapDir)

  const started = Date.now()
  await exec(process.execPath, [join(project, 'scripts/flow/map.mjs'), temp, origin, mapDir, '--routes', '/,/about', '--presets', 'desktop'],
    { timeout: 90000 })
  const elapsed = Date.now() - started
  const { frames } = JSON.parse(await readFile(join(mapDir, 'map.json'), 'utf8'))
  const bases = frames.filter(frame => !frame.steps.length)
  assert.deepEqual(bases.map(frame => [frame.route, frame.status]).sort(), [['/', 'captured'], ['/about', 'captured']])
  // Before shadow text counted, each route waited out a 25-second body timeout.
  assert.ok(elapsed < 20000, `mapping took ${elapsed} ms`)

  const page = await launch(t)
  await page.goto(origin + '/__inspector-flow/')
  await page.locator('body[data-workspace-ready]').waitFor()
  const shadowHeading = () => page.locator('#app-preview').evaluate(frame =>
    frame.contentDocument?.querySelector('shadow-app')?.shadowRoot?.querySelector('h1')?.textContent ?? '')
  await page.waitForFunction(() => document.querySelector('#app-preview').contentDocument
    ?.querySelector('shadow-app')?.shadowRoot?.querySelector('h1'))
  await page.locator('#flow-toggle').click()
  const about = bases.find(frame => frame.route === '/about')
  const home = bases.find(frame => frame.route === '/')
  await page.locator(`[data-frame="${about.id}"]`).press('Enter')
  await page.locator(`[data-frame="${about.id}"][aria-pressed="true"]`).waitFor({ timeout: 8000 })
  await page.waitForFunction(() => document.querySelector('#app-preview').contentDocument
    ?.querySelector('shadow-app')?.shadowRoot?.querySelector('h1')?.textContent === 'About page', null, { timeout: 8000 })
  await page.locator(`[data-frame="${home.id}"]`).press('Enter')
  await page.locator(`[data-frame="${home.id}"][aria-pressed="true"]`).waitFor({ timeout: 8000 })
  assert.equal(await shadowHeading(), 'Home page')
  const notice = page.locator('#notice')
  assert.ok(await notice.isHidden() || !/Could not reopen/.test(await notice.innerText()), 'the live screen reopened without an error')

  // Fresh load of a tab whose URL still points at a removed frame ID opens the Canvas visibly fitted, not a blank iframe.
  await page.goto('about:blank')
  await page.goto(origin + '/__inspector-flow/#context=1&frame=stale-removed-frame&view=canvas')
  await page.locator('body[data-workspace-ready][data-expanded]').waitFor({ timeout: 8000 })
  assert.equal(await page.locator('.flow-frame').count(), bases.length)
  assert.match(await notice.innerText(), /no longer in this map/)
  assert.ok(!page.url().includes('stale-removed-frame'), 'stale frame ID is cleaned from the URL hash')
  const visibleCanvas = await page.evaluate(() => {
    const preview = document.querySelector('#app-preview')
    const card = document.querySelector('.flow-frame')
    const rect = card.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
    return {
      previewVisibility: getComputedStyle(preview).visibility,
      zoomText: document.querySelector('#zoom')?.value || '',
      inViewport: rect.width > 20 && rect.height > 20 && rect.right > 0 && rect.left < innerWidth && rect.bottom > 0 && rect.top < innerHeight,
      hitInsideCard: Boolean(hit && card.contains(hit)),
    }
  })
  assert.equal(visibleCanvas.previewVisibility, 'hidden')
  assert.match(visibleCanvas.zoomText, /^\d+%$/)
  assert.equal(visibleCanvas.inViewport, true)
  assert.equal(visibleCanvas.hitInsideCard, true, 'blank preview iframe must not cover the fitted canvas cards')
  // Collapsing back to single-screen view from that fallback loads the first mapped route instead of about:blank.
  await page.locator('#flow-toggle').click()
  await page.waitForFunction(() => document.querySelector('#app-preview').contentDocument
    ?.querySelector('shadow-app')?.shadowRoot?.querySelector('h1'), null, { timeout: 8000 })
})
