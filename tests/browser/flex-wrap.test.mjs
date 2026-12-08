import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

const button = (h, name) => h.host.getByRole('button', { name, exact: true })
const undo = async h => { await h.previewAction('Undo last preview'); await h.settled() }
const axes = h => Promise.all([h.css('row-gap'), h.css('column-gap')])
const target = h => h.app.locator('body > #target')
const readInlineGaps = h => target(h).evaluate(node => ['row-gap', 'column-gap'].map(property =>
  [node.style.getPropertyValue(property), node.style.getPropertyPriority(property)]))
const choose = async (h, gap, option) => {
  const label = gap + ' options'
  await button(h, label).press('ArrowDown')
  await h.host.getByRole('menu', { name: label }).getByRole('menuitemradio', { name: option, exact: true }).press('Enter')
  await h.settled()
}

test('Wrap and Reverse stay independent and physical gap fields follow CSS axes', async () => {
  const h = await createHarness()
  try {
    await h.open(); await h.select()
    await button(h, 'Reverse flow').click(); await h.settled()
    await button(h, 'Wrap').press('Enter'); await h.settled()
    assert.equal(await h.css('flex-wrap'), 'wrap')
    assert.equal(await h.css('flex-direction'), 'row-reverse')
    await h.enter('Horizontal gap', 21); await h.settled()
    await h.enter('Vertical gap', 9); await h.settled()
    await button(h, 'Vertical flow').click(); await h.settled()
    assert.equal(await button(h, 'Wrap').getAttribute('aria-pressed'), 'true')
    assert.equal(await button(h, 'Reverse flow').getAttribute('aria-pressed'), 'true')
    assert.equal(await h.css('flex-direction'), 'column-reverse')
    assert.deepEqual(await axes(h), ['9px', '21px'])
    assert.deepEqual(await h.host.locator('.li-gap-fields input').evaluateAll(inputs => inputs.map(input => input.value)), ['9', '21'])
    assert.deepEqual((await h.journal()).map(edit => edit.property),
      ['flex-direction', 'flex-wrap', 'column-gap', 'row-gap', 'flex-direction'])
    await button(h, 'Wrap').click(); await h.settled()
    assert.equal(await h.css('flex-wrap'), 'nowrap')
    assert.equal(await h.css('flex-direction'), 'column-reverse')
    assert.equal(await h.field('Gap').getAttribute('aria-valuetext'), 'Mixed')
    assert.deepEqual(await axes(h), ['9px', '21px'])
  } finally { await h.close() }
})

test('wrapped Auto transfers across direction as one save and keeps line alignment independent', async () => {
  const appStyles = '#target { flex-flow: row-reverse wrap-reverse; gap: 9px 21px; align-content: center; }'
  const h = await createHarness({ appStyles })
  let journal
  try {
    await h.open(); await h.select()
    const matrix = h.host.getByRole('group', { name: 'Container alignment' }).getByRole('button')
    await choose(h, 'Vertical gap', 'Auto')
    assert.equal(await h.css('align-content'), 'space-between')
    assert.equal(await h.css('justify-content'), 'start')
    assert.equal(await matrix.count(), 9)
    await button(h, 'Vertical flow').click(); await h.settled()
    assert.equal(await h.css('flex-wrap'), 'wrap-reverse')
    assert.equal(await h.css('flex-direction'), 'column-reverse')
    assert.equal(await h.css('justify-content'), 'space-between')
    assert.equal(await h.css('align-content'), 'center')
    assert.equal(await h.field('Vertical gap').getAttribute('aria-valuetext'), 'Auto')
    assert.equal(await h.field('Horizontal gap').inputValue(), '21')
    assert.equal(await matrix.count(), 3)
    assert.equal((await h.operations()).length, 2)
    journal = await h.journal()
    assert.deepEqual(journal.slice(1).map(edit => edit.group), Array(3).fill(journal[1].id))
    await undo(h)
    assert.equal(await h.css('flex-direction'), 'row-reverse')
    assert.equal(await h.css('justify-content'), 'start')
    assert.equal(await h.css('align-content'), 'space-between')
    await choose(h, 'Horizontal gap', 'Auto')
    assert.equal(await h.field('Horizontal gap').getAttribute('aria-valuetext'), 'Auto')
    assert.equal(await h.field('Vertical gap').getAttribute('aria-valuetext'), 'Auto')
    assert.equal(await matrix.count(), 3)
    await choose(h, 'Vertical gap', 'Fixed')
    assert.equal(await h.css('align-content'), 'center')
    assert.equal(await h.css('justify-content'), 'space-between')
    assert.deepEqual(await axes(h), ['9px', '21px'])
  } finally { await h.close() }
  const reopened = await createHarness({ appStyles, journal })
  try {
    await reopened.open(); await reopened.select()
    assert.equal(await reopened.css('flex-direction'), 'column-reverse')
    assert.equal(await reopened.css('justify-content'), 'space-between')
    assert.equal(await reopened.css('align-content'), 'center')
    await undo(reopened)
    await choose(reopened, 'Vertical gap', 'Fixed')
    assert.equal(await reopened.css('align-content'), 'center')
  } finally { await reopened.close() }
})

test('Mixed gap restores both declarations and priorities on failure, Original, and grouped Undo', async () => {
  const h = await createHarness({ failSave: 1 })
  try {
    await target(h).evaluate(node => {
      node.style.setProperty('row-gap', '9px', 'important')
      node.style.setProperty('column-gap', '21px')
    })
    await h.open(); await h.select()
    const gap = h.field('Gap')
    assert.equal(await gap.getAttribute('placeholder'), 'Mixed')
    await gap.focus()
    await gap.press('Escape')
    assert.deepEqual(await h.journal(), [])
    await gap.press('e')
    await gap.press('Enter')
    assert.equal(await gap.getAttribute('aria-invalid'), 'true')
    await gap.press('Escape')
    await h.enter('Gap', 2001)
    assert.equal(await gap.getAttribute('aria-invalid'), 'true')
    await gap.press('Escape')
    assert.equal(await gap.getAttribute('aria-invalid'), null)
    assert.deepEqual(await h.journal(), [])

    await h.enter('Gap', 12); await h.settled()
    assert.match(await h.host.locator('#status').innerText(), /Simulated save failure/)
    assert.deepEqual(await readInlineGaps(h), [['9px', 'important'], ['21px', '']])
    assert.deepEqual(await h.journal(), [])
    assert.equal(await gap.getAttribute('aria-valuetext'), 'Mixed')
    await h.enter('Gap', 12); await h.settled()
    assert.deepEqual(await axes(h), ['12px', '12px'])
    const [row, column] = await h.journal()
    assert.deepEqual([row.before, column.before], ['9px', '21px'])
    assert.equal(row.group, column.group)
    assert.equal((await h.operations()).length, 1)

    await h.previewAction('Show original'); await h.settled()
    assert.equal(await gap.isDisabled(), true)
    assert.equal(await button(h, 'Wrap').isDisabled(), true)
    assert.equal(await button(h, 'Gap options').isDisabled(), true)
    assert.equal(await gap.getAttribute('placeholder'), 'Mixed')
    assert.deepEqual(await readInlineGaps(h), [['9px', 'important'], ['21px', '']])
    await h.previewAction('Show previews'); await h.settled()
    assert.deepEqual(await axes(h), ['12px', '12px'])
    await undo(h)
    assert.deepEqual(await readInlineGaps(h), [['9px', 'important'], ['21px', '']])
    assert.equal(await gap.getAttribute('aria-valuetext'), 'Mixed')
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})

test('Auto transfer leaves direction and distributions untouched if inline ownership is unsafe', async () => {
  const h = await createHarness()
  try {
    await target(h).evaluate(node => {
      node.style.flexWrap = 'wrap'
      node.style.setProperty('--layout', 'space-between start')
      node.style.placeContent = 'var(--layout)'
    })
    await h.open(); await h.select()
    await button(h, 'Vertical flow').click(); await h.settled()
    assert.equal(await h.css('flex-direction'), 'row')
    assert.equal(await h.css('justify-content'), 'start')
    assert.equal(await h.css('align-content'), 'space-between')
    assert.equal(await target(h).evaluate(node => node.style.placeContent), 'var(--layout)')
    assert.match(await h.host.locator('#status').innerText(), /cannot be edited and restored safely/)
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})

test('a wrapped axis layers over a legacy shorthand and restores independently after navigation', async () => {
  const h = await createHarness()
  try {
    await h.open(); await h.select()
    await h.enter('Gap', 14); await h.settled()
    await button(h, 'Wrap').click(); await h.settled()
    await h.enter('Vertical gap', -7); await h.settled()
    assert.deepEqual(await axes(h), ['0px', '14px'])
    await h.app.evaluate(() => history.pushState({}, '', '/another-page'))
    await h.app.waitForFunction(() => getComputedStyle(document.getElementById('target')).gap === '8px')
    await h.app.evaluate(() => history.back())
    await h.app.waitForFunction(() => getComputedStyle(document.getElementById('target')).gap === '0px 14px')
    await h.settled()
    await undo(h)
    assert.deepEqual(await axes(h), ['14px', '14px'])
    assert.equal(await h.css('flex-wrap'), 'wrap')
  } finally { await h.close() }
})

test('wrapped gaps show the shorthand binding and require detachment before editing an axis', async () => {
  const h = await createHarness({
    appStyles: ':root { --space-wrap: 11px }',
    spacingCatalog: { source: 'spacing.css', names: ['--space-wrap'] },
  })
  try {
    await target(h).evaluate(node => { node.style.gap = 'var(--space-wrap)' })
    await h.open(); await h.select()
    await button(h, 'Wrap').click(); await h.settled()
    await button(h, '11, Vertical gap variable space-wrap').waitFor()
    await button(h, 'Horizontal gap options').click()
    assert.equal(await h.host.getByRole('menuitem', { name: 'Apply variable…' }).count(), 0)
    await h.host.getByRole('menuitem', { name: 'Detach variable', exact: true }).click()
    await h.settled()
    assert.equal(await target(h).evaluate(node => node.style.gap), '11px')
    await h.enter('Horizontal gap', 22); await h.settled()
    assert.deepEqual(await axes(h), ['11px', '22px'])
    await undo(h)
    await undo(h)
    assert.equal(await target(h).evaluate(node => node.style.gap), 'var(--space-wrap)')
  } finally { await h.close() }
})

test('stacked gap previews preserve an app-owned axis equal to an earlier preview layer', async () => {
  const h = await createHarness({ appStyles: '#target { gap: 8px; }' })
  try {
    await h.open()
    await h.select()
    await h.enter('Gap', 12)
    await h.settled()
    await h.enter('Gap', 16)
    await h.settled()
    assert.deepEqual(await axes(h), ['16px', '16px'])
    await target(h).evaluate(node => { node.style.rowGap = '12px' })
    await h.app.waitForFunction(() => getComputedStyle(document.querySelector('#target')).columnGap === '8px')
    assert.deepEqual(await axes(h), ['12px', '8px'])
    await undo(h)
    await undo(h)
    assert.deepEqual(await axes(h), ['12px', '8px'])
  } finally { await h.close() }
})
