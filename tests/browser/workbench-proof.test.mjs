import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { workbenchStates } from '../../scripts/workbench/fixtures.mjs'
import { sampleAppInstalled } from '../../scripts/workbench/open.mjs'
import { freePort } from './fixtures/proxy-project.mjs'

const project = fileURLToPath(new URL('../../', import.meta.url))

// Every file under a folder, as path -> content hash.
async function tree(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true })
  const files = entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name)).sort()
  return Object.fromEntries(await Promise.all(files.map(async file =>
    [file.slice(directory.length), createHash('sha256').update(await readFile(file)).digest('hex')])))
}

// Whether Inner Lathe's document shows the named state once Outer Lathe has replayed it.
function innerStateShown(id) {
  const frame = document.querySelector('#app-preview')
  const doc = frame?.contentDocument
  if (!frame?.hasAttribute('data-inspector-document') || doc?.location.pathname !== '/__inspector-flow/' || !doc.body) return false
  const panel = doc.querySelector('#localhost-inspector')?.shadowRoot
  const selected = name => panel?.querySelector('#' + name + '-tab')?.getAttribute('aria-selected') === 'true'
  // The open Inspector shows Inner's sidebar (its toggle moves into the sidebar header).
  const inspectorOpen = Boolean(doc.querySelector('#workspace-sidebar:not([hidden])')?.getClientRects().length)
  const expanded = doc.body.hasAttribute('data-expanded')
  const menus = [...doc.querySelectorAll('[role="menu"]')].filter(menu => menu.getClientRects().length).map(menu => menu.getAttribute('aria-label'))
  const menu = label => expanded && menus.length === 1 && menus[0] === label
  return {
    live: !expanded && !inspectorOpen,
    canvas: expanded && !menus.length,
    'region-tools': menu('Region tools'),
    'shape-tools': menu('Shape tools'),
    'view-settings': menu('Canvas view settings'),
    inspector: inspectorOpen && selected('design'),
    variables: inspectorOpen && doc.body.hasAttribute('data-design-system-sheet'),
    edits: inspectorOpen && selected('edits'),
    feedback: inspectorOpen && selected('feedback'),
  }[id]
}

test('Outer Lathe opens every Real Inner Lathe state and edits Inner\'s sidebar and Inspector with Undo', { timeout: 300000,
  skip: !sampleAppInstalled(project) && 'designs/shadcn-admin dependencies are not installed' }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-workbench-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const repoCanvas = join(project, 'designs/canvas')
  const repoCanvasBefore = await tree(repoCanvas)
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state'), INSPECTOR_CANVAS_HOME: join(root, 'links') }
  const child = spawn(process.execPath, ['scripts/workbench/open.mjs', '--workbench-port', String(await freePort()), '--port', String(await freePort()), '--no-ai'],
    { cwd: project, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(child, 'close')
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, 'SIGTERM')
    await closed
  })
  const [line] = await Promise.race([once(createInterface({ input: child.stdout }), 'line'), closed.then(() => { throw Error(stderr) })])
  const ready = JSON.parse(line)
  assert.equal(ready.mode, 'proxy-canvas')
  assert.ok(ready.url.endsWith('/__lathe-outer/'), ready.url)
  const address = ready.url
  const origin = new URL(address).origin

  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } })
  page.setDefaultTimeout(15000)
  await page.addInitScript(() => {
    // Outer Lathe's panel keeps its closed shadow root; the test only keeps a handle to drive it.
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      const shadow = attach.call(this, options)
      if (this.id === 'outer-lathe-inspector') top.__outerPanelRoot = shadow
      return shadow
    }
    // Every storage key a Lathe script reads or writes, by the Lathe that served the calling script.
    for (const method of ['getItem', 'setItem', 'removeItem']) {
      const original = Storage.prototype[method]
      Storage.prototype[method] = function (key, ...rest) {
        // The direct caller: the first script URL in the stack (the app's own scripts are not Lathe's).
        const caller = /https?:\/\/[^/\s]+(\/[^\s):]*)/.exec(Error().stack ?? '')?.[1] ?? ''
        const owner = /^\/__(lathe-outer|inspector-flow)\//.exec(caller)?.[1]
        if (owner) (top.__storageKeys ??= []).push([owner === 'lathe-outer' ? 'outer' : 'inner', String(key)])
        return original.call(this, key, ...rest)
      }
    }
  })
  const errors = []
  page.on('pageerror', error => errors.push('pageerror: ' + error.message))
  page.on('console', message => {
    const source = URL.parse(message.location().url)?.pathname ?? ''
    if (message.type() !== 'error' || !/^\/__(lathe-outer|inspector-flow)\//.test(source)) return
    // Chromium logs each 404 as a console error; Outer's temporary canvas has no previews.json by design.
    if (message.text().startsWith('Failed to load resource') && source === '/__lathe-outer/previews.json') return
    errors.push('console: ' + message.text() + ' @ ' + source)
  })
  // Which script started each request to Outer Lathe's journal endpoint.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  const journalRequests = { total: 0, inner: [] }
  cdp.on('Network.requestWillBeSent', ({ request, initiator }) => {
    if (URL.parse(request.url)?.pathname !== '/__lathe-outer/workspace-inspector') return
    journalRequests.total++
    const caller = initiator.stack?.callFrames[0]?.url ?? ''
    if (URL.parse(caller)?.pathname.startsWith('/__inspector-flow/')) journalRequests.inner.push(caller)
  })

  const journal = async route => {
    const response = await fetch(address + 'workspace-inspector', { method: 'POST',
      headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ type: 'load', route }) })
    const data = await response.json()
    assert.equal(response.status, 200, JSON.stringify(data))
    return data.value.edits
  }
  // The helper's journal file on disk, as [element id, property, value] rows.
  async function journalOnDisk() {
    const state = join(root, 'state')
    const file = (await readdir(state, { recursive: true })).find(name => name.endsWith('-changes.json'))
    if (!file) return []
    return JSON.parse(await readFile(join(state, file), 'utf8')).edits.map(entry => [entry.target.id, entry.property, entry.requested])
  }
  const app = page.frameLocator('#app-preview')
  async function open(id) {
    if (page.url() === 'about:blank') await page.goto(address + '#context=1&frame=' + id + '&view=canvas')
    await page.locator('body[data-workspace-ready]').waitFor()
    const button = page.getByRole('button', { name: 'Open Inspector', exact: true })
    if (await button.isVisible()) await button.click()
    await page.locator('[data-outline-key="frame:' + id + '"] > .workspace-layer-line').click()
    await page.waitForFunction(innerStateShown, id, { timeout: 30000 }).catch(async error => {
      const seen = await page.evaluate(() => {
        const doc = document.querySelector('#app-preview')?.contentDocument
        return { route: doc?.location.href, expanded: doc?.body.hasAttribute('data-expanded'), inspector: Boolean(doc?.querySelector('#workspace-sidebar:not([hidden])')),
          message: document.querySelector('#outer-lathe-inspector-dock')?.innerText.slice(0, 120) }
      })
      throw Error('Inner Lathe did not show ' + id + ': ' + JSON.stringify(seen), { cause: error })
    })
    const host = page.locator('#outer-lathe-inspector-dock > #outer-lathe-inspector:is([data-preview-restoration="ready"], [data-preview-restoration="unavailable"])')
    await host.waitFor({ state: 'attached' })
  }

  // 0. Opening Outer's bare URL (no hash) opens directly into Canvas view showing Real Inner Lathe (/__inspector-flow/).
  await page.goto(address)
  await page.locator('body[data-workspace-ready]').waitFor()
  await page.waitForFunction(innerStateShown, 'live', { timeout: 30000 })
  assert.equal(await page.evaluate(() => document.body.hasAttribute('data-expanded')), true)

  // 1. Every named Inner Lathe state replays live through Outer Lathe's real Canvas.
  const opened = []
  for (const [id] of workbenchStates) {
    await open(id)
    opened.push(id)
  }
  t.diagnostic('Opened Inner Lathe states: ' + opened.join(', '))
  assert.equal(opened.length, 9)

  // 1b. Wheeling over the active Inner Canvas pans Outer's Canvas instead of Inner's.
  await open('canvas')
  const beforeWheel = await page.evaluate(() => ({
    outer: document.querySelector('#map')?.style.transform,
    inner: document.querySelector('#app-preview')?.contentDocument?.querySelector('#map')?.style.transform,
  }))
  const box = await page.locator('#app-preview').boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.wheel(90, -120)
  await page.waitForTimeout(300)
  const afterWheel = await page.evaluate(() => ({
    outer: document.querySelector('#map')?.style.transform,
    inner: document.querySelector('#app-preview')?.contentDocument?.querySelector('#map')?.style.transform,
  }))
  assert.notEqual(afterWheel.outer, beforeWheel.outer, 'Outer Canvas panned on wheel over active Inner Canvas')
  assert.equal(afterWheel.inner, beforeWheel.inner, 'Inner Canvas stayed fixed while Outer Canvas is expanded')

  // 1c. Background preview capture populates all 9 core thumbnails first (the deep recipe cards follow).
  const coreIds = new Set(workbenchStates.map(([id]) => id))
  let capturedMap
  for (let i = 0; i < 120; i++) {
    capturedMap = await (await fetch(address + 'map.json')).json()
    if (!capturedMap.capturing || capturedMap.frames.filter(frame => coreIds.has(frame.id) && frame.image).length === 9) break
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  assert.equal(capturedMap.frames.filter(frame => coreIds.has(frame.id) && frame.image).length, 9, 'all 9 core workbench previews captured')
  await open('inspector')

  // 2. Outer's panel stays closed; Inner's served panel is open for Outer to select into.
  assert.deepEqual(await page.evaluate(() => [document.querySelector('#outer-lathe-inspector')?.shadowRoot, top.__outerPanelRoot?.mode]), [null, 'closed'])
  assert.equal(await page.evaluate(() => document.querySelector('#app-preview').contentDocument.querySelector('#localhost-inspector').shadowRoot?.mode), 'open')

  // 3. Real CSS edits through Outer's panel, saved to Outer's journal on disk, then undone.
  const innerCanvasBefore = await tree(ready.innerCanvas)
  const panelControl = (selector, text) => page.waitForFunction(([selector, text]) => [...(top.__outerPanelRoot?.querySelectorAll(selector) ?? [])]
    .find(node => node.getClientRects().length && (!text || node.getAttribute('aria-label') === text || node.textContent.trim() === text)), [selector, text])
    .then(handle => handle.asElement())
  async function edit(locator, name, value) {
    await locator.click({ modifiers: ['Meta'], position: { x: 2, y: 2 } })
    const field = await panelControl('input[aria-label="' + name + '"]')
    await field.fill(String(value))
    await field.press('Enter')
  }
  async function undoLast() {
    await (await panelControl('#edits-tab')).click()
    await (await panelControl('button', 'Undo last preview')).click()
    await (await panelControl('#design-tab')).click()
  }
  const probe = ([selector, property, expected]) => {
    const doc = document.querySelector('#app-preview').contentDocument
    const [host, inner] = selector
    const value = getComputedStyle(doc.querySelector(host).shadowRoot.querySelector(inner)).getPropertyValue(property)
    return expected === undefined ? value : value === expected
  }
  const style = target => page.evaluate(probe, target)
  const styleBecomes = (target, value) => page.waitForFunction(probe, [...target, value])
  async function saved(count) {
    for (let tries = 0; (await journalOnDisk()).length < count && tries < 50; tries++) await page.waitForTimeout(100)
    return journalOnDisk()
  }
  const route = '/__inspector-flow/'

  // Inner's Left Sidebar: the Variables action inside the sidebar's open shadow root.
  await open('inspector')
  const variables = ['#workspace-sidebar', 'button[aria-label="Variables"]']
  const radius = [variables, 'border-top-left-radius']
  const radiusBefore = await style(radius)
  await edit(app.locator('#workspace-sidebar').locator(variables[1]), 'Corner radius', 7)
  await styleBecomes(radius, '7px')
  const sidebarRows = await saved(1)
  assert.ok(sidebarRows.length >= 1 && sidebarRows.every(([, property, value]) => /radius/.test(property) && value === '7px'), JSON.stringify(sidebarRows))
  assert.equal((await journal(route)).length, sidebarRows.length)
  await undoLast()
  await styleBecomes(radius, radiusBefore)
  assert.deepEqual(await journal(route), [])
  assert.deepEqual(await journalOnDisk(), [])

  // Inner's Right Inspector: the Design tab inside the served open panel.
  const tab = [['#localhost-inspector', '#design-tab'], 'padding-left']
  const tabBefore = await style(tab)
  await edit(app.locator('#localhost-inspector').locator('#design-tab'), 'Horizontal padding', 21)
  await styleBecomes(tab, '21px')
  assert.deepEqual(await saved(2), [['design-tab', 'padding-left', '21px'], ['design-tab', 'padding-right', '21px']])
  await undoLast()
  await styleBecomes(tab, tabBefore)
  assert.deepEqual(await journal(route), [])
  assert.deepEqual(await journalOnDisk(), [])

  // 4. Outer's edits never touched Inner's canvas, and the repository's canvas was never Inner's.
  assert.deepEqual(await tree(ready.innerCanvas), innerCanvasBefore)
  assert.deepEqual(await tree(repoCanvas), repoCanvasBefore)

  // 5. Outer and Inner Lathe never share a storage key, though they share one origin.
  const keys = await page.evaluate(() => top.__storageKeys ?? [])
  const outerKeys = new Set(keys.filter(([owner]) => owner === 'outer').map(([, key]) => key))
  const innerKeys = new Set(keys.filter(([owner]) => owner === 'inner').map(([, key]) => key))
  t.diagnostic('Outer keys: ' + [...outerKeys].join(', ') + ' | Inner keys: ' + [...innerKeys].join(', '))
  assert.ok(outerKeys.size && innerKeys.size)
  assert.deepEqual([...outerKeys].filter(key => innerKeys.has(key)), [])
  assert.deepEqual([...outerKeys].filter(key => !key.startsWith('outer-lathe')), [])

  // 6. No runtime errors, and only Outer's own scripts reached Outer's journal.
  assert.deepEqual(errors, [])
  assert.deepEqual(journalRequests.inner, [])
  assert.ok(journalRequests.total > 0)
})
