import assert from 'node:assert/strict'
import test from 'node:test'
import { cornerProperties } from '../../journal-values.mjs'
import { createHarness } from './harness.mjs'

const cornerFields = ['Top-left', 'Top-right', 'Bottom-left', 'Bottom-right'].map(side => side + ' corner radius')
const radii = h => Promise.all(cornerProperties.map(property => h.css(property)))
const displayed = h => Promise.all(cornerFields.map(name => h.field(name).inputValue()))
const toggle = h => h.host.getByRole('button', { name: 'Independent corners', exact: true })
const selectedText = field => field.evaluate(input => input.value.substring(input.selectionStart, input.selectionEnd))
const action = async (h, name) => { await h.previewAction(name); await h.settled() }
const mixedStyle = '#target { border-radius: 2px 4px 8px 6px }'

test('opacity selects the percentage and saves clamped decimals through compare and Undo', async () => {
  const h = await createHarness({ pendingEdits: true })
  try {
    await h.open(); await h.select()
    const field = h.field('Opacity')
    await field.click()
    assert.equal(await selectedText(field), '100%')
    await h.page.keyboard.insertText('37.5%')
    assert.equal(await h.css('opacity'), '1', 'draft stays in the field')
    await field.press('Tab'); await h.settled()
    assert.equal(await h.css('opacity'), '0.375')
    assert.equal(await field.inputValue(), '37.5%')
    const [first] = await h.journal()
    assert.deepEqual([first.property, first.requested, first.observed], ['opacity', '0.375', '0.375'])
    await h.enter('Opacity', 'wrong'); await h.settled()
    assert.equal(await field.inputValue(), '37.5%')
    assert.equal(await field.getAttribute('aria-invalid'), 'true')
    assert.equal((await h.journal()).length, 1)
    await h.enter('Opacity', '120%'); await h.settled()
    assert.equal(await field.inputValue(), '100%')
    await h.enter('Opacity', '-5'); await h.settled()
    assert.equal(await field.inputValue(), '0%')
    assert.equal(await h.css('opacity'), '0')
    assert.deepEqual((await h.journal()).map(edit => edit.requested), ['0.375', '1', '0'])
    await action(h, 'Show original')
    assert.equal(await field.isDisabled(), true)
    assert.equal(await field.inputValue(), '100%')
    assert.equal(await h.css('opacity'), '1')
    await action(h, 'Show previews')
    assert.equal(await field.inputValue(), '0%')
    await action(h, 'Undo last preview')
    await action(h, 'Undo last preview')
    assert.equal(await field.inputValue(), '37.5%')
    await h.enter('Opacity', '0.00001'); await h.settled()
    assert.equal(await field.inputValue(), '0.00001%')
    assert.equal((await h.journal()).at(-1).requested, '0.0000001')
    await action(h, 'Show original')
    await action(h, 'Show previews')
    assert.equal(await field.inputValue(), '0.00001%')
    await action(h, 'Undo last preview')
    await action(h, 'Undo last preview')
    assert.equal(await field.inputValue(), '100%')
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})

test('mixed corners collapse without a write and a shared edit undoes all four corners', async () => {
  const h = await createHarness({ appStyles: mixedStyle, pendingEdits: true, failSave: 4 })
  try {
    await h.open(); await h.select()
    const shared = h.field('Corner radius')
    assert.equal(await shared.inputValue(), 'Mixed')
    assert.equal(await toggle(h).getAttribute('aria-expanded'), 'false')
    await shared.focus()
    assert.equal(await selectedText(shared), 'Mixed')
    await shared.press('Tab')
    await h.page.keyboard.press('Space')
    assert.equal(await toggle(h).getAttribute('aria-pressed'), 'true')
    assert.equal(await toggle(h).evaluate(button => button.getRootNode().activeElement === button), true)
    await h.page.keyboard.press('Tab')
    for (const [index, name] of cornerFields.entries()) {
      assert.equal(await selectedText(h.field(name)), ['2', '4', '6', '8'][index])
      assert.equal(await h.field(name).evaluate(input => input.getRootNode().activeElement === input), true)
      await h.page.keyboard.press('Tab')
    }
    await toggle(h).click()
    await h.select('#other'); await h.select()
    assert.equal(await toggle(h).getAttribute('aria-expanded'), 'false')
    assert.equal(await shared.inputValue(), 'Mixed')
    assert.deepEqual(await h.journal(), [])
    assert.deepEqual(await radii(h), ['2px', '4px', '6px', '8px'])
    await toggle(h).click()
    assert.deepEqual(await displayed(h), ['2', '4', '6', '8'])
    await h.enter(cornerFields[2], '-5.5'); await h.settled()
    assert.deepEqual(await radii(h), ['2px', '4px', '0px', '8px'])
    const [single] = await h.journal()
    assert.deepEqual([single.property, single.requested, single.group], ['border-bottom-left-radius', '0px', undefined])
    await action(h, 'Undo last preview')
    await toggle(h).click()
    await h.enter('Corner radius', 'bad'); await h.settled()
    assert.equal(await shared.inputValue(), 'Mixed')
    assert.deepEqual(await h.journal(), [])
    await h.enter('Corner radius', '10'); await h.settled()
    const group = await h.journal()
    assert.deepEqual(group.map(edit => edit.property), cornerProperties)
    assert.ok(group.every(edit => edit.group === group[0].id && edit.requested === '10px'))
    await h.host.getByRole('tab', { name: 'Edits 1' }).waitFor()
    assert.deepEqual(await radii(h), ['10px', '10px', '10px', '10px'])
    await action(h, 'Undo last preview')
    assert.deepEqual(await radii(h), ['2px', '4px', '6px', '8px'])
    assert.equal(await shared.inputValue(), 'Mixed')
    assert.deepEqual(await h.journal(), [])

    await toggle(h).click()
    await h.enter(cornerFields[1], '9.5'); await h.settled()
    await h.enter('Corner radius', '12'); await h.settled()
    assert.match(await h.host.locator('#status').innerText(), /Simulated save failure/)
    assert.equal(await shared.inputValue(), 'Mixed')
    assert.deepEqual(await displayed(h), ['2', '9.5', '6', '8'])
    assert.deepEqual(await radii(h), ['2px', '9.5px', '6px', '8px'])
    assert.equal((await h.journal()).length, 1)
    await action(h, 'Show original')
    assert.equal(await toggle(h).isDisabled(), true)
    assert.equal(await toggle(h).getAttribute('aria-pressed'), 'true')
    assert.equal(await h.field(cornerFields[1]).isDisabled(), true)
    assert.deepEqual(await displayed(h), ['2', '4', '6', '8'])
    await action(h, 'Show previews')
    assert.deepEqual(await displayed(h), ['2', '9.5', '6', '8'])
  } finally { await h.close() }
})

test('legacy shorthand, individual and shared edits restore in order with inline priorities', async () => {
  const target = { tag: 'div', id: 'target', slot: null }
  const legacy = { id: 'legacy-radius', route: '/', target, property: 'border-radius', before: '2px 4px 8px 6px',
    requested: '10px', observed: '10px', restore: 'unique' }
  const settings = journal => ({ journal, flowPages: { '/': { body:
    '<script>document.getElementById("target").style.cssText = ' +
    '"border-radius: 2px 4px 8px 6px; border-top-right-radius: 4px !important"</script>',
  } } })
  let saved
  const priorities = h => h.app.locator('#target').evaluate((node, properties) =>
    properties.map(property => node.style.getPropertyPriority(property)), cornerProperties)
  const h = await createHarness(settings([legacy]))
  try {
    assert.deepEqual(await radii(h), ['10px', '10px', '10px', '10px'])
    await h.open(); await h.select(); await toggle(h).click()
    await h.enter(cornerFields[2], '14'); await h.settled()
    await h.enter('Corner radius', '18'); await h.settled()
    await action(h, 'Show original')
    assert.deepEqual(await radii(h), ['2px', '4px', '6px', '8px'])
    assert.deepEqual(await priorities(h), ['', 'important', '', ''])
    await action(h, 'Show previews')
    assert.deepEqual(await radii(h), ['18px', '18px', '18px', '18px'])
    saved = await h.journal()
  } finally { await h.close() }

  const reopened = await createHarness(settings(saved))
  try {
    await reopened.open()
    assert.deepEqual(await radii(reopened), ['18px', '18px', '18px', '18px'])
    await action(reopened, 'Undo last preview')
    assert.deepEqual(await radii(reopened), ['10px', '10px', '14px', '10px'])
    await action(reopened, 'Undo last preview')
    assert.deepEqual(await radii(reopened), ['10px', '10px', '10px', '10px'])
    assert.deepEqual((await reopened.journal()).map(edit => edit.id), [legacy.id])
    await action(reopened, 'Undo last preview')
    assert.deepEqual(await reopened.journal(), [])
    assert.deepEqual(await radii(reopened), ['2px', '4px', '6px', '8px'])
    assert.deepEqual(await priorities(reopened), ['', 'important', '', ''])

    await reopened.select()
    await reopened.enter('Corner radius', '18'); await reopened.settled()
    await reopened.app.locator('#target').evaluate(node =>
      node.style.setProperty('border-bottom-right-radius', '23px', 'important'))
    await reopened.host.getByText('The app changed a previewed style. Your edit is still saved.').waitFor()
    assert.deepEqual(await radii(reopened), ['2px', '4px', '6px', '23px'])
    await action(reopened, 'Undo last preview')
    assert.deepEqual(await radii(reopened), ['2px', '4px', '6px', '23px'])
    assert.deepEqual(await priorities(reopened), ['', 'important', '', 'important'])
  } finally { await reopened.close() }
})

test('unsupported radii stay readable and Undo restores an inline radius binding', async () => {
  const h = await createHarness({ appStyles: '#other { border-radius: 10% 4px 6px 2px / 10% 5px 6px 2px }' })
  try {
    await h.app.locator('#target').evaluate(node => {
      node.style.setProperty('--radius', '2px 4px 8px 6px')
      node.style.setProperty('border-radius', 'var(--radius)', 'important')
    })
    await h.open(); await h.select(); await toggle(h).click()
    await h.enter(cornerFields[0], '10'); await h.settled()
    assert.deepEqual(await radii(h), ['10px', '4px', '6px', '8px'])
    await h.enter('Corner radius', '14'); await h.settled()
    await action(h, 'Undo last preview')
    assert.deepEqual(await radii(h), ['10px', '4px', '6px', '8px'])
    await action(h, 'Undo last preview')
    assert.deepEqual(await radii(h), ['2px', '4px', '6px', '8px'])
    assert.deepEqual(await h.app.locator('#target').evaluate(node =>
      [node.style.borderRadius, node.style.getPropertyPriority('border-radius')]), ['var(--radius)', 'important'])

    await h.select('#other'); await toggle(h).click()
    const readOnly = field => field.evaluate(input => input.readOnly)
    assert.equal(await readOnly(h.field('Corner radius')), true)
    assert.deepEqual(await displayed(h), ['10%', '4px 5px', '2', '6'])
    assert.equal(await readOnly(h.field(cornerFields[0])), true)
    assert.equal(await readOnly(h.field(cornerFields[1])), true)
    await h.enter(cornerFields[2], '3.5'); await h.settled()
    assert.deepEqual(await displayed(h), ['10%', '4px 5px', '3.5', '6'])
  } finally { await h.close() }
})
