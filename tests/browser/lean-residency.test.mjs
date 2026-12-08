import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { savedPreviewFrames } from '../../scripts/flow/canvas-preview.mjs'
import { serveWorkspaceAsset } from '../../scripts/flow/workspace-assets.mjs'

test('fifteen opens retain drafts and pending saves, rebound the Inspector, and reopen a demoted picture', async t => {
  const root = await mkdtemp(join(tmpdir(), 'canvas-lean-browser-'))
  const ids = Array.from({ length: 15 }, (_, i) => 'card-' + i)
  const merge = savedPreviewFrames(root)
  const released = []
  const opened = []
  const gate = Promise.withResolvers()
  await Promise.all(ids.map(async id => {
    const dir = join(root, 'variants', id)
    await mkdir(join(dir, 'preview'), { recursive: true })
    await writeFile(join(dir, 'frame.json'), JSON.stringify({ id, route: '/', label: id, anchor: 'home' }))
    await writeFile(join(dir, 'preview/index.html'), '<style>body{margin:0}button{width:200px;height:100px;border-radius:4px}</style><button id="cta">Continue</button><input aria-label="Draft">')
  }))
  const host = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname.endsWith('/preview-origin')) {
      const id = url.searchParams.get('id')
      opened.push(id)
      if (id === ids[0]) await gate.promise
      const client = req.headers['x-inspector-client']
      const origin = await merge.resolveOrigin(id, typeof client === 'string' ? client : undefined)
      res.end(JSON.stringify({ id, origin }))
    } else if (url.pathname.endsWith('/release-preview-origin')) {
      let body = ''
      for await (const chunk of req) body += chunk
      const { id, client, releaseAll } = JSON.parse(body)
      const ok = releaseAll && client ? (await merge.releaseClient(client)) > 0 : await merge.releaseOrigin(id, client)
      if (ok && id) released.push(id)
      res.end(JSON.stringify({ ok }))
    } else if (url.pathname.endsWith('.webp')) {
      res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAFgwJ/lZjmWQAAAABJRU5ErkJggg==', 'base64'))
    } else if (url.pathname.endsWith('/trial')) {
      res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><link rel="stylesheet" href="./workspace.css">
        <div id="pane"></div><div id="dock" data-inspector-open></div><main></main>
        <style>body{overflow:auto}#pane{position:fixed;right:0;top:0;width:1px;height:1px;overflow:hidden}.linked-frame{position:relative!important;transform:none!important}
        iframe#variant-properties{position:fixed;right:0;top:0;width:320px;height:100vh;z-index:10}</style>
        <script type="module">
        import { addVariantFrame } from './proposal-view.mjs'
        import { createVariantPanels } from './variant-panels.mjs'
        const panels = createVariantPanels(pane, dock, () => {}, {})
        for (const id of ${JSON.stringify(ids)}) {
          const item = { id, label:id, anchor:'home', editable:true, route:'/', deferredOrigin:true,
            snapshot:{width:320,height:200,small:'small',sharp:'sharp'} }
          if (id === 'card-0') Object.assign(item, { origin:'http://127.0.0.1:1', revision:0, deferredOrigin:false })
          const view = addVariantFrame(document.querySelector('main'), item, 0, (...args) => panels.update(...args))
          view.place({x:0,y:0,width:320,height:200,labelHeight:0},0)
        }
        </script>`)
    } else if (!serveWorkspaceAsset(url.pathname, res)) res.writeHead(404).end()
  })
  await new Promise(resolve => host.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    gate.resolve()
    await Promise.all(ids.map(id => merge.releaseOrigin?.(id)))
    await new Promise(resolve => { host.close(resolve); host.closeAllConnections() })
    await rm(root, { recursive: true, force: true })
  })
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER })
  t.after(() => browser.close())
  const context = await browser.newContext()
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      return attach.call(this, this.id === 'localhost-inspector' ? { ...options, mode: 'open' } : options)
    }
  })
  await page.goto('http://127.0.0.1:' + host.address().port + '/__inspector-flow/trial?warm=0')
  const card = i => page.locator('[data-variant="' + ids[i] + '"]')
  const cover = i => card(i).locator(':scope > button')
  const app = i => card(i).frameLocator('iframe')
  const panel = page.frameLocator('#variant-properties')
  const radius = panel.getByRole('textbox', { name: 'Corner radius', exact: true })
  const click = i => cover(i).click({ modifiers: ['Meta'], position: { x: 45, y: 35 } })
  const loadApp = Promise.withResolvers()
  await page.route(url => url.pathname === '/', async route => {
    await loadApp.promise
    await route.continue()
  }, { times: 1 })
  await click(0)
  try {
    assert.ok(await card(0).evaluate(el => el.hasAttribute('data-selected') && getComputedStyle(el).outlineStyle !== 'none'))
    assert.equal(await page.locator('iframe#variant-properties').count(), 0)
    const appRequest = page.waitForRequest(request => new URL(request.url()).pathname === '/')
    gate.resolve()
    await appRequest
    assert.equal(await page.locator('iframe#variant-properties').count(), 0)
  } finally { gate.resolve(); loadApp.resolve() }
  await radius.waitFor()
  await app(0).getByRole('textbox', { name: 'Draft' }).fill('keep this draft')
  const save = Promise.withResolvers()
  const saving = Promise.withResolvers()
  await page.route('**/variant-inspector', async route => {
    if (route.request().postDataJSON()?.type === 'saveCornerRadii') {
      saving.resolve()
      await save.promise
    }
    await route.continue()
  })
  await click(1)
  await radius.fill('12')
  await radius.press('Enter')
  try {
    await Promise.race([saving.promise, new Promise((_, reject) => {
      setTimeout(() => reject(Error('Save never started')), 5000).unref()
    })])
    for (let i = 2; i < ids.length; i++) {
      await click(i)
      if (i === 6) save.resolve()
      await radius.waitFor()
      assert.equal(await page.locator('iframe[title$=" properties"]').count(), 1)
    }
    assert.ok(await page.locator('main iframe').count() <= 6)
    assert.ok(merge.activeOriginCount() <= 6)
    assert.ok(released.includes(ids[2]))
    assert.ok(!released.includes(ids[0]) && !released.includes(ids[1]))
    assert.equal(await app(0).getByRole('textbox', { name: 'Draft' }).inputValue(), 'keep this draft')
    assert.deepEqual(await card(2).locator('.variant-picture').evaluate(el => [el.offsetWidth, el.offsetHeight]), [320, 200])
  } finally { save.resolve() }
  await click(1)
  await panel.getByRole('tab', { name: 'Edits 1', exact: true }).click()
  await panel.getByRole('button', { name: 'Undo last preview' }).click()
  await panel.getByRole('tab', { name: 'Edits', exact: true }).waitFor()
  assert.equal(await app(1).locator('#cta').evaluate(el => getComputedStyle(el).borderRadius), '4px')
  await click(2)
  await radius.waitFor()
  assert.equal(opened.filter(id => id === ids[2]).length, 2)

  // A clean eviction in this tab cannot close an origin used by another browser profile.
  const peerContext = await browser.newContext()
  t.after(() => peerContext.close())
  const peer = await peerContext.newPage()
  await peer.goto(page.url())
  const peerCard = peer.locator('[data-variant="' + ids[2] + '"]')
  await peerCard.locator(':scope > button').click()
  const peerDraft = peerCard.frameLocator('iframe').getByRole('textbox', { name: 'Draft' })
  await peerDraft.fill('other tab')
  const priorReleases = released.filter(id => id === ids[2]).length
  for (const i of [6, 7, 8, 9, 10, 11]) {
    await click(i)
    await radius.waitFor()
  }
  await card(2).locator('.variant-picture').waitFor()
  assert.equal(released.filter(id => id === ids[2]).length, priorReleases)
  const peerOrigin = await peerCard.locator('iframe').getAttribute('src')
  assert.equal((await fetch(peerOrigin)).status, 200)
  assert.equal(await peerDraft.inputValue(), 'other tab')
  await peer.close()
  await page.waitForTimeout(150)
  await assert.rejects(fetch(peerOrigin))
})
