import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { startProxyHost } from '../../scripts/flow/proxy-host.mjs'

const exec = promisify(execFile)
const helperPath = new URL('../../local-helper.mjs', import.meta.url).pathname
const fixtureDir = '/tmp/localhost-inspector-parcel-fixture'

async function freePort() {
  const srv = createServer()
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok))
  const { port } = srv.address()
  await new Promise(ok => srv.close(ok))
  return port
}

async function waitForHttp(url, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch { /* wait */ }
    await new Promise(ok => setTimeout(ok, 150))
  }
  throw Error('Timed out waiting for ' + url)
}

test('real Parcel 2.13 + React 18.3.1 + Tailwind v4 proxied round trip: CSS edit, verified local string and boolean edits, Snapshot Undo, and abstentions', {
  skip: !existsSync(join(fixtureDir, 'package.json')) && 'Disposable Parcel fixture not present in /tmp',
}, async () => {
  const { resetFixtureSources } = await import(join(fixtureDir, 'setup.mjs'))
  await resetFixtureSources(fixtureDir)
  const portalPath = join(fixtureDir, 'src', 'pages', 'PortalPage.tsx')
  const originalPortal = await readFile(portalPath, 'utf8')

  const stateDir = await mkdtemp(join(tmpdir(), 'li-parcel-proof-'))
  const upstreamPort = await freePort()
  const listenPort = await freePort()
  const helperPort = await freePort()

  let parcelProc
  let helperProc
  let proxy
  let browser
  try {
    // Run Parcel with --hmr-port === --port so Parcel serves HTTP + HMR WS on one upstream port!
    parcelProc = spawn(join(fixtureDir, 'node_modules', '.bin', 'parcel'), [
      'src/index.html',
      '--port', String(upstreamPort),
      '--hmr-port', String(upstreamPort),
      '--no-cache',
    ], { cwd: fixtureDir, stdio: ['ignore', 'pipe', 'pipe'] })
    await waitForHttp(`http://127.0.0.1:${upstreamPort}/`)

    // Bind local-helper to the REAL upstream Parcel port with --no-ai
    await exec(process.execPath, [helperPath, stateDir, 'bind', String(upstreamPort), fixtureDir, '--no-ai'])

    helperProc = spawn(process.execPath, [helperPath, stateDir, 'serve', '--no-ai'], {
      env: { ...process.env, INSPECTOR_HELPER_PORT: String(helperPort) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await new Promise((resolve, reject) => {
      helperProc.stdout.on('data', chunk => { if (String(chunk).includes('listening')) resolve() })
      helperProc.on('exit', code => reject(Error('Helper exited early: ' + code)))
    })

    // Start loopback proxy on http://localhost:<listenPort> -> upstream Parcel
    proxy = await startProxyHost({
      listenHost: 'localhost',
      listenPort,
      targetHost: '127.0.0.1',
      targetPort: upstreamPort,
      stateDir,
      helperPort,
      allowDirectWrite: true,
      noAi: true,
    })

    browser = await launchBrowser({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    const page = await context.newPage()
    await page.addInitScript(() => {
      const attachShadow = Element.prototype.attachShadow
      Element.prototype.attachShadow = function (init) {
        return attachShadow.call(this, this.id === 'localhost-inspector' ? { ...init, mode: 'open' } : init)
      }
    })

    const wsUrls = []
    const pageErrors = []
    let navigations = 0
    let apiRequests = 0
    page.on('websocket', ws => wsUrls.push(ws.url()))
    page.on('pageerror', err => pageErrors.push(err.message))
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++ })
    page.on('request', req => { if (new URL(req.url()).pathname === '/api/items') apiRequests++ })

    await page.goto(`http://localhost:${listenPort}/`, { waitUntil: 'domcontentloaded' })
    await page.locator('[data-testid="layout-box"]').waitFor({ timeout: 10_000 })
    await page.waitForFunction(() => document.querySelector('[data-testid="api-count"]')?.textContent === '1', { timeout: 10_000 })
    await page.waitForFunction(() => Boolean(window.phaseAInspectorReady), { timeout: 10_000 })
    await page.evaluate(() => window.phaseAInspectorReady)
    const inspector = page.locator('#localhost-inspector')
    await inspector.waitFor({ state: 'attached', timeout: 10_000 })

    const initialNavigations = navigations
    // Verify HMR WebSocket connected to the PROXY origin!
    assert.ok(wsUrls.some(url => url.startsWith(`ws://localhost:${listenPort}`)),
      'Expected HMR WebSocket to connect through proxy, saw: ' + JSON.stringify(wsUrls))
    assert.ok(proxy.getStats().wsUpgrades >= 1, 'Expected proxy wsUpgrades >= 1, got ' + JSON.stringify(proxy.getStats()))

    // Establish live interactive state that must survive Fast Refresh
    await page.locator('[data-testid="live-toggle"]').check()
    await page.locator('[data-testid="live-input"]').fill('keep-state-alive')
    assert.equal(await page.locator('[data-testid="neighbor-btn"]').getAttribute('data-variant'), 'default')

    const cmdClick = async (selector, opts = {}) => {
      await page.locator(selector).click({ modifiers: ['Meta'], ...opts })
      await inspector.locator('#inspector-panel').waitFor({ state: 'visible', timeout: 8_000 })
    }

    // 1. CORE PROOF: Tailwind v4 spacing edit on layout-box -> Save now -> proxied Fast Refresh -> Undo
    await cmdClick('[data-testid="layout-box"]', { position: { x: 4, y: 4 } })
    const gapInput = inspector.getByRole('spinbutton', { name: 'Gap', exact: true })
    await gapInput.waitFor()
    await gapInput.fill('24')
    await gapInput.press('Enter')
    await inspector.getByRole('tab', { name: /Edits 1/ }).click()
    await inspector.locator('#apply-source').click()
    await inspector.locator('#source-apply-status').waitFor({ state: 'visible', timeout: 8_000 })
    await page.waitForFunction(() => {
      const text = document.querySelector('#localhost-inspector')?.shadowRoot?.querySelector('#source-apply-status')?.textContent ?? ''
      return Boolean(text) && !text.includes('Saving')
    }, { timeout: 8_000 })
    const applyMsg = await inspector.locator('#source-apply-status').textContent()
    assert.ok(!applyMsg.includes('Could not save') && !applyMsg.includes('skipped'), 'Unexpected apply status: ' + applyMsg)

    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="layout-box"]')).gap === '24px')
    assert.match(await readFile(portalPath, 'utf8'), /gap-6/)
    assert.equal(await page.locator('[data-testid="live-toggle"]').isChecked(), true)
    assert.equal(await page.locator('[data-testid="live-input"]').inputValue(), 'keep-state-alive')
    assert.equal(await page.locator('[data-testid="api-count"]').textContent(), '1')
    assert.equal(apiRequests, 1)
    assert.equal(navigations, initialNavigations)
    assert.ok(proxy.getStats().wsFramesProxied >= 1, 'Expected proxied HMR frames after edit')

    // Undo Tailwind edit from Source History
    await inspector.locator('#undo-last-source').click()
    await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-testid="layout-box"]')).gap === '8px')
    assert.equal(await readFile(portalPath, 'utf8'), originalPortal)
    assert.equal(await page.locator('[data-testid="live-toggle"]').isChecked(), true)
    assert.equal(await page.locator('[data-testid="api-count"]').textContent(), '1')
    assert.equal(apiRequests, 1)

    // 2. STRETCH PROOF #1: Existing literal variant swap on signout-btn + Undo refreshes Design tab
    await inspector.locator('#design-tab').click()
    await cmdClick('[data-testid="signout-btn"]')
    const variantBtn = inspector.getByRole('button', { name: 'Variant', exact: true })
    await variantBtn.waitFor()
    await variantBtn.click()
    await inspector.getByRole('menuitemradio', { name: 'destructive', exact: true }).click()

    await page.waitForFunction(() => document.querySelector('[data-testid="signout-btn"]')?.getAttribute('data-variant') === 'destructive')
    assert.match(await readFile(portalPath, 'utf8'), /data-testid="signout-btn" variant="destructive"/)
    assert.equal(await page.locator('[data-testid="neighbor-btn"]').getAttribute('data-variant'), 'default')
    assert.equal(await page.locator('[data-testid="live-input"]').inputValue(), 'keep-state-alive')
    assert.equal(apiRequests, 1)
    assert.equal(navigations, initialNavigations)

    await inspector.getByRole('tab', { name: /Edits/ }).click()
    await inspector.locator('#undo-last-source').click()
    await page.waitForFunction(() => document.querySelector('[data-testid="signout-btn"]')?.getAttribute('data-variant') === 'outline')
    assert.equal(await readFile(portalPath, 'utf8'), originalPortal)
    await inspector.locator('#design-tab').click()
    await page.waitForFunction(() => {
      const btn = document.querySelector('#localhost-inspector')?.shadowRoot?.querySelector('button[aria-label="Variant"]')
      return btn?.textContent?.includes('outline')
    }, { timeout: 5_000 })

    // 3. STRETCH PROOF #2: Omitted default prop on save-btn -> inserts size="lg" -> Undo completely removes it!
    await cmdClick('[data-testid="save-btn"]')
    const sizeBtn = inspector.getByRole('button', { name: 'Size', exact: true })
    await sizeBtn.waitFor()
    await sizeBtn.click()
    await inspector.getByRole('menuitemradio', { name: 'lg', exact: true }).click()

    await page.waitForFunction(() => document.querySelector('[data-testid="save-btn"]')?.getAttribute('data-size') === 'lg')
    assert.match(await readFile(portalPath, 'utf8'), /data-testid="save-btn" size="lg"/)
    assert.equal(await page.locator('[data-testid="neighbor-btn"]').getAttribute('data-size'), 'default')

    await inspector.getByRole('tab', { name: /Edits/ }).click()
    await inspector.locator('#undo-last-source').click()
    await page.waitForFunction(() => document.querySelector('[data-testid="save-btn"]')?.getAttribute('data-size') === 'default')
    assert.equal(await readFile(portalPath, 'utf8'), originalPortal)

    await inspector.locator('#design-tab').click()
    const badge = page.getByTestId('status-badge')
    const save = page.getByTestId('save-btn')
    const undoProp = async () => {
      await inspector.getByRole('tab', { name: /Edits/ }).click()
      await inspector.locator('#undo-last-source').click()
      await inspector.locator('#design-tab').click()
    }
    await cmdClick('[data-testid="status-badge"]')
    await inspector.getByRole('button', { name: 'Tone', exact: true }).click()
    await inspector.getByRole('menuitemradio', { name: 'danger', exact: true }).click()
    await page.locator('[data-testid="status-badge"][data-tone="danger"]').waitFor()
    assert.match(await readFile(portalPath, 'utf8'), /tone="danger" pill>/)
    await undoProp()
    await page.locator('[data-testid="status-badge"][data-tone="info"]').waitFor()
    assert.equal(await readFile(portalPath, 'utf8'), originalPortal)

    await cmdClick('[data-testid="save-btn"]')
    const fullWidth = inspector.getByRole('switch', { name: 'Full width' })
    await fullWidth.click()
    await save.and(page.locator('.w-full')).waitFor()
    assert.match(await readFile(portalPath, 'utf8'), /data-testid="save-btn" fullWidth>/)
    await undoProp()
    await save.and(page.locator(':not(.w-full)')).waitFor()
    assert.equal(await readFile(portalPath, 'utf8'), originalPortal)

    await cmdClick('[data-testid="status-badge"]')
    await inspector.getByRole('switch', { name: 'Pill' }).click()
    await badge.and(page.locator(':not(.rounded-full)')).waitFor()
    assert.match(await readFile(portalPath, 'utf8'), /data-testid="status-badge" tone="info">/)
    await undoProp()
    await badge.and(page.locator('.rounded-full')).waitFor()
    assert.equal(await readFile(portalPath, 'utf8'), originalPortal)

    await cmdClick('[data-testid="card"]', { position: { x: 1, y: 1 } })
    const emphasis = inspector.getByRole('button', { name: 'Emphasis' })
    await emphasis.waitFor()
    assert.equal((await emphasis.textContent()).trim(), 'Default')
    await cmdClick('[data-testid="card-copy"]')
    assert.equal(await page.getByTestId('card-copy').evaluate(node =>
      window.LocalhostInspector.locateSource(node)?.component), null)
    await inspector.getByRole('button', { name: 'Emphasis' }).waitFor({ state: 'detached' })
    assert.equal(await page.getByTestId('live-input').inputValue(), 'keep-state-alive')
    assert.equal(await page.getByTestId('live-toggle').isChecked(), true)
    assert.equal(apiRequests, 1)
    assert.equal(navigations, initialNavigations)

    // 4. HONEST UPFRONT ABSTENTION PROOF: dynamic-btn, spread-btn, and repeated .map() row button show read-only labels and leave disk untouched!
    await inspector.locator('#design-tab').click()
    await cmdClick('[data-testid="dynamic-btn"]')
    await inspector.getByText('Set by app data').first().waitFor()
    assert.equal(await inspector.getByText('Set by app data').count(), 2)
    assert.equal(await inspector.getByRole('button', { name: 'Size', exact: true }).count(), 0)

    await cmdClick('[data-testid="spread-btn"]')
    await inspector.getByText('Controlled by parent').first().waitFor()
    assert.equal(await inspector.getByRole('button', { name: 'Variant', exact: true }).count(), 0)

    await cmdClick('[data-testid="row-alpha"] button')
    await inspector.getByText('Repeated list item').first().waitFor()
    assert.equal(await inspector.getByRole('button', { name: 'Size', exact: true }).count(), 0)

    assert.equal(await readFile(portalPath, 'utf8'), originalPortal)
    assert.equal(navigations, initialNavigations)
    assert.equal(apiRequests, 1)
  } finally {
    await browser?.close()
    await proxy?.close()
    helperProc?.kill('SIGTERM')
    parcelProc?.kill('SIGTERM')
    await resetFixtureSources(fixtureDir).catch(() => {})
    await rm(stateDir, { recursive: true, force: true })
  }
})
