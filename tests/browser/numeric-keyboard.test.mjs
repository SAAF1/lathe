import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

const writes = h => h.app.evaluate(() => window.__saveCount)
const selected = field => field.evaluate(input => input.getRootNode().getSelection().toString())
const settleWindow = h => h.page.waitForTimeout(600)
const undo = async h => { await h.previewAction('Undo last preview'); await h.settled() }

test('the focusing click selects a numeric field, a drag selects part, and a later click places the caret', async () => {
  const h = await createHarness()
  try {
    await h.open(); await h.select()
    for (const [name, original] of [['Width', '240'], ['Horizontal padding', '16'], ['Opacity', '100%'], ['Corner radius', '0']]) {
      const field = h.field(name)
      await field.click()
      assert.equal(await selected(field), original, name + ' selects its value on the focusing click')
      await h.page.keyboard.type('9')
      assert.equal(await field.inputValue(), '9', name + ' replaces its value instead of appending')
      await field.press('Escape')
      assert.equal(await field.inputValue(), original)
      await h.host.locator('.li-panel').focus()
    }
    assert.equal(await writes(h), 0)

    const width = h.field('Width')
    await width.click()
    await width.click({ position: { x: 4, y: 8 } })
    assert.equal(await selected(width), '', 'A second click places the caret')
    await h.page.keyboard.type('1')
    assert.equal((await width.inputValue()).length, 4, 'Typing inserts at the caret')
    await width.press('Escape')
    await h.host.locator('.li-panel').focus()

    const box = await width.boundingBox()
    await h.page.mouse.move(box.x + 1, box.y + box.height / 2)
    await h.page.mouse.down()
    await h.page.mouse.move(box.x + 10, box.y + box.height / 2, { steps: 4 })
    await h.page.mouse.up()
    const part = await selected(width)
    assert.ok(part.length > 0 && part.length < 3 && '240'.startsWith(part), 'A drag on the focusing click selects part: ' + part)
    assert.equal(await writes(h), 0)
  } finally { await h.close() }
})

test('Arrow steps by 1 and Shift+Arrow by 10 with a live preview and one saved edit per field', async () => {
  const h = await createHarness()
  try {
    await h.open()
    const cases = [
      ['Width', 'width', 'ArrowUp', '251px'],
      ['Height', 'height', 'ArrowDown', '89px'],
      ['Horizontal padding', 'padding-left', 'ArrowUp', '27px'],
      ['Gap', 'column-gap', 'ArrowUp', '19px'],
      ['Opacity', 'opacity', 'ArrowDown', '0.89'],
      ['Corner radius', 'border-top-left-radius', 'ArrowUp', '11px'],
      ['Stroke weight', 'border-top-width', 'ArrowUp', '12px'],
      ['Font size', 'font-size', 'ArrowUp', '23px', '#target > span:first-child'],
    ]
    for (const [name, property, key, final, selector = 'body > #target'] of cases) {
      await h.select(selector)
      const before = await h.css(property, selector)
      const count = (await h.journal()).length
      const field = h.field(name)
      await field.click()
      await field.press(key)
      const once = await h.css(property, selector)
      assert.notEqual(once, before, name + ' previews the first step immediately')
      await field.press('Shift+' + key)
      assert.equal(await h.css(property, selector), final, name + ' previews ' + key + ' then Shift+' + key)
      assert.equal((await h.journal()).length, count, name + ' does not save while stepping')
      await field.press('Enter'); await h.settled()
      assert.equal(await h.css(property, selector), final)
      const added = (await h.journal()).slice(count)
      assert.equal(new Set(added.map(edit => edit.group ?? edit.id)).size, 1, name + ' saves one operation')
    }
    await h.select()
    await h.field('Opacity').click()
    await h.field('Opacity').press('Shift+ArrowUp')
    await h.field('Opacity').press('Shift+ArrowUp')
    assert.equal(await h.css('opacity'), '1', 'Opacity clamps at 100%')
    assert.equal(await h.field('Opacity').inputValue(), '100%')
    await h.field('Opacity').press('Escape')
    await h.field('Corner radius').click()
    for (let i = 0; i < 3; i++) await h.field('Corner radius').press('Shift+ArrowDown')
    assert.equal(await h.css('border-top-left-radius'), '0px', 'Radius clamps at zero')
    await h.field('Corner radius').press('Escape')
    assert.equal(await h.css('border-top-left-radius'), '11px')
  } finally { await h.close() }
})

test('a rapid arrow burst saves once, Undo restores the pre-burst value, and Escape cancels without saving', async () => {
  const h = await createHarness()
  try {
    await h.open(); await h.select()
    const width = h.field('Width')
    await width.click()
    for (let i = 0; i < 8; i++) await width.press('ArrowUp')
    await width.press('Shift+ArrowUp'); await width.press('Shift+ArrowUp')
    assert.equal(await h.css('width'), '268px')
    assert.equal(await width.inputValue(), '268')
    assert.equal(await writes(h), 0)
    await h.app.waitForFunction(() => window.__saveCount === 1)
    await h.settled()
    assert.deepEqual((await h.journal()).map(edit => [edit.property, edit.before, edit.requested]), [['width', '240px', '268px']])
    await settleWindow(h)
    assert.equal(await writes(h), 1)
    await undo(h)
    assert.equal(await h.css('width'), '240px')
    assert.equal(await width.inputValue(), '240')

    await width.click()
    for (let i = 0; i < 5; i++) await width.press('ArrowUp')
    assert.equal(await h.css('width'), '245px')
    await width.press('Escape')
    assert.equal(await h.css('width'), '240px')
    assert.equal(await width.inputValue(), '240')
    await settleWindow(h)
    assert.equal(await writes(h), 1, 'Escape cancels the burst without saving')
    assert.equal((await h.journal()).length, 0)

    const height = h.field('Height')
    await height.click()
    for (let i = 0; i < 3; i++) await height.press('ArrowDown')
    await height.press('Tab'); await h.settled()
    assert.equal(await h.css('height'), '97px')
    assert.deepEqual((await h.journal()).map(edit => edit.requested), ['97px'], 'Blur saves the burst once')
  } finally { await h.close() }
})

test('arrows leave Mixed, read-only, variable-bound, and Original fields unchanged', async () => {
  const h = await createHarness({
    appStyles: '#target { --w: 240px; width: var(--w); border-radius: 2px 4px 8px 6px; border-width: 1px 2px }',
  })
  try {
    await h.open(); await h.select()
    for (const name of ['Corner radius', 'Stroke weight', 'Width']) {
      const field = h.field(name)
      const value = await field.inputValue()
      await field.click()
      await field.press('ArrowUp'); await field.press('Shift+ArrowUp')
      assert.equal(await field.inputValue(), value, name + ' keeps its value')
      await h.host.locator('.li-panel').focus()
    }
    assert.equal(await h.css('width'), '240px')
    assert.equal(await h.css('border-top-width'), '1px')
    await settleWindow(h)
    assert.equal(await writes(h), 0)

    await h.app.locator('#target').evaluate(node => { node.style.borderRadius = '10%' })
    await h.select('#other'); await h.select()
    const radius = h.field('Corner radius')
    assert.equal(await radius.evaluate(input => input.readOnly), true)
    await radius.focus(); await radius.press('ArrowUp')
    assert.equal(await radius.inputValue(), '10%')

    await h.enter('Height', 120); await h.settled()
    await h.previewAction('Show original'); await h.settled()
    assert.equal(await h.field('Height').isDisabled(), true)
    await h.previewAction('Show previews'); await h.settled()
    assert.equal(await h.css('height'), '120px')
    assert.equal(await writes(h), 1)
  } finally { await h.close() }
})

test('Font Weight keeps its natural order and dark menus and pressed toggles keep one blue state', async () => {
  const h = await createHarness({ appStyles: '#target { flex-wrap: wrap }' })
  try {
    await h.open(); await h.select('#second-label')
    const weight = h.host.getByRole('button', { name: 'Font weight', exact: true })
    assert.equal(await weight.innerText(), 'Bold')
    await weight.focus(); await weight.press('ArrowDown')
    const items = h.host.getByRole('menuitemradio')
    assert.deepEqual(await items.allInnerTexts(),
      ['Thin', 'Extra Light', 'Light', 'Regular', 'Medium', 'Semi Bold', 'Bold', 'Extra Bold', 'Black'])
    const bold = items.filter({ hasText: /^Bold$/ })
    assert.equal(await bold.getAttribute('aria-checked'), 'true')
    assert.equal(await bold.evaluate(node => node.getRootNode().activeElement === node), true)
    const highlighted = () => items.evaluateAll(nodes => nodes
      .filter(node => getComputedStyle(node).backgroundColor === 'rgb(0, 111, 201)').map(node => node.textContent))
    assert.deepEqual(await highlighted(), ['Bold'])
    await h.page.keyboard.press('ArrowDown')
    assert.deepEqual(await highlighted(), ['Extra Bold'], 'Only the focused row is blue')
    await h.page.keyboard.press('ArrowUp'); await h.page.keyboard.press('ArrowUp')
    assert.deepEqual(await highlighted(), ['Semi Bold'])
    await h.page.keyboard.press('Escape')

    await h.select()
    const wrap = h.host.getByRole('button', { name: 'Wrap', exact: true })
    assert.equal(await wrap.getAttribute('aria-pressed'), 'true')
    await wrap.hover()
    assert.equal(await wrap.evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(229, 244, 255)')
    await h.host.getByRole('button', { name: 'Independent corners', exact: true }).click()
    const corners = h.host.getByRole('button', { name: 'Independent corners', exact: true })
    assert.equal(await corners.getAttribute('aria-pressed'), 'true')
    await corners.hover()
    assert.equal(await corners.evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(229, 244, 255)')
    assert.equal(await writes(h), 0)
  } finally { await h.close() }
})

test('typing a replacement mid-burst saves once, and Effects and Stroke opacity step cleanly', async () => {
  const h = await createHarness()
  try {
    await h.open(); await h.select()
    const width = h.field('Width')
    await width.click()
    await width.press('ArrowUp')
    assert.equal(await h.css('width'), '241px')
    await h.page.keyboard.type('300')
    await width.press('Enter'); await h.settled()
    assert.equal(await h.css('width'), '300px')
    assert.deepEqual((await h.journal()).map(edit => edit.requested), ['300px'], 'Typing mid-burst saves only the typed value')
    await undo(h)
    assert.equal(await h.css('width'), '240px')

    // Stroke opacity click-select + Shift+Arrow burst saves once.
    const strokeAlpha = h.field('Stroke opacity')
    await strokeAlpha.click()
    assert.equal(await selected(strokeAlpha), '100')
    await strokeAlpha.press('Shift+ArrowDown')
    await strokeAlpha.press('ArrowDown')
    await strokeAlpha.press('Enter'); await h.settled()
    assert.equal(await strokeAlpha.inputValue(), '89')
    assert.equal((await h.journal()).length, 1)

    // Effects popup: negative X stepping, Enter keeps focus without double-saving, Escape cancels burst only, Effect opacity steps.
    await h.host.locator('[data-inspector-section="Effects"]').getByRole('button', { name: 'Add effect', exact: true }).click()
    const dialog = h.host.getByRole('dialog', { name: 'Effect settings', exact: true })
    await dialog.waitFor()
    const beforeX = (await h.journal()).length
    const x = dialog.getByLabel('X', { exact: true })
    await x.click()
    await x.press('ArrowDown')
    await x.press('Shift+ArrowDown')
    assert.equal(await x.inputValue(), '-11')
    await x.press('Enter'); await h.settled()
    assert.equal((await h.journal()).length, beforeX + 1, 'Effects X burst + Enter saves once')
    assert.equal(await x.evaluate(node => node.getRootNode().activeElement === node), true, 'Enter keeps focus in Effects popup')

    await x.press('ArrowUp'); await x.press('ArrowUp')
    assert.equal(await x.inputValue(), '-9')
    await x.press('Escape')
    assert.equal(await x.inputValue(), '-11')
    assert.equal(await dialog.isVisible(), true, 'Escape during burst keeps Effect settings open')
    assert.equal((await h.journal()).length, beforeX + 1)

    const effectAlpha = dialog.getByLabel('Effect opacity', { exact: true })
    await effectAlpha.click()
    assert.equal(await selected(effectAlpha), '25')
    await effectAlpha.press('Shift+ArrowUp')
    await effectAlpha.press('Enter'); await h.settled()
    assert.equal(await effectAlpha.inputValue(), '35')
    assert.equal((await h.journal()).length, beforeX + 2)
  } finally { await h.close() }
})
