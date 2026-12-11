import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)
const canvas = (...args) => exec(process.execPath, ['scripts/flow/canvas.mjs', ...args])

// Hour-1 Architecture Checkpoint proof (AGENTS.md / docs/EVALUATION.md):
// Two live views of the same route with distinct unsaved DOM input values and a
// delayed save acknowledgment keep inputs, selections, and Undo strictly isolated
// under additional clean variant opens.
test('two live views on the same route preserve distinct unsaved inputs, delayed saves, and Undo isolation', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'inspector-residency-proof-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const saved = join(temp, 'saved')
  const capture = join(temp, 'capture')
  const app = join(temp, 'app')
  await Promise.all([mkdir(capture), mkdir(app)])

  await writeFile(join(app, 'index.html'), `<main>
    <h1>Checkout</h1>
    <label>Draft note <input id="draft-note" type="text" value=""></label>
    <button id="primary-cta" style="border-radius:4px">Continue</button>
  </main>`)
  await writeFile(join(capture, 'map.json'), JSON.stringify({
    origin: 'http://127.0.0.1:5090',
    frames: [{ id: 'frame-1', route: '/', label: 'Checkout', heading: 'Checkout', steps: [], checkpoint: [] }],
    connections: [],
    viewport: { width: 900, height: 600 },
  }))
  await canvas('init', saved, capture)
  await Promise.all(['alpha', 'beta', 'clean-1', 'clean-2'].map(id =>
    canvas('add', saved, id, 'frame-1', id, app, '/', '--section', 'Checkout exploration')))

  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))

  const host = spawn(process.execPath, ['scripts/flow/serve.mjs', app, String(port), saved])
  t.after(() => host.kill())
  await Promise.race([once(host.stdout, 'data'), once(host, 'exit').then(([code]) => {
    throw Error('Saved canvas failed to start: ' + code)
  })])

  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  page.setDefaultTimeout(8000)

  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      return attach.call(this, this.id === 'localhost-inspector' ? { ...options, mode: 'open' } : options)
    }
  })

  // Delay one POST save acknowledgment to simulate in-flight save during view switching.
  let releaseDelayedSave = null
  let delayedOnce = false
  let delayedSaveHit = false
  await page.route('**/__inspector-flow/variant-inspector', async route => {
    const req = route.request()
    if (req.method() === 'POST' && !delayedOnce) {
      delayedOnce = true
      delayedSaveHit = true
      await new Promise(resolve => { releaseDelayedSave = resolve })
    }
    await route.continue()
  })

  const url = 'http://127.0.0.1:' + port + '/__inspector-flow/#context=1&frame=frame-1&page=%2F&view=canvas&variant='
  const frame = id => page.frameLocator('[data-variant="' + id + '"] iframe')
  const properties = page.frameLocator('iframe[title="Variant properties"]')
  const radius = target => target.locator('#primary-cta').evaluate(node => getComputedStyle(node).borderTopLeftRadius)

  async function selectVariantCta(id) {
    await page.goto(url + id)
    await page.getByRole('region', { name: 'Checkout exploration' }).locator('[data-variant="' + id + '"]').waitFor()
    const cta = frame(id).getByRole('button', { name: 'Continue' })
    await cta.waitFor()
    const pos = await cta.evaluate(node => {
      const rect = node.getBoundingClientRect()
      return { x: (rect.left + rect.width / 2) / window.innerWidth, y: (rect.top + rect.height / 2) / window.innerHeight }
    })
    await page.waitForFunction(({ id, pos }) => {
      const cover = document.querySelector('[data-variant="' + CSS.escape(id) + '"] > button')
      const bounds = cover?.getBoundingClientRect()
      return bounds && document.elementFromPoint(bounds.left + bounds.width * pos.x,
        bounds.top + bounds.height * pos.y) === cover
    }, { id, pos })
    const box = await cta.boundingBox()
    await page.keyboard.down('Meta')
    try { await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2) }
    finally { await page.keyboard.up('Meta') }
    await properties.getByRole('textbox', { name: 'Corner radius', exact: true }).waitFor()
  }

  // 1. Open alpha, enter unsaved text input, and kick off a delayed inspector save.
  await selectVariantCta('alpha')
  await frame('alpha').locator('#draft-note').fill('alpha-unsaved-draft')
  const alphaInput = properties.getByRole('textbox', { name: 'Corner radius', exact: true })
  await alphaInput.fill('20')
  await alphaInput.press('Enter')
  await page.waitForFunction(() => true)
  // Wait until the delayed POST hits the route interceptor before switching views.
  const waitStart = Date.now()
  while (!delayedSaveHit && Date.now() - waitStart < 4000) await new Promise(r => setTimeout(r, 25))
  assert.equal(delayedSaveHit, true, 'expected delayed save request to be intercepted')

  // 2. While alpha's save is still in-flight, switch to beta, type distinct unsaved text, and commit an edit.
  await selectVariantCta('beta')
  await frame('beta').locator('#draft-note').fill('beta-unsaved-draft')
  const betaInput = properties.getByRole('textbox', { name: 'Corner radius', exact: true })
  await betaInput.fill('12')
  await betaInput.press('Enter')
  await properties.getByRole('tab', { name: 'Edits 1', exact: true }).waitFor()

  // 3. Release alpha's delayed save ack and open two additional clean variants for residency pressure.
  releaseDelayedSave()
  await selectVariantCta('clean-1')
  await selectVariantCta('clean-2')

  // 4. Verify alpha & beta kept their distinct unsaved DOM inputs and styles without cross-bleed.
  assert.equal(await frame('alpha').locator('#draft-note').inputValue(), 'alpha-unsaved-draft')
  assert.equal(await frame('beta').locator('#draft-note').inputValue(), 'beta-unsaved-draft')
  assert.equal(await radius(frame('alpha')), '20px')
  assert.equal(await radius(frame('beta')), '12px')

  // 5. Return to alpha and Undo — must revert ONLY alpha while leaving beta untouched.
  await selectVariantCta('alpha')
  await properties.getByRole('tab', { name: 'Edits 1', exact: true }).waitFor()
  await properties.getByRole('tab', { name: 'Edits 1', exact: true }).click()
  await properties.getByRole('button', { name: 'Undo last preview' }).click()
  await properties.getByRole('tab', { name: 'Edits', exact: true }).waitFor()
  assert.equal(await radius(frame('alpha')), '4px')
  assert.equal(await radius(frame('beta')), '12px')
  assert.equal(await frame('alpha').locator('#draft-note').inputValue(), 'alpha-unsaved-draft')
  assert.equal(await frame('beta').locator('#draft-note').inputValue(), 'beta-unsaved-draft')
})
