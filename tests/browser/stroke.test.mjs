import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

const sides = ['top', 'right', 'bottom', 'left']
const button = (h, name) => h.host.getByRole('button', { name, exact: true })
const stroke = h => h.host.locator('[data-inspector-section="Stroke"]')
const inline = h => h.app.locator('#target').evaluate(node => node.style.cssText)
const applyInline = (h, value) => h.app.locator('#target').evaluate((node, css) => { node.style.cssText = css }, value)
const values = (h, part) => Promise.all(sides.map(side => h.css('border-' + side + '-' + part)))
const widths = async (h, expected) => assert.deepEqual(await values(h, 'width'), expected.map(value => value + 'px'))
const undo = async h => { await h.previewAction('Undo last preview'); await h.settled() }
const menu = h => h.host.getByRole('menu', { name: 'Stroke sides', exact: true })
const choose = async (h, name) => {
  await button(h, 'Edit stroke sides').click()
  await menu(h).getByRole('menuitemradio', { name, exact: true }).click()
  await h.settled()
}
const colorPicker = h => h.host.getByRole('dialog', { name: 'Color picker', exact: true })
const checkGroup = (records, size) => {
  assert.equal(records.length, size)
  assert.ok(records.every(record => record.stroke && record.group === records[0].id))
}

test('adding and removing Stroke each save one undoable operation and Add opens the Custom picker', async () => {
  const h = await createHarness({ pendingEdits: true })
  try {
    await applyInline(h, 'border: 8px none teal !important; border-radius: 12px; padding: 18px')
    const initial = await inline(h)
    await h.open()
    await h.select()
    assert.equal(await stroke(h).getByRole('spinbutton').count(), 0)
    await button(h, 'Add stroke').press('Enter')
    await colorPicker(h).waitFor()
    assert.equal(await colorPicker(h).getByRole('tab', { name: 'Custom' }).getAttribute('aria-selected'), 'true')
    await widths(h, [1, 1, 1, 1])
    assert.deepEqual(await values(h, 'style'), Array(4).fill('solid'))
    assert.deepEqual(await values(h, 'color'), Array(4).fill('rgb(0, 0, 0)'))
    assert.equal(await h.css('border-top-left-radius'), '12px')
    checkGroup(await h.journal(), 12)
    await colorPicker(h).getByRole('textbox', { name: 'Custom color value' }).press('Escape')
    await undo(h)
    assert.equal(await inline(h), initial)
    assert.equal((await h.journal()).length, 0)

    await button(h, 'Add stroke').click()
    await colorPicker(h).waitFor()
    await colorPicker(h).getByRole('textbox', { name: 'Custom color value' }).press('Escape')
    const added = await inline(h)
    await button(h, 'Remove stroke').press('Enter')
    await h.settled()
    await widths(h, [0, 0, 0, 0])
    assert.equal(await button(h, 'Add stroke').evaluate(node => node.getRootNode().activeElement === node), true)
    const records = await h.journal()
    checkGroup(records.slice(12), 4)
    assert.ok(records.slice(12).every(record => record.requested === 'none'))
    await h.previewAction('Show original')
    assert.equal(await inline(h), initial)
    assert.equal(await button(h, 'Add stroke').isDisabled(), true)
    await h.previewAction('Show previews')
    await h.settled()
    await widths(h, [0, 0, 0, 0])
    await undo(h)
    assert.equal(await inline(h), added)
    await undo(h)
    assert.equal(await inline(h), initial)
  } finally { await h.close() }
})

test('the Stroke sides menu applies presets with grouped Undo and Custom keeps its shared Weight field', async () => {
  const h = await createHarness()
  try {
    await h.open()
    await h.select()
    const trigger = button(h, 'Edit stroke sides')
    await trigger.press('ArrowDown')
    const items = menu(h).getByRole('menuitemradio')
    assert.deepEqual(await items.allTextContents(), ['All', 'Top', 'Bottom', 'Left', 'Right', 'Custom'])
    assert.equal(await items.first().getAttribute('aria-checked'), 'true')
    await items.first().press('ArrowDown')
    await items.nth(1).press('ArrowDown')
    assert.equal(await items.nth(2).evaluate(node => node.getRootNode().activeElement === node), true)
    await items.nth(2).press('Enter')
    await h.settled()
    await widths(h, [0, 0, 1, 0])
    checkGroup(await h.journal(), 3)
    await undo(h)
    await widths(h, [1, 1, 1, 1])
    assert.equal((await h.journal()).length, 0)

    await choose(h, 'Custom')
    const fields = stroke(h).getByRole('spinbutton', { name: /stroke weight/i })
    assert.deepEqual(await fields.evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))),
      ['Stroke weight', 'Left stroke weight', 'Top stroke weight', 'Right stroke weight', 'Bottom stroke weight'])
    const positions = await fields.evaluateAll(nodes => nodes.map(node => {
      const box = node.getBoundingClientRect()
      return [box.left, box.y]
    }))
    assert.ok(positions[0][1] < positions[1][1] && positions[1][1] < positions[3][1])
    assert.equal(positions[1][1], positions[2][1])
    assert.equal(positions[3][1], positions[4][1])
    assert.equal(positions[2][0] - positions[1][0], 96)
    assert.equal((await h.journal()).length, 0)
    await h.enter('Left stroke weight', 0)
    await h.settled()
    await h.enter('Right stroke weight', 0)
    await h.settled()
    await h.enter('Bottom stroke weight', 2)
    await h.settled()
    await widths(h, [1, 0, 2, 0])
    assert.equal(await h.field('Stroke weight').getAttribute('placeholder'), 'Mixed')
    assert.equal(await h.field('Left stroke weight').inputValue(), '0')
    const before = await h.journal()
    await trigger.click()
    await menu(h).getByRole('menuitemradio', { name: 'Custom' }).press('Escape')
    assert.equal(await trigger.evaluate(node => node.getRootNode().activeElement === node), true)
    await choose(h, 'All')
    await widths(h, [2, 2, 2, 2])
    checkGroup((await h.journal()).slice(before.length), 3)
    await undo(h)
    await widths(h, [1, 0, 2, 0])
    assert.deepEqual(await h.journal(), before)
    await h.enter('Stroke weight', 4)
    await h.settled()
    await widths(h, [4, 4, 4, 4])
    await undo(h)
    await widths(h, [1, 0, 2, 0])
  } finally { await h.close() }
})

test('Stroke keeps a variable across side edits and comparison, and rolls failed groups back', async () => {
  const h = await createHarness({
    colorCatalog: { source: 'theme.css', names: ['--accent'] },
    appStyles: ':root { --accent: oklch(.7 .1 240 / .6); }',
  })
  try {
    await applyInline(h, 'border-width: 2px; border-style: solid; border-color: var(--accent)')
    const prior = await inline(h)
    await h.open()
    await h.select()
    await button(h, 'Stroke variable accent').waitFor()
    const removeBox = await button(h, 'Remove stroke').boundingBox()
    const sidesBox = await button(h, 'Edit stroke sides').boundingBox()
    assert.equal(removeBox.x, sidesBox.x)
    await choose(h, 'Bottom')
    await widths(h, [0, 0, 2, 0])
    assert.equal(await button(h, 'Stroke variable accent').isVisible(), true)
    await button(h, 'Detach stroke variable').click()
    await h.settled()
    assert.deepEqual(await values(h, 'color'), Array(4).fill('oklch(0.7 0.1 240 / 0.6)'))
    assert.doesNotMatch(await inline(h), /var\(--accent\)/)
    await undo(h)
    assert.match(await inline(h), /var\(--accent\)/)

    const selected = await inline(h)
    const edits = await h.journal()
    await h.app.evaluate(() => { window.__settings.failSave = window.__saveCount + 1 })
    await choose(h, 'All')
    assert.equal(await inline(h), selected)
    assert.deepEqual(await h.journal(), edits)
    assert.match(await h.host.locator('#status').textContent(), /Simulated save failure/)
    await h.previewAction('Show original')
    assert.equal(await inline(h), prior)
    assert.equal(await button(h, 'Edit stroke sides').isDisabled(), true)
    assert.equal(await button(h, 'Remove stroke').isDisabled(), true)
    assert.equal(await h.field('Stroke weight').isDisabled(), true)
    await h.previewAction('Show previews')
    await h.settled()
    assert.equal(await inline(h), selected)
    await undo(h)
    assert.equal(await inline(h), prior)
    await button(h, 'Remove stroke').click()
    await h.settled()
    await button(h, 'Add stroke').click()
    await colorPicker(h).waitFor()
    await colorPicker(h).getByRole('textbox', { name: 'Custom color value' }).press('Escape')
    assert.deepEqual(await values(h, 'color'), Array(4).fill('rgb(0, 0, 0)'))
    await undo(h)
    assert.match(await inline(h), /var\(--accent\)/)
    await undo(h)
    assert.equal(await inline(h), prior)
  } finally { await h.close() }
})

test('Stroke activates missing sides, keeps dashed and dotted paint editable, and rejects a CSS override', async () => {
  const h = await createHarness()
  try {
    await applyInline(h, 'border-style: dashed none dotted; border-width: 1px 7px 2px; border-color: rgba(51, 102, 153, .6)')
    const prior = await inline(h)
    await h.open()
    await h.select()
    const hex = stroke(h).getByRole('textbox', { name: 'Stroke color', exact: true })
    assert.equal(await hex.inputValue(), '336699')
    await hex.fill('123456')
    await hex.press('Enter')
    await h.settled()
    assert.deepEqual(await values(h, 'color'), [
      'rgba(18, 52, 86, 0.6)', 'rgba(51, 102, 153, 0.6)', 'rgba(18, 52, 86, 0.6)', 'rgba(51, 102, 153, 0.6)',
    ])
    await undo(h)
    await choose(h, 'All')
    await widths(h, [2, 2, 2, 2])
    assert.deepEqual(await values(h, 'style'), ['dashed', 'solid', 'dotted', 'solid'])
    await h.enter('Stroke opacity', 0)
    await h.settled()
    assert.deepEqual(await values(h, 'color'), Array(4).fill('rgba(51, 102, 153, 0)'))
    await button(h, 'Remove stroke').waitFor()
    await undo(h)
    await undo(h)
    assert.equal(await inline(h), prior)
    const override = await h.app.addStyleTag({ content: '#target { border-right-style: none !important }' })
    await choose(h, 'All')
    assert.equal(await inline(h), prior)
    assert.deepEqual(await h.journal(), [])
    await override.evaluate(node => node.remove())
    await h.enter('Bottom stroke weight', -2)
    assert.equal(await h.field('Bottom stroke weight').getAttribute('aria-invalid'), 'true')
    const validation = stroke(h).getByRole('alert')
    assert.equal(await validation.textContent(), 'Enter a bottom weight from 0 to 2000 px.')
    const messageBox = await validation.boundingBox()
    const sectionBox = await stroke(h).boundingBox()
    assert.ok(messageBox.x >= sectionBox.x && messageBox.x + messageBox.width <= sectionBox.x + sectionBox.width)
    await h.field('Bottom stroke weight').press('Escape')
    assert.equal(await h.field('Bottom stroke weight').inputValue(), '2')
    await applyInline(h, prior + ' border-bottom-color: teal;')
    await h.select()
    assert.equal(await hex.getAttribute('placeholder'), 'Mixed')
    assert.equal(await h.field('Stroke opacity').isDisabled(), true)
    await hex.focus()
    assert.notEqual(await hex.evaluate(input => getComputedStyle(input.parentElement).boxShadow), 'none')
  } finally { await h.close() }
})

test('a pending Add stays tied to the original box and replays only on its saved route', async () => {
  const h = await createHarness({ holdSave: 1 })
  try {
    await applyInline(h, 'border: none; border-radius: 9px')
    const prior = await inline(h)
    await h.open()
    await h.select()
    await button(h, 'Add stroke').click()
    await h.app.waitForFunction(() => Boolean(window.__releaseSave))
    assert.equal(await button(h, 'Add stroke').getAttribute('aria-disabled'), 'true')
    await h.select('#other')
    await h.app.evaluate(() => window.__releaseSave())
    await h.settled()
    assert.equal(await colorPicker(h).count(), 0)
    assert.equal(await h.app.locator('#other').evaluate(node => node.style.border), '')
    const records = await h.journal()
    assert.ok(records.length > 0 && records.every(edit => edit.target.id === 'target' && edit.route === '/'))
    await h.app.evaluate(() => history.pushState({}, '', '/other'))
    await h.app.waitForFunction(expected => document.querySelector('#target').style.cssText === expected, prior)
    assert.equal(await h.css('border-top-width'), '0px')
    await h.app.evaluate(() => history.back())
    await h.app.waitForFunction(() => getComputedStyle(document.querySelector('#target')).borderTopWidth === '1px')
    await h.settled()
    await h.select()
    await undo(h)
    assert.equal(await inline(h), prior)
  } finally { await h.close() }
})

test('a saved legacy border-width shorthand survives a grouped preset, comparison, and Undo', async () => {
  const h = await createHarness({ journal: [{
    id: 'legacy-border-width', route: '/', target: { tag: 'div', id: 'target', slot: null },
    property: 'border-width', before: '1px', requested: '2px', observed: '2px', restore: 'unique',
  }] })
  try {
    await h.open()
    await h.select()
    await widths(h, [2, 2, 2, 2])
    await choose(h, 'Bottom')
    await widths(h, [0, 0, 2, 0])
    await h.previewAction('Show original')
    await widths(h, [1, 1, 1, 1])
    await h.previewAction('Show previews')
    await h.settled()
    await widths(h, [0, 0, 2, 0])
    await undo(h)
    await widths(h, [2, 2, 2, 2])
    await undo(h)
    await widths(h, [1, 1, 1, 1])
    assert.equal(await inline(h), '')
  } finally { await h.close() }
})

test('app override on one border side preserves that side and restores the other three on Undo', async () => {
  const h = await createHarness({ appStyles: '#target { border: 2px solid rgb(0, 0, 0); }' })
  try {
    await h.open()
    await h.select()
    const hex = stroke(h).getByRole('textbox', { name: 'Stroke color', exact: true })
    await hex.fill('FF0000')
    await hex.press('Enter')
    await h.settled()
    assert.deepEqual(await values(h, 'color'), Array(4).fill('rgb(255, 0, 0)'))
    await h.app.locator('#target').evaluate(node => { node.style.borderTopColor = 'rgb(0, 0, 255)' })
    await h.app.waitForFunction(() => getComputedStyle(document.querySelector('#target')).borderRightColor === 'rgb(0, 0, 0)')
    assert.deepEqual(await values(h, 'color'), [
      'rgb(0, 0, 255)', 'rgb(0, 0, 0)', 'rgb(0, 0, 0)', 'rgb(0, 0, 0)',
    ])
  } finally { await h.close() }
})

test('editing Stroke opacity clears only its own validation and retains its description', async () => {
  const h = await createHarness()
  try {
    await h.open()
    await h.select()
    const hex = stroke(h).getByRole('textbox', { name: 'Stroke color', exact: true })
    const opacity = h.field('Stroke opacity')
    const colorError = stroke(h).locator('#control-border-color-error')
    const opacityError = stroke(h).locator('#control-stroke-opacity-error')

    await opacity.evaluate(input => {
      const help = input.ownerDocument.createElement('span')
      help.id = 'stroke-opacity-help'
      help.textContent = 'Percentage from 0 to 100'
      help.hidden = true
      input.parentElement.append(help)
      input.setAttribute('aria-describedby', help.id)
    })
    await hex.fill('invalid-color')
    await hex.press('Enter')
    await h.enter('Stroke opacity', 101)
    assert.equal(await colorError.textContent(), 'Enter a valid stroke color.')
    assert.equal(await opacityError.textContent(), 'Enter an opacity from 0 to 100%.')
    assert.equal(await opacity.getAttribute('aria-describedby'), 'stroke-opacity-help control-stroke-opacity-error')

    await opacity.fill('80')
    assert.equal(await opacityError.count(), 0)
    assert.equal(await opacity.getAttribute('aria-invalid'), null)
    assert.equal(await opacity.getAttribute('aria-describedby'), 'stroke-opacity-help')
    assert.equal(await hex.getAttribute('aria-invalid'), 'true')
    assert.equal(await hex.getAttribute('aria-describedby'), 'control-border-color-error')
    assert.equal(await colorError.isVisible(), true)
    await opacity.press('Enter')
    await h.settled()
    assert.equal(await colorError.isVisible(), true)
    assert.equal(await hex.getAttribute('aria-invalid'), 'true')
    assert.deepEqual(await values(h, 'color'), Array(4).fill('rgba(28, 28, 28, 0.8)'))
    assert.equal((await h.operations()).length, 1)
  } finally { await h.close() }
})

test('choosing the starting black in a mixed Stroke picker saves one undoable edit', async () => {
  const h = await createHarness()
  try {
    await applyInline(h, 'border-color: red blue')
    const original = await values(h, 'color')
    await h.open()
    await h.select()
    await button(h, 'Open stroke color picker').click()
    const color = colorPicker(h).getByRole('textbox', { name: 'Custom color value' })
    assert.equal(await color.inputValue(), '000000')
    assert.deepEqual(await h.journal(), [])
    await color.fill('#000000')
    await color.press('Enter')
    await h.settled()
    assert.deepEqual(await values(h, 'color'), Array(4).fill('rgb(0, 0, 0)'))
    checkGroup(await h.journal(), 4)
    await color.press('Enter')
    await h.settled()
    checkGroup(await h.journal(), 4)
    await color.press('Escape')
    await undo(h)
    assert.deepEqual(await values(h, 'color'), original)
  } finally { await h.close() }
})

test('sketch Stroke rejects invalid text and keeps drafts scoped to the selected surface', async () => {
  const h = await createHarness({ canvas: true, dock: true })
  try {
    if (!await h.page.locator('body[data-expanded]').count()) {
      await h.page.getByRole('button', { name: 'Expand flow' }).click()
    }
    await h.open()
    const dock = h.page.locator('#localhost-inspector-dock')
    const surface = (id, width) => dock.evaluate((node, { id, width }) => {
      node.setAttribute('data-canvas-page', '')
      node.dataset.canvasPaintKind = 'Rectangle'
      node.dataset.canvasPaintTarget = 'sketch:' + id
      node.dataset.canvasBackground = JSON.stringify({ color: '#fff', opacity: 100, visible: true })
      node.dataset.surfaceGeometry = JSON.stringify({ width, height: 80, weight: 1, stroke: '#215A89' })
    }, { id, width })
    await surface('a', 100)
    await dock.evaluate(node => {
      node.geometryRequests = []
      node.addEventListener('set-inspector-surface-geometry', event => {
        node.geometryRequests.push(JSON.parse(event.detail))
      }, true)
    })
    const color = h.host.getByRole('textbox', { name: 'Rectangle stroke color', exact: true })
    const status = h.host.locator('#status[data-error]')
    await color.fill('invalid-color')
    await color.press('Enter')
    assert.equal(await status.textContent(), 'Enter a solid color for the rectangle stroke.')
    assert.deepEqual(await dock.evaluate(node => node.geometryRequests), [])
    await color.fill('000000')
    await color.press('Enter')
    assert.equal(await status.count(), 0)
    assert.deepEqual(await dock.evaluate(node => node.geometryRequests), [
      { key: 'sketch:a', changes: { stroke: 'rgb(0, 0, 0)' } },
    ])

    const width = h.field('Rectangle width')
    await width.fill('135')
    await surface('a', 105)
    assert.equal(await width.evaluate(input => input.defaultValue), '105')
    assert.equal(await width.inputValue(), '135')
    await surface('b', 120)
    assert.equal(await width.inputValue(), '120')
    assert.equal(await dock.evaluate(node => node.geometryRequests.length), 1)
  } finally { await h.close() }
})
