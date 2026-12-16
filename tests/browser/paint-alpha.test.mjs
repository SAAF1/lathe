import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

const textbox = (h, name) => h.host.getByRole('textbox', { name, exact: true })
const fillSwatch = h => h.host.locator('[data-inspector-section="Fill"] .li-swatch').first()

test('Fill splits 8-digit hex into Hex and %, keeps alpha on 6-digit edits, edits alpha alone, and shows a split swatch', async () => {
  const h = await createHarness()
  try {
    await h.open(); await h.select()
    const hex = textbox(h, 'Fill color')
    const opacity = textbox(h, 'Fill opacity')
    assert.deepEqual([await hex.inputValue(), await opacity.inputValue()], ['FFFFFF', '100'])
    assert.equal(await fillSwatch(h).evaluate(node => node.classList.contains('li-swatch-alpha')), false)
    const lane = await opacity.locator('xpath=..').boundingBox()
    assert.equal(Math.round(lane.width), 54, 'The opacity cell is 54px wide')

    await hex.fill('4477AA80'); await hex.press('Enter'); await h.settled()
    assert.equal(await h.css('background-color'), 'rgba(68, 119, 170, 0.5)')
    assert.deepEqual([await hex.inputValue(), await opacity.inputValue()], ['4477AA', '50.2'])
    assert.equal(await fillSwatch(h).evaluate(node => node.classList.contains('li-swatch-alpha') &&
      getComputedStyle(node).backgroundImage.includes('conic-gradient')), true)

    await hex.fill('FF0000'); await hex.press('Enter'); await h.settled()
    assert.equal(await h.css('background-color'), 'rgba(255, 0, 0, 0.5)', 'A 6-digit edit keeps the alpha')
    assert.deepEqual([await hex.inputValue(), await opacity.inputValue()], ['FF0000', '50.2'])

    await opacity.fill('100-75'); await opacity.press('Enter'); await h.settled()
    assert.equal(await h.css('background-color'), 'rgba(255, 0, 0, 0.25)', 'Opacity edits only alpha')
    assert.deepEqual([await hex.inputValue(), await opacity.inputValue()], ['FF0000', '25.1'])

    const saved = (await h.journal()).length
    for (const value of ['101', 'abc', '50/0']) {
      await opacity.fill(value); await opacity.press('Enter'); await h.settled()
      assert.equal(await opacity.getAttribute('aria-invalid'), 'true', value + ' is rejected')
      await opacity.press('Escape')
    }
    await hex.fill('zzzzzz'); await hex.press('Enter'); await h.settled()
    assert.equal(await hex.getAttribute('aria-invalid'), 'true')
    assert.equal(await h.css('background-color'), 'rgba(255, 0, 0, 0.25)')
    assert.equal((await h.journal()).length, saved)

    await opacity.fill('100'); await opacity.press('Enter'); await h.settled()
    assert.equal(await h.css('background-color'), 'rgb(255, 0, 0)')
    assert.equal(await fillSwatch(h).evaluate(node => node.classList.contains('li-swatch-alpha')), false)
    await h.previewAction('Undo last preview'); await h.settled()
    assert.equal(await h.css('background-color'), 'rgba(255, 0, 0, 0.25)')
  } finally { await h.close() }
})

test('Fill lists background gradient and image layers read-only above an editable solid color', async () => {
  const h = await createHarness()
  try {
    await h.app.locator('body > #target').evaluate(node => {
      node.style.backgroundImage = 'linear-gradient(90deg, rgba(0, 0, 0, 0.2), transparent), url("data:image/svg+xml,<svg xmlns=\'http://www.w3.org/2000/svg\'/>")'
    })
    await h.open(); await h.select()
    const layers = h.host.getByRole('list', { name: 'Image and gradient layers' })
    assert.deepEqual(await layers.getByRole('listitem').evaluateAll(items => items.map(item => item.getAttribute('aria-label'))),
      ['Linear gradient, read-only', 'Image, read-only'])
    assert.equal(await layers.locator('input, button').count(), 0)
    assert.match(await h.host.locator('[data-inspector-section="Fill"]').innerText(), /Read-only. Edit these layers in source/)
    await textbox(h, 'Fill color').fill('336699'); await textbox(h, 'Fill color').press('Enter'); await h.settled()
    assert.equal(await h.css('background-color'), 'rgb(51, 102, 153)')
    assert.match(await h.css('background-image'), /^linear-gradient.*url\(/, 'The image layers stay untouched')
  } finally { await h.close() }
})

test('Escape in the shadow color picker cancels a dirty draft, then closes the picker, then Effect Settings', async () => {
  const h = await createHarness()
  try {
    await h.app.locator('body > #target').evaluate(node => { node.style.boxShadow = '0 4px 8px rgba(39, 53, 81, 0.25)' })
    await h.open(); await h.select()
    const section = h.host.locator('[data-inspector-section="Effects"]')
    await section.locator('.li-effect-row').first().getByRole('button', { name: 'Effect settings', exact: true }).click()
    const settings = h.host.getByRole('dialog', { name: 'Effect settings', exact: true })
    await settings.waitFor()
    const swatch = settings.getByRole('button', { name: 'Change effect color', exact: true })
    await swatch.click()
    const custom = settings.getByRole('textbox', { name: 'Custom color value', exact: true })
    const accepted = await custom.inputValue()
    await custom.fill('zzzzzz'); await custom.press('Enter')
    assert.equal(await custom.getAttribute('aria-invalid'), 'true')
    const errorId = await custom.getAttribute('aria-describedby')
    assert.match(await h.host.locator('#' + errorId).innerText(), /Enter a hex/)

    await custom.press('Escape')
    assert.equal(await custom.inputValue(), accepted, 'The dirty draft returns to the accepted color')
    assert.equal(await custom.getAttribute('aria-invalid'), null)
    assert.equal(await custom.evaluate(input => input.getRootNode().activeElement === input), true)
    assert.equal(await settings.isVisible(), true)

    await custom.press('Escape')
    assert.equal(await custom.count(), 0, 'A clean Escape closes only the color picker')
    assert.equal(await settings.isVisible(), true)
    assert.equal(await swatch.evaluate(button => button.getRootNode().activeElement === button), true)
    assert.equal(await swatch.getAttribute('aria-expanded'), 'false')

    await swatch.press('Escape')
    await settings.waitFor({ state: 'detached' })
    assert.equal(await h.css('box-shadow'), 'rgba(39, 53, 81, 0.25) 0px 4px 8px 0px')
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})
