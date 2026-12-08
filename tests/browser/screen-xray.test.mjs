import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

async function chooseLens(sidebar, name) {
  await sidebar.locator('.li-var-category').click()
  await sidebar.getByRole('menuitemradio', { name, exact: true }).click()
}

test('Screen X-Ray outlines one lens at a time without blocking app clicks', async () => {
  const h = await createHarness({ canvas: true, dock: true })
  try {
    await h.app.evaluate(() => {
      const previous = window.phaseABridge
      window.phaseABridge = message => message.type === 'variablesCatalog'
        ? Promise.resolve({ componentCatalog: { revision: '1', definitions: [{ name: 'Tile', source: 'Tile.tsx', fields: ['title'] }] } })
        : previous(message)
      const tile = document.querySelector('#target')
      tile.setAttribute('data-inspector-instance', '')
      tile.setAttribute('data-inspector-source', JSON.stringify(['Tile.tsx', 'Tile']))
      window.otherClicks = 0
      document.querySelector('#other').addEventListener('click', () => window.otherClicks++)
    })
    await h.open()
    const sidebar = h.page.locator('#workspace-sidebar')
    const eye = sidebar.getByRole('button', { name: 'X-Ray', exact: true })
    const boxes = h.app.locator('#localhost-inspector-xray .box')

    // Layers has no lens, so the toggle is present but unavailable.
    assert.equal(await eye.isDisabled(), true)
    assert.equal(await eye.getAttribute('aria-pressed'), 'false')

    await chooseLens(sidebar, 'Components')
    await eye.click()
    assert.equal(await eye.getAttribute('aria-pressed'), 'true')
    await boxes.first().waitFor()
    assert.deepEqual(await boxes.locator('.tag').allTextContents(), ['Tile · Unknown'])
    assert.deepEqual(await boxes.evaluateAll(nodes => [...new Set(nodes.map(node => node.dataset.category))]), ['component'])
    const tile = await h.app.locator('#target').boundingBox()
    const box = await boxes.first().boundingBox()
    assert.ok(Math.abs(box.x + 3 - tile.x) < 1 && Math.abs(box.width - 6 - tile.width) < 1, 'The box surrounds the component')

    // Ordinary app clicks pass through the overlay.
    await h.app.locator('#other').click()
    assert.equal(await h.app.evaluate(() => window.otherClicks), 1)

    // Switching the dropdown swaps to that single lens.
    await chooseLens(sidebar, 'Colors')
    await h.app.locator('#localhost-inspector-xray .layer[data-lens="color"] .box').first().waitFor()
    assert.deepEqual(await boxes.evaluateAll(nodes => [...new Set(nodes.map(node => node.dataset.category))]), ['color'])
    assert.ok((await boxes.locator('.tag').allTextContents()).some(text => /^#[0-9A-F]{6}.* · Unofficial/.test(text)))
    await chooseLens(sidebar, 'Text styles')
    await h.app.locator('#localhost-inspector-xray .layer[data-lens="typography"] .box').first().waitFor()
    assert.deepEqual(await boxes.evaluateAll(nodes => [...new Set(nodes.map(node => node.dataset.category))]), ['typography'])
    assert.equal(await h.app.locator('#localhost-inspector-xray').count(), 1)

    // Layers turns the overlay off; returning to a lens restores it.
    await chooseLens(sidebar, 'Layers')
    await h.app.locator('#localhost-inspector-xray').waitFor({ state: 'detached' })
    assert.equal(await sidebar.locator('.li-variables-header').getByRole('button', { name: 'X-Ray' }).isDisabled(), true)
    await chooseLens(sidebar, 'Spacing')
    await h.app.locator('#localhost-inspector-xray .layer[data-lens="spacing"] .box').first().waitFor()

    await eye.click()
    assert.equal(await eye.getAttribute('aria-pressed'), 'false')
    assert.equal(await h.app.locator('#localhost-inspector-xray').count(), 0)
    await h.app.locator('#other').click()
    assert.equal(await h.app.evaluate(() => window.otherClicks), 2)
  } finally { await h.close() }
})
