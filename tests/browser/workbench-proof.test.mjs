import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { freePort } from './fixtures/proxy-project.mjs'

const project = fileURLToPath(new URL('../../', import.meta.url))
const innerAsset = url => /^\/(canvas|design-system|inspector-assets)\//.test(URL.parse(url)?.pathname ?? '')

// Starts a detached process group and resolves its first stdout line as JSON.
async function launch(t, command, args, env) {
  const child = spawn(command, args, { cwd: project, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGTERM')
    await closed
  }
  t.after(stop)
  const [line] = await Promise.race([once(createInterface({ input: child.stdout }), 'line'), closed.then(() => { throw Error(stderr) })])
  return { ready: JSON.parse(line), stop }
}

test('Outer Lathe edits the workbench Canvas, Inspector panel and Design System Sheet through Proxy-Canvas', { timeout: 180000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-workbench-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state'), INSPECTOR_CANVAS_HOME: join(root, 'links') }
  const workbench = await launch(t, process.execPath, ['scripts/workbench/serve.mjs', '--port', '0'], env)
  const target = workbench.ready.origin
  const canvas = join(root, 'canvas')
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  const frames = [['canvas', '/canvas', 'Canvas'], ['inspector', '/inspector', 'Inspector panel'], ['design-system', '/design-system', 'Design System']]
    .map(([id, route, label]) => ({ id, route, label, steps: [], checkpoint: [] }))
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ projectName: 'Lathe workbench', origin: target, frames, connections: [],
    viewport: { width: 1280, height: 800 } }))
  const port = await freePort()
  const outer = await launch(t, 'npm', ['run', '--silent', 'open', '--', target, '--app', project, '--canvas', canvas, '--port', String(port)], env)
  assert.equal(outer.ready.mode, 'proxy-canvas')
  const address = outer.ready.url
  const origin = new URL(address).origin

  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } })
  page.setDefaultTimeout(10000)
  // As in the Proxy-Canvas test, Outer Lathe's own panel opens its shadow root for Playwright locators.
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      return attach.call(this, this.id === 'localhost-inspector' ? { ...options, mode: 'open' } : options)
    }
  })
  const errors = []
  page.on('pageerror', error => errors.push('pageerror: ' + error.message))
  page.on('console', message => {
    if (message.type() !== 'error') return
    // Chromium logs each 404 as a console error; previews.json is absent by design on both canvases.
    const resource = URL.parse(message.location().url)?.pathname ?? ''
    if (message.text().startsWith('Failed to load resource') && resource.endsWith('/previews.json')) return
    errors.push('console: ' + message.text() + ' @ ' + message.location().url)
  })
  // Step 3 evidence: which script started each request to Outer Lathe's journal endpoint.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  const journalRequests = { total: 0, outer: 0, inner: [] }
  cdp.on('Network.requestWillBeSent', ({ request, initiator }) => {
    if (URL.parse(request.url)?.pathname !== '/__inspector-flow/workspace-inspector') return
    journalRequests.total++
    const scripts = []
    for (let stack = initiator.stack; stack; stack = stack.parent) scripts.push(...stack.callFrames.map(frame => frame.url))
    if (scripts.some(innerAsset)) journalRequests.inner.push(request.url + ' from ' + scripts.filter(innerAsset).join(', '))
    else if (scripts.some(url => URL.parse(url)?.pathname.startsWith('/__inspector-flow/'))) journalRequests.outer++
  })

  const journal = async route => {
    const response = await fetch(address + 'workspace-inspector', { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'load', route }) })
    const data = await response.json()
    assert.equal(response.status, 200, JSON.stringify(data))
    return data.value.edits
  }
  const dock = page.locator('#localhost-inspector-dock')
  const app = page.frameLocator('#app-preview')
  const frameMarker = { canvas: '#flow-toggle', inspector: '#workbench-panel-dock', 'design-system': '#workbench-sources' }
  async function open(id, path, reload = false) {
    if (reload) await page.reload()
    else if (page.url() === 'about:blank') await page.goto(address + '#context=1&frame=' + id + '&view=canvas')
    await page.locator('body[data-workspace-ready]').waitFor()
    const button = page.getByRole('button', { name: 'Open Inspector', exact: true })
    if (await button.isVisible()) await button.click()
    await page.locator('[data-outline-key="frame:' + id + '"] > .workspace-layer-line').click()
    await page.waitForFunction(([expectedPath, selector]) => {
      const frame = document.querySelector('#app-preview')
      return frame?.hasAttribute('data-inspector-document') && frame.contentDocument?.location.pathname === expectedPath && Boolean(frame.contentDocument.querySelector(selector))
    }, [path, frameMarker[id]])
    // Resolves with Outer Lathe's restoration outcome once saved previews have been tried.
    const host = page.locator('#localhost-inspector-dock > #localhost-inspector:is([data-preview-restoration="ready"], [data-preview-restoration="unavailable"])')
    await host.waitFor({ state: 'attached' })
    return host.getAttribute('data-preview-restoration')
  }
  // A computed style in the active preview, optionally inside the renamed panel's open shadow root.
  const probe = ([selector, property, inPanel, expected]) => {
    const doc = document.querySelector('#app-preview').contentDocument
    const node = (inPanel ? doc.querySelector('#workbench-inspector-panel')?.shadowRoot : doc)?.querySelector(selector)
    const value = node ? getComputedStyle(node).getPropertyValue(property) : null
    return expected === undefined ? value : value === expected
  }
  const style = target => page.evaluate(probe, target)
  const styleBecomes = (target, value) => page.waitForFunction(probe, [...target, value])
  async function edit(locator, name, value) {
    await locator.click({ modifiers: ['Meta'], position: { x: 2, y: 2 } })
    const field = dock.getByRole('spinbutton', { name, exact: true })
    await field.fill(String(value))
    await field.press('Enter')
  }
  async function undoLast() {
    await dock.locator('#edits-tab').click()
    await dock.getByRole('button', { name: 'Undo last preview', exact: true }).click()
    await dock.locator('#design-tab').click()
  }
  // The live preview lands before its save finishes; wait for the journal to hold the paired entries.
  async function saved(route, count) {
    let edits = await journal(route)
    for (let tries = 0; edits.length < count && tries < 40; tries++) {
      await page.waitForTimeout(100)
      edits = await journal(route)
    }
    return edits.map(entry => [entry.target.id, entry.property, entry.requested])
  }

  // 1. Canvas chrome: edit a real toolbar button, reload to restore it, then Undo.
  assert.equal(await open('canvas', '/canvas/'), 'ready')
  // The inner Canvas accepted its map (origin from the proxy Referer) and never claims a journal.
  await app.locator('body[data-workspace-ready]').waitFor()
  assert.equal(await app.locator('body[data-canvas-editor]').count(), 0)
  const toggle = ['#flow-toggle', 'padding-left', false]
  const toggleBefore = await style(toggle)
  await edit(app.locator('#flow-toggle'), 'Horizontal padding', 17)
  await styleBecomes(toggle, '17px')
  assert.deepEqual(await saved('/canvas/', 2), [['flow-toggle', 'padding-left', '17px'], ['flow-toggle', 'padding-right', '17px']])
  assert.equal(await open('canvas', '/canvas/', true), 'ready')
  await styleBecomes(toggle, '17px')
  await app.locator('#flow-toggle').click({ modifiers: ['Meta'], position: { x: 2, y: 2 } })
  await undoLast()
  await styleBecomes(toggle, toggleBefore)
  assert.deepEqual(await journal('/canvas/'), [])

  // 2. Inspector panel: Command-click a control inside the open shadow root, edit, Undo, then measure reload.
  assert.equal(await open('inspector', '/inspector'), 'ready')
  const designTab = app.locator('#workbench-inspector-panel').locator('#design-tab')
  const tab = ['#design-tab', 'padding-left', true]
  const tabBefore = await style(tab)
  await edit(designTab, 'Horizontal padding', 19)
  await styleBecomes(tab, '19px')
  await undoLast()
  await styleBecomes(tab, tabBefore)
  assert.deepEqual(await journal('/inspector'), [])
  await edit(designTab, 'Horizontal padding', 21)
  await styleBecomes(tab, '21px')
  assert.deepEqual(await saved('/inspector', 2), [['design-tab', 'padding-left', '21px'], ['design-tab', 'padding-right', '21px']])
  // Trap 5, measured: preview recovery looks targets up with document.querySelectorAll, which does not enter
  // shadow roots. After reload the saved edit stays in the journal but is not reapplied, and Outer Lathe says so.
  assert.equal(await open('inspector', '/inspector', true), 'unavailable')
  await designTab.waitFor()
  await dock.getByText('Some saved previews could not be restored.', { exact: true }).waitFor()
  assert.equal(await style(tab), tabBefore)
  assert.equal((await journal('/inspector')).length, 2)
  await designTab.click({ modifiers: ['Meta'], position: { x: 2, y: 2 } })
  await undoLast()
  await styleBecomes(tab, tabBefore)
  assert.deepEqual(await journal('/inspector'), [])

  // 5. Outer Layers lists the renamed panel host as the dock's child.
  assert.deepEqual(await app.locator('#workbench-panel-dock > *').evaluateAll(nodes => nodes.map(node => node.id)), ['workbench-inspector-panel'])
  const layers = page.locator('#workspace-sidebar')
  const pageRow = layers.locator('[role="treeitem"][aria-level="2"][aria-label="Inspector panel"]')
  if (await pageRow.getAttribute('aria-expanded') === 'false') await pageRow.locator('.workspace-layer-caret').click()
  const dockRow = layers.getByRole('treeitem', { name: 'Workbench panel dock', exact: true })
  await dockRow.waitFor()
  if (await dockRow.getAttribute('aria-expanded') === 'false') await dockRow.locator('.workspace-layer-caret').click()
  const rows = await layers.getByRole('treeitem').evaluateAll(nodes => nodes.map(node => [node.getAttribute('aria-level'), node.getAttribute('aria-label')]))
  const dockIndex = rows.findIndex(([, label]) => label === 'Workbench panel dock')
  assert.deepEqual(rows.slice(dockIndex, dockIndex + 2), [['3', 'Workbench panel dock'], ['4', 'Group']])

  // 4. Every page ran without runtime errors once Outer Lathe attached.
  assert.equal(await open('design-system', '/design-system/'), 'ready')
  await app.locator('#design-system-sheet .ds-board').first().waitFor()
  assert.deepEqual(errors, [])

  // 3. No inner page script reached Outer Lathe's journal endpoint; Outer Lathe's own editor did.
  t.diagnostic('Journal requests: ' + journalRequests.total + ', from Outer Lathe scripts: ' + journalRequests.outer)
  assert.deepEqual(journalRequests.inner, [])
  assert.ok(journalRequests.total > 0)
  assert.equal(journalRequests.outer, journalRequests.total, 'Every journal request is attributed to an Outer Lathe script')
})
