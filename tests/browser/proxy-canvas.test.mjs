import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fixture, freePort } from './fixtures/proxy-project.mjs'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)
// Layers opens on a folded flow overview: drill into the flow that holds a row before clicking it.
async function openLayerFlow(page, flowKey) {
  const flow = page.locator('[aria-roledescription="flow"][data-outline-key="flow:' + flowKey + '"]')
  if (await flow.getAttribute('aria-expanded') !== 'true') await flow.locator(':scope > .workspace-layer-line .workspace-layer-caret').click()
}

test('slot-in HTTP app opens two Canvas screens and a menu, shares edits across restart, and isolates port reuse', { timeout: 120000 }, async t => {
  const { root, origin, target, env, create, open } = await fixture(t)
  const { repo, app } = await create('first')
  const canvas = join(root, 'canvas')
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  const step = { role: 'button', label: 'Options', inMain: true }
  const frames = [['home', '/', 'Home'], ['checkout', '/checkout', 'Checkout'], ['menu', '/', 'Options']].map(([id, route, label]) => ({
    id, route, label, heading: route === '/' ? 'Home' : 'Checkout', steps: id === 'menu' ? [step] : [],
    checkpoint: id === 'menu' ? [{ role: 'menu', label: 'Options' }] : [], checkpointVersion: 2,
  }))
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: target, frames, connections: [], viewport: { width: 900, height: 600 } }))
  const launcher = await open(repo, ['--approve-commands', '--canvas', canvas])
  assert.equal(launcher.ready.mode, 'proxy-canvas')
  await assert.rejects(exec(process.execPath, ['scripts/flow/open.mjs', repo, '--port', String(await freePort())], { env }), /already owns the helper/)
  const address = origin + '/__inspector-flow/'
  assert.equal(launcher.ready.url, address)
  const alias = await fetch(origin.replace('localhost', '127.0.0.1') + '/checkout', { redirect: 'manual' })
  assert.equal(alias.headers.get('location'), origin + '/checkout')
  const reused = await exec(process.execPath, ['scripts/flow/open.mjs', address.replace('localhost', '127.0.0.1')], { env })
  assert.equal(JSON.parse(reused.stdout).url, address)
  assert.equal(JSON.parse(reused.stdout).reused, true)
  const headers = (await fetch(origin)).headers
  assert.equal(headers.get('content-security-policy'), "script-src 'self'; frame-ancestors 'self'; object-src 'none'")
  assert.equal(headers.get('x-frame-options'), 'SAMEORIGIN')
  assert.equal(headers.get('x-content-type-options'), 'nosniff')
  assert.equal((await fetch(origin + '/session', { method: 'POST', headers: { origin: 'http://foreign.invalid' } })).status, 403)

  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } })
  page.setDefaultTimeout(9000)
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      return attach.call(this, this.id === 'localhost-inspector' ? { ...options, mode: 'open' } : options)
    }
  })
  await page.goto(origin)
  assert.equal(await page.evaluate(async () => (await fetch('/session', { method: 'POST' })).status), 200)
  await page.reload()
  await page.getByText('Signed in').waitFor()
  const view = address + '#context=1&frame=home&page=%2F&view=canvas'
  page.on('pageerror', error => t.diagnostic(error.message))
  await page.goto(view)
  await page.locator('body[data-workspace-ready]').waitFor()
  await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  const frame = page.frameLocator('#app-preview')
  const focus = async id => {
    await openLayerFlow(page, id === 'checkout' ? '/checkout' : '/')
    await page.locator('[data-outline-key="frame:' + id + '"] > .workspace-layer-line').click()
  }
  await focus('checkout')
  await frame.getByRole('heading', { name: 'Checkout' }).waitFor()
  await focus('menu')
  await frame.getByRole('menuitem', { name: 'Details' }).waitFor()
  // Checkout has no alternate menu state, so its preview can also replay standalone.
  await focus('checkout')
  await frame.getByRole('heading', { name: 'Checkout' }).waitFor()
  await page.locator('#app-preview[data-inspector-document]').waitFor()
  await frame.getByText('Signed in').waitFor()
  await frame.locator('body[data-connected]').waitFor()
  await frame.locator('output').evaluate(async node => {
    node.dataset.witness = 'live'
    await fetch('/hmr-update')
  })
  await frame.locator('output[data-witness="live"]').filter({ hasText: 'new' }).waitFor()
  const title = frame.getByRole('heading', { name: 'Checkout' })
  await title.click({ modifiers: ['Meta'] })
  const dock = page.locator('#localhost-inspector-dock')
  const size = dock.getByRole('spinbutton', { name: 'Font size', exact: true })
  await size.fill('28')
  await size.press('Enter')
  const atSize = px => page.waitForFunction(px => {
    const doc = document.querySelector('#app-preview').contentDocument
    return doc.defaultView.getComputedStyle(doc.querySelector('h1')).fontSize === px
  }, px, { timeout: 8000 })
  await atSize('28px')
  await dock.locator('#edits-tab').click()
  await dock.getByRole('button', { name: 'Show original', exact: true }).click()
  await atSize('20px')
  await dock.getByRole('button', { name: 'Show previews', exact: true }).click()
  await atSize('28px')
  const message = async (endpoint, msg) => {
    const response = await fetch(address + endpoint, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(msg) })
    const data = await response.json()
    assert.equal(response.status, 200, JSON.stringify(data))
    return data.value
  }
  const load = endpoint => message(endpoint, { type: 'load', route: '/checkout' })
  const edits = (await load('workspace-inspector')).edits
  assert.equal(edits.length, 1)
  assert.deepEqual((await load('proxy-api')).edits, edits)
  const posture = await message('workspace-inspector', { type: 'applyStatus' })
  assert.equal(posture.allowDirectWrite, false)
  assert.equal(posture.allowAiFallback, false)

  await page.getByRole('button', { name: 'Draw rectangle' }).click()
  const left = await page.locator('#viewport').evaluate(node => node.getBoundingClientRect().left)
  await page.mouse.click(left + 120, 140)
  await page.locator('#canvas-sketch .sketch-rectangle').waitFor()
  await page.locator('#sketch-save').waitFor({ state: 'hidden' })
  const feedback = async () => {
    await page.locator('#workspace-sidebar').getByRole('button', { name: 'Variables', exact: true }).click()
    await page.locator('#design-system-sheet').getByRole('button', { name: 'Open feedback for Button', exact: true }).click()
  }
  await feedback()
  await page.getByRole('textbox', { name: /Feedback for Button/ }).fill('Check spacing on checkout')
  await page.getByRole('button', { name: 'Send', exact: true }).click()
  const comment = page.getByRole('log', { name: /Feedback on Button/ }).getByText('Check spacing on checkout')
  await comment.waitFor()
  await page.goto('about:blank')
  await launcher.stop()
  // --page-only: open the same upstream as a single page and undo there.
  const single = await open(repo, ['--page-only'])
  assert.equal(single.ready.mode, 'proxy')
  assert.deepEqual((await load('proxy-api')).edits, edits)
  await page.goto(origin + '/checkout')
  await page.waitForFunction(() => getComputedStyle(document.querySelector('h1')).fontSize === '28px')
  await page.getByRole('heading', { name: 'Checkout' }).click({ modifiers: ['Meta'] })
  await page.locator('#localhost-inspector #edits-tab').click()
  await page.getByRole('button', { name: 'Undo last preview', exact: true }).click()
  await page.waitForFunction(() => getComputedStyle(document.querySelector('h1')).fontSize === '20px')
  await page.goto('about:blank')
  await single.stop()
  await exec(process.execPath, ['scripts/flow/canvas.mjs', 'bind', canvas, app], { env })
  const reopened = await open(repo, [])
  assert.equal(reopened.ready.mode, 'proxy-canvas')
  await page.goto(view)
  await page.locator('#canvas-sketch .sketch-rectangle').waitFor()
  if (await page.getByRole('button', { name: 'Open Inspector', exact: true }).isVisible())
    await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
  await feedback()
  await comment.waitFor()
  assert.deepEqual((await load('workspace-inspector')).edits, [])
  await page.goto('about:blank')
  await reopened.stop()
  const other = await create('second')
  const isolated = await open(other.repo, ['--approve-commands'])
  const fresh = await load('proxy-api')
  assert.equal(fresh.revision, 0)
  assert.deepEqual(fresh.edits, [])
  assert.notEqual((await message('proxy-api', { type: 'check' })).id, JSON.parse(await readFile(join(canvas, 'paired-helper.local.json'))).id)
  await isolated.stop()
})

test('mapper gives redirected protected pages zero credit and visits only router-listed checkout', { timeout: 60000 }, async t => {
  const { root, create, open, target } = await fixture(t)
  const { repo, app } = await create('map-app')
  await open(repo, ['--approve-commands'])
  const out = join(root, 'captured')
  await exec(process.execPath, ['scripts/flow/map.mjs', app, target, out, '--presets', 'desktop', '--trigger-limit', '1'])
  const { frames, coverage, gaps } = JSON.parse(await readFile(join(out, 'map.json')))
  assert.equal(coverage.staticRoutesTotal, 4)
  assert.equal(coverage.staticRoutesCaptured, 2)
  assert.deepEqual([...new Set(frames.map(row => row.route))].sort(), ['/', '/checkout', '/login'])
  assert.ok(gaps.some(row => row.route === '/protected' && row.reason.includes('/login')))
  const paths = await (await fetch(target + '/paths')).json()
  assert.ok(paths.includes('/protected') && paths.includes('/checkout'))
  assert.ok(!paths.includes('/logout') && !paths.includes('/confirm'))
})
