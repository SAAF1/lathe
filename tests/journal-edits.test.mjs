import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { pendingEdits, removePendingEdit, setPreviewVisibility } from '../journal-edits.mjs'
import { applyJournalOperation } from '../journal-operations.mjs'
import { journalValidators } from '../journal-records.mjs'
import { cornerProperties, validValue } from '../journal-values.mjs'
import { buildSourceHandoff } from '../source-handoff.mjs'
import { createSourceApplyManager } from '../source-apply-worker.mjs'

const change = (id, before, requested, target) => ({
  id, route: '/orders', property: 'gap', before, requested, observed: requested, target, restore: 'unique',
})

test('Grid track records keep their sizing primitive and reject unbounded or unproven templates', async () => {
  const route = value => value
  const journal = { revision: 0, edits: [] }
  const context = { validators: journalValidators(route), journalRoute: route }
  const target = { tag: 'div', key: 'product-grid', id: null, slot: null }
  const make = (property, before, requested, observed = requested) => ({
    ...change(randomUUID(), before, requested, target), property, observed, gridLayout: true,
  })
  const save = record => applyJournalOperation({ type: 'save', record }, journal, context)
  const columns = 'grid-template-columns'
  const rows = 'grid-template-rows'
  for (const next of ['repeat(0, 1fr)', 'repeat(25, 1fr)', 'repeat(auto-fit, 1fr)', 'repeat(3, 0fr)',
    'repeat(3, -1fr)', 'repeat(3, var(--track))', 'repeat(3, minmax(var(--minimum), 1fr))',
    'repeat(3, 1fr 1fr)', 'repeat(3, 2fr)', 'repeat(3,1fr)']) {
    await assert.rejects(save(make(columns, 'repeat(2, 1fr)', next)), /Invalid edit record/)
  }
  await assert.rejects(save(make(columns, '100px 100px', 'repeat(3, 1fr)')), /Invalid edit record/)
  await assert.rejects(save(make(columns, 'repeat(2, 1fr)', 'repeat(3, 1fr)', '100px 100px 100px')), /Invalid edit record/)
  assert.deepEqual(journal, { revision: 0, edits: [] })

  const first = make(columns, 'repeat(2, 1fr)', 'repeat(3, 1fr)')
  const second = make(columns, 'repeat(3, 1fr)', 'repeat(24, 1fr)')
  await save(first)
  await save(make(rows, 'repeat(1, minmax(0px, 2fr))', 'repeat(8, minmax(0px, 2fr))'))
  await save(second)
  assert.deepEqual(pendingEdits(journal.edits).map(edit => edit.property), [columns, rows, columns])
  assert.ok(journal.edits.every(edit => edit.gridLayout && !edit.group))
  const removal = removePendingEdit(journal.edits, first.id)
  assert.deepEqual(removal.rebased, [{ id: second.id, before: first.before }])
  assert.equal(validValue(columns, 'repeat(6, minmax(calc(2% + 1rem), 2fr))'), true)
  assert.equal(validValue(columns, 'repeat(6, minmax(calc(2% + ), 2fr))'), false)
  for (const minimum of ['calc(1px + 1)', 'calc(1px * 1px)', '1e999px', 'min(1em, 1e999%)']) {
    const before = `repeat(2, minmax(${minimum}, 1fr))`
    const requested = `repeat(3, minmax(${minimum}, 1fr))`
    await assert.rejects(save(make(columns, before, requested)), /Invalid edit record/)
  }
  assert.equal(validValue(columns, 'repeat(6, minmax(clamp(1px, calc(2% - 1px), 2rem), 2fr))'), true)
})

test('Grid gap records support axis tokens and a detached two-value shorthand', async () => {
  const route = value => value
  const catalog = { source: 'src/spacing.css', names: ['--space-4'] }
  const context = { validators: journalValidators(route), journalRoute: route, readCatalog: async () => catalog }
  const journal = { revision: 0, edits: [] }
  const target = { tag: 'div', key: 'product-grid', id: null, slot: null }
  const axis = { ...change(randomUUID(), 'normal', 'var(--space-4)', target), property: 'column-gap',
    observed: '16px', spacingToken: { source: catalog.source, name: '--space-4' }, gridLayout: true }
  const shorthand = { ...change(randomUUID(), '12px 16px', '12px 16px', target), gridLayout: true }
  const save = record => applyJournalOperation({ type: 'save', record }, journal, context)
  await assert.rejects(save({ ...axis, gridLayout: undefined }), /Invalid edit record/)
  await assert.rejects(save({ ...shorthand, requested: '12px 2001px' }), /Invalid edit record/)
  await save(axis)
  await save(shorthand)
  assert.deepEqual(pendingEdits(journal.edits).map(edit => [edit.property, edit.requested]),
    [['column-gap', '--space-4'], ['gap', '12px 16px']])
})

test('the journal accepts exactly four matching physical corners as one operation', async () => {
  const journal = { edits: [], revision: 0 }
  const route = value => value
  const context = { validators: journalValidators(route), journalRoute: route }
  const target = { tag: 'div', key: 'card', id: null, slot: null }
  const records = cornerProperties.map((property, index) => ({
    ...change(randomUUID(), index + 'px', '10px', target), property, intent: 'selected occurrence only',
  }))
  const save = records => applyJournalOperation({ type: 'saveCornerRadii', records }, journal, context)
  for (const changed of [
    records.slice(1),
    [...records.slice(0, 3), { ...records[3], property: records[0].property }],
    [...records.slice(0, 3), { ...records[3], route: '/another' }],
    [...records.slice(0, 3), { ...records[3], target: { ...target, key: 'other' } }],
    [...records.slice(0, 3), { ...records[3], frameState: 'a'.repeat(64) }],
    [...records.slice(0, 3), { ...records[3], observed: '9px' }],
    records.map(record => ({ ...record, requested: '-1px', observed: '-1px' })),
  ]) {
    await assert.rejects(save(changed), /Invalid (?:edit record|corner radius operation)/)
    assert.deepEqual(journal, { edits: [], revision: 0 })
  }
  assert.equal(pendingEdits([records[0]])[0].observed, records[0].observed)
  const { value } = await save(records)
  assert.equal(value.revision, 1)
  assert.equal(value.pending.length, 1)
  assert.deepEqual([value.pending[0].property, value.pending[0].before, value.pending[0].requested], ['border-radius', 'Mixed', '10px'])
  assert.ok(journal.edits.every(edit => edit.group === records[0].id))
  await applyJournalOperation({ type: 'undo', id: records[0].id }, journal, context)
  assert.deepEqual(journal, { edits: [], revision: 2 })
})

test('identical values on separately identified elements do not form a removal chain', () => {
  const first = change('first', '8px', '12px', { tag: 'div', key: 'delivery-row' })
  const other = change('other', '12px', '16px', { tag: 'div', key: 'billing-row' })
  assert.deepEqual(removePendingEdit([first, other], 'first'), { edits: [other], removed: [first], rebased: [] })
})

test('removing an edit preserves the baseline of a lookalike in another app state', () => {
  const target = { tag: 'button', id: 'action', regionFingerprint: 'region', classFingerprint: 'class' }
  const first = { ...change('first', '20px', '30px', target), frameState: 'a'.repeat(64) }
  const other = { ...change('other', '30px', '40px', target), frameState: 'b'.repeat(64) }
  assert.deepEqual(removePendingEdit([first, other], 'first'), { edits: [other], removed: [first], rebased: [] })
})

test('removing a template edit rebases the same template across routes and preserves neighboring templates', () => {
  const first = { ...change('first', '8px', '12px', { tag: 'span', key: 'open/1' }), template: 'orders/status' }
  const other = { ...change('other', '12px', '18px', { tag: 'span', key: 'paid/2' }), template: 'orders/priority' }
  const later = { ...change('later', '12px', '16px', { tag: 'span', key: 'paid/1' }), template: first.template, route: '/paid' }
  assert.deepEqual(removePendingEdit([first, other, later], 'first'), {
    removed: [first], rebased: [{ id: 'later', before: '8px' }], edits: [other, { ...later, before: '8px' }],
  })
})

test('ambiguous or nonliteral scope preserves the journal instead of rebasing a possible dependency', () => {
  const unknown = { tag: 'div', id: null, slot: 'row' }
  const first = change('first', '8px', '12px', unknown)
  const later = change('later', '12px', '16px', unknown)
  const edits = [first, later]
  assert.throws(() => removePendingEdit(edits, 'first'), /can’t tell whether a newer edit uses this value/)
  assert.deepEqual(edits.map(edit => edit.before), ['8px', '12px'])

  const known = { tag: 'div', key: 'delivery-row' }
  const literal = change('literal', '8px', '12px', known)
  const named = { ...change('named', '12px', '16px', known), spacingToken: { name: '--gap' } }
  assert.throws(() => removePendingEdit([literal, named], 'literal'), /A newer edit on this element may use this value/)
})

test('an equal-value edit on an unidentified target can be removed from the saved list', () => {
  const target = { tag: 'span', id: null, slot: null }
  const first = { ...change('token', '8px', '8px', target), restore: 'ambiguous', spacingToken: { name: '--space-2' } }
  const later = { ...change('later', '8px', '12px', target), restore: 'ambiguous' }
  assert.deepEqual(removePendingEdit([first, later], 'token'),
    { edits: [later], removed: [first], rebased: [] })
})

test('an unrelated baseline on a lookalike does not block removal', () => {
  const target = { tag: 'span', id: null, slot: null }
  const first = change('first', '8px', '12px', target)
  const later = change('later', '4px', '16px', target)
  assert.deepEqual(removePendingEdit([first, later], 'first'),
    { edits: [later], removed: [first], rebased: [] })
})

test('removing a template edit only rebases later edits to the same CSS declaration', () => {
  const target = { tag: 'span', slot: 'status' }
  const normal = { ...change('normal', '8px', '12px', target), template: 'status', templateSourceFingerprint: 'a'.repeat(64) }
  const special = { ...normal, ...change('special', '12px', '16px', target), templateSourceFingerprint: 'b'.repeat(64) }
  const later = { ...normal, ...change('later', '12px', '20px', target) }
  assert.deepEqual(removePendingEdit([normal, special, later], normal.id), {
    removed: [normal], rebased: [{ id: later.id, before: '8px' }], edits: [special, { ...later, before: '8px' }],
  })
  const newerFormat = { ...special, templateSourceFingerprint: 'v2:' + 'b'.repeat(64) }
  assert.throws(() => removePendingEdit([normal, newerFormat], normal.id), /can’t tell whether a newer edit/)
  const legacy = { ...special, templateSourceFingerprint: undefined }
  assert.throws(() => removePendingEdit([normal, legacy], normal.id), /can’t tell whether a newer edit/)
})

test('hiding a grouped operation keeps both sides saved for handoff and leaves other previews visible', () => {
  const target = { tag: 'td', key: 'price' }
  const edits = ['padding-left', 'padding-right', 'gap'].map((property, i) => ({
    ...change(String(i), '4px', '12px', target), property, intent: 'feature-template', ...(i < 2 ? { group: '0' } : {}),
  }))
  const hidden = setPreviewVisibility(edits, '0', true)
  assert.deepEqual(hidden.map(edit => edit.previewHidden), [true, true, undefined])
  assert.deepEqual(pendingEdits(hidden).map(edit => edit.previewHidden), [true, undefined])
  assert.deepEqual(buildSourceHandoff({}, { edits: hidden }).operations, buildSourceHandoff({}, { edits }).operations)
  assert.equal(setPreviewVisibility(hidden, '0', true), hidden)
  assert.deepEqual(setPreviewVisibility(hidden, '0', false), edits)
  assert.throws(() => setPreviewVisibility(hidden, 'missing', false), /not found/)
  assert.throws(() => setPreviewVisibility(hidden, '0', 'false'), /visibility/)
})

test('removing a baseline shared by two branches cannot strand a later preview', () => {
  const target = { tag: 'div', key: 'item' }
  const first = change('first', '0px', '8px', target)
  const middle = change('middle', '8px', '16px', target)
  const later = change('later', '8px', '24px', target)
  for (const previewHidden of [true, false]) {
    assert.throws(() => removePendingEdit([first, { ...middle, previewHidden }, later], first.id), /Multiple newer edits/)
  }
  const returned = change('returned', '16px', '8px', target)
  assert.deepEqual(removePendingEdit([first, middle, returned, later], first.id).rebased, [{ id: 'middle', before: '0px' }])
})

test('removing a border shorthand cannot strand grouped Stroke longhands on the same target', () => {
  const target = { tag: 'div', key: 'item' }
  const shorthand = { ...change('legacy', '1px', '2px', target), property: 'border-width' }
  const preset = { ...change('top', '2px', '0px', target), property: 'border-top-width', stroke: true, group: 'top' }
  assert.throws(() => removePendingEdit([shorthand, preset], shorthand.id), /Remove the newer edit first/)
  const other = { ...preset, target: { ...target, key: 'other' } }
  assert.deepEqual(removePendingEdit([shorthand, other], shorthand.id).edits, [other])
})

test('removing a shared template gap rejects cross-route dependent axis edits and single pixel bounds match grouped limits', () => {
  const target = { tag: 'div', id: null, slot: 'card', key: null }
  const shared = { ...change('shared-gap', '8px', '12px', target), route: '/a', template: 'card-template' }
  const child = { ...change('axis-gap', '12px', '16px', target), route: '/b', property: 'row-gap' }
  assert.throws(() => removePendingEdit([shared, child], shared.id), /Remove the newer edit first/)
  assert.equal(validValue('row-gap', '-4px'), false)
  assert.equal(validValue('border-top-left-radius', '2001px'), false)
  assert.equal(validValue('letter-spacing', '-20px'), true)
  assert.equal(validValue('letter-spacing', '-21px'), false)
})

test('Effects accepts bounded literal shadows and single blurs only', () => {
  const shadow = '-200px 200px 0px -200px rgba(12, 0, 255, 0.25)'
  const inset = 'inset 1.5px 0px 200px 200px #abcdef80'
  for (const value of ['none', shadow, `${inset}, ${shadow}`, Array(8).fill(shadow).join(', ')]) {
    assert.equal(validValue('box-shadow', value), true, value)
  }
  for (const value of [Array(9).fill(shadow).join(', '), '0px 4px 4px 0px #1234567',
    shadow.replace('-200px', '-201px'), shadow.replace('200px', '201px'), shadow.replace('0px', '-1px'),
    shadow.replace('0px', '201px'), shadow.replace('0px -200px', '0px 201px'),
    shadow.replace('255', '256'), shadow.replace('0.25', '1.1'), shadow.replace('12', '1e999'),
    'var(--tw-shadow)', '0px 4px 4px 0px currentColor', `${shadow}; color: red`, `${shadow}, url(evil)`]) {
    assert.equal(validValue('box-shadow', value), false, value)
  }
  for (const property of ['filter', 'backdrop-filter']) {
    for (const value of ['none', 'blur(0px)', 'blur(5.125px)', 'blur(200px)']) assert.ok(validValue(property, value), value)
    for (const value of ['blur(-1px)', 'blur(201px)', 'blur(NaNpx)', 'blur(1e999px)', 'blur(4rem)', 'blur(var(--blur))',
      'brightness(1.1) blur(4px)', 'blur(4px) blur(1px)', 'blur(4px); color: red', 'url(evil)']) {
      assert.equal(validValue(property, value), false, value)
    }
  }
})

test('moving an effect validates both records before saving and undoes them together', async () => {
  const journal = { edits: [], revision: 0 }
  const journalRoute = value => value
  const context = { validators: journalValidators(journalRoute), journalRoute }
  const target = { tag: 'div', key: 'card', id: null, slot: null }
  const record = (property, before, requested) => ({ ...change(randomUUID(), before, requested, target),
    property, intent: 'feature-template', effectsSource: 'v2:' + 'a'.repeat(64) })
  const records = [record('box-shadow', '0px 4px 4px 0px #0004', 'none'), record('filter', 'none', 'blur(4px)')]
  const save = records => applyJournalOperation({ type: 'saveEffects', records }, journal, context)
  for (const patch of [{ effectsSource: undefined }, { observed: 'blur(0.5px) brightness(0.5)' }, { before: 'url(test)' },
    { target: { ...target, key: 'other' } }, { route: '/other' }, { frameState: 'b'.repeat(64) },
    { property: 'box-shadow', requested: 'none', observed: 'none' }]) {
    await assert.rejects(save([records[0], { ...records[1], ...patch }]), /Invalid (?:edit record|Effects operation)/)
    assert.deepEqual(journal, { edits: [], revision: 0 })
  }
  await save(records)
  assert.equal(journal.revision, 1)
  assert.ok(journal.edits.every(edit => edit.group === records[0].id && edit.effectsSource))
  const [operation] = buildSourceHandoff({}, journal).operations
  assert.equal(operation.status, 'pending')
  assert.deepEqual(operation.changes.map(edit => edit.property), ['box-shadow', 'filter'])
  const unverified = [journal.edits[0], { ...journal.edits[1], requested: 'brightness(0)' }]
  assert.equal(buildSourceHandoff({}, { ...journal, edits: unverified }).operations[0].status, 'blocked')
  await assert.rejects(createSourceApplyManager().startApply({}, unverified), /unsupported declaration/)
  await applyJournalOperation({ type: 'undo', id: records[1].id }, journal, context)
  assert.deepEqual(journal, { edits: [], revision: 2 })
})

test('Effect saves and source handoff reject contradictory styles but accept browser rounding', async () => {
  const journal = { edits: [], revision: 0 }
  const route = value => value
  const context = { validators: journalValidators(route), journalRoute: route }
  const target = { tag: 'div', key: 'card', id: null, slot: null }
  const record = (property, requested, observed) => ({ ...change(randomUUID(), 'none', requested, target),
    observed, property, intent: 'feature-template', effectsSource: 'v2:' + 'a'.repeat(64) })
  const save = record => applyJournalOperation({ type: 'saveEffects', records: [record] }, journal, context)
  const shadow = '0px 4px 4px 0px rgba(255, 0, 0, 0.1234)'
  for (const invalid of [
    record('filter', 'blur(4px)', 'blur(125px)'),
    { ...record('filter', 'blur(4px)', 'blur(4px)'), effectSourceValue: 'blur(125px)' },
    { ...record('box-shadow', 'none', 'none'), effectSourceValue: 'url(test)' },
    record('backdrop-filter', 'blur(4px)', 'none'),
    record('box-shadow', shadow, 'inset ' + shadow),
    record('box-shadow', shadow, shadow + ', ' + shadow),
    record('box-shadow', shadow, shadow.replace('4px', '5px')),
    record('box-shadow', shadow, shadow.replace('255', '254')),
    record('box-shadow', shadow, shadow.replace('0.1234', '0.3')),
  ]) {
    await assert.rejects(save(invalid), /Invalid edit record/)
    assert.equal(buildSourceHandoff({}, { ...journal, edits: [invalid] }).operations[0].status, 'blocked')
    await assert.rejects(createSourceApplyManager().startApply({}, [invalid]), /unsupported declaration/)
  }
  assert.deepEqual(journal, { edits: [], revision: 0 })
  await save(record('box-shadow', shadow, shadow.replace('0.1234', '0.12')))
  await save(record('box-shadow', '0px 4px 4px 0px #f008', '0px 4px 4px 0px rgba(255, 0, 0, 0.533)'))
  assert.equal(journal.revision, 2)
  assert.ok(buildSourceHandoff({}, journal).operations.every(operation => operation.status === 'pending'))
})

test('the Effects grammar accepts CSS whitespace and rejects non-CSS spaces everywhere', () => {
  const shadow = '0px 4px 4px 0px rgba(0, 0, 0, 0.25)'
  assert.equal(validValue('box-shadow', '\f inset 0px\t4px\n4px 0px rgba(0,\r0,\f0,\t0.25),\n' + shadow), true)
  for (const whitespace of ['\u00a0', '\u2003', '\u2028', '\v']) {
    assert.equal(validValue('filter', 'blur(' + whitespace + '4px)'), false)
    assert.equal(validValue('backdrop-filter', 'blur(4px)' + whitespace), false)
    assert.equal(validValue('box-shadow', shadow.replace('0px ', '0px' + whitespace)), false)
    assert.equal(validValue('box-shadow', shadow.replace('0, ', '0,' + whitespace)), false)
    assert.equal(validValue('box-shadow', shadow + ',' + whitespace + shadow), false)
  }
  assert.equal(validValue('filter', '\r blur(\t4px\n)\f'), true)
})

test('the journal saves one Typography value on several text layers as one undoable operation', async () => {
  const journal = { edits: [], revision: 0 }
  const route = value => value
  const context = { validators: journalValidators(route), journalRoute: route }
  const records = ['headline', 'description'].map((key, index) => ({
    ...change(randomUUID(), index ? '16px' : '24px', '20px', { tag: 'p', key, id: null, slot: null }), property: 'font-size',
  }))
  const save = records => applyJournalOperation({ type: 'saveTypography', records }, journal, context)
  for (const changed of [
    records.slice(1),
    [records[0], { ...records[1], requested: '21px', observed: '21px' }],
    [records[0], { ...records[1], property: 'line-height' }],
    [records[0], { ...records[1], route: '/another' }],
    records.map(record => ({ ...record, property: 'width' })),
    [records[0], { ...records[1], id: records[0].id }],
  ]) {
    await assert.rejects(save(changed), /Invalid (?:edit record|grouped Typography operation)/)
    assert.deepEqual(journal, { edits: [], revision: 0 })
  }
  await save(records)
  assert.ok(journal.edits.length === 2 && journal.edits.every(edit => edit.group === records[0].id))
  await applyJournalOperation({ type: 'undo', id: records[1].id }, journal, context)
  assert.deepEqual(journal, { edits: [], revision: 2 })
})

test('the journal saves both Grid quick-pick axes as one undoable operation', async () => {
  const journal = { edits: [], revision: 0 }
  const route = value => value
  const context = { validators: journalValidators(route), journalRoute: route }
  const target = { tag: 'div', key: 'product-grid', id: null, slot: null }
  const records = [['grid-template-columns', 'repeat(3, 1fr)', 'repeat(4, 1fr)'], ['grid-template-rows', 'repeat(2, 1fr)', 'repeat(3, 1fr)']]
    .map(([property, before, requested]) => ({ ...change(randomUUID(), before, requested, target), property,
      gridLayout: true, intent: 'selected occurrence only' }))
  const save = records => applyJournalOperation({ type: 'saveGridTracks', records }, journal, context)
  for (const changed of [
    records.slice(1),
    records.toReversed(),
    [records[0], { ...records[1], target: { ...target, key: 'other' } }],
    [records[0], { ...records[1], gridLayout: undefined }],
    [records[0], { ...records[1], requested: 'repeat(3, minmax(0, 1fr))', observed: 'repeat(3, minmax(0, 1fr))' }],
  ]) {
    await assert.rejects(save(changed), /Invalid (?:edit record|grouped Grid tracks operation)/)
    assert.deepEqual(journal, { edits: [], revision: 0 })
  }
  await save(records)
  assert.ok(journal.edits.length === 2 && journal.edits.every(edit => edit.group === records[0].id))
  await applyJournalOperation({ type: 'undo', id: records[0].id }, journal, context)
  assert.deepEqual(journal, { edits: [], revision: 2 })
})
