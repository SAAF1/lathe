import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

const columns = 'grid-template-columns'
const rows = 'grid-template-rows'
const grid = '#target { display: grid; grid-template-columns: repeat(2, 1fr); grid-template-rows: repeat(2, 1fr); gap: 12px 16px; align-content: start; }'
const breakpoint = '@media (max-width: 800px) { #target { grid-template-columns: repeat(3, 1fr); } }'
const button = (h, name) => h.host.getByRole('button', { name, exact: true })
const tile = (h, counts) => button(h, 'Grid tracks: ' + counts)
const selected = h => h.app.locator('body > #target')
const setup = async h => { await h.open(); await h.select() }
const status = h => h.host.locator('#status')
const undo = async h => { await h.previewAction('Undo last preview'); await h.settled() }
const typed = (h, key) => selected(h).evaluate((node, property) => node.computedStyleMap().get(property).toString(), key)
const writeInline = (h, key, value, priority = '') => selected(h).evaluate((node, args) => node.style.setProperty(...args), [key, value, priority])

test('a delayed Grid save leaves an app-authored return to the original count intact and undoable', async () => {
  const h = await createHarness({ appStyles: grid, holdSave: 1 })
  try {
    await setup(h)
    await tile(h, '2 × 2').click()
    await h.enter('Columns', 3)
    await h.app.waitForFunction(() => typeof window.__releaseSave === 'function')
    assert.equal(await typed(h, columns), 'repeat(3, 1fr)')
    await writeInline(h, columns, 'repeat(2, 1fr)')
    await h.app.evaluate(() => window.__releaseSave())
    await h.settled()
    await tile(h, '2 × 2').waitFor()
    assert.match(await status(h).innerText(), /app changed a previewed style/)
    assert.equal((await h.journal()).length, 1)

    await h.app.evaluate(() => {
      window.__journal.push({ ...window.__journal[0], id: crypto.randomUUID(), property: 'width',
        before: '240px', requested: '250px', observed: '250px', gridLayout: undefined })
      window.__revision++
      window.dispatchEvent(new Event('focus'))
    })
    await h.app.waitForFunction(() => getComputedStyle(document.querySelector('#target')).width === '250px')
    assert.equal(await typed(h, columns), 'repeat(2, 1fr)')
    await h.page.setViewportSize({ width: 900, height: 1000 })
    await undo(h)
    await undo(h)
    assert.deepEqual(await h.journal(), [])
    assert.equal(await selected(h).evaluate(node => node.style.gridTemplateColumns), 'repeat(2, 1fr)')
  } finally { await h.close() }
})

test('Undo after a partial Grid gap takeover restores the untouched variable and its priority', async () => {
  const h = await createHarness({ appStyles: grid + ':root { --r: 12px; --c: 16px }' })
  try {
    await writeInline(h, 'gap', 'var(--r) var(--c)', 'important')
    await setup(h)
    await button(h, 'Horizontal gap options').press('Enter')
    await h.host.getByRole('menuitem', { name: 'Detach both gaps', exact: true }).click()
    await h.settled()
    assert.equal((await h.journal()).length, 1)
    await writeInline(h, 'column-gap', '30px')
    await undo(h)
    await h.app.evaluate(() => document.documentElement.style.setProperty('--r', '24px'))
    assert.equal(await h.css('row-gap'), '24px')
    assert.equal(await h.css('column-gap'), '30px')
    assert.deepEqual(await selected(h).evaluate(node => ['row-gap', 'column-gap'].map(property => node.style.getPropertyPriority(property))), ['important', ''])
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})

test('a stale quick pick checks the axis it would leave unchanged before starting either write', async () => {
  const h = await createHarness({ appStyles: grid })
  try {
    await setup(h)
    await tile(h, '2 × 2').click()
    await writeInline(h, rows, 'repeat(4, 1fr)')
    await button(h, '5 columns × 2 rows').click()
    await h.settled()
    assert.match(await status(h).innerText(), /grid template changed/)
    assert.equal(await h.field('Rows').inputValue(), '4')
    assert.equal(await typed(h, columns), 'repeat(2, 1fr)')
    assert.deepEqual(await h.journal(), [])
    await button(h, '5 columns × 2 rows').click()
    await h.settled()
    await tile(h, '5 × 2').waitFor()
    assert.deepEqual((await h.journal()).map(edit => edit.property), [columns, rows])
  } finally { await h.close() }
})

test('Grid does not journal a relative minimum overridden by an animation', async () => {
  const appStyles = grid + `#target { grid-template-columns: repeat(2, minmax(1rem, 1fr)); }
    @keyframes changed-minimum { from, to { grid-template-columns: repeat(3, minmax(100px, 1fr)); } }
    #target[style*="repeat(3,"] { animation: changed-minimum 1s linear infinite; }`
  const h = await createHarness({ appStyles })
  try {
    await setup(h)
    await tile(h, '2 × 2').click()
    await h.enter('Columns', 3)
    await h.settled()
    assert.match(await status(h).innerText(), /browser kept a different value|selection changed/i)
    assert.equal(await typed(h, columns), 'repeat(2, minmax(16px, 1fr))')
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})

test('a losing stylesheet rule can change across a breakpoint while an inline Grid preview stays active', async () => {
  const h = await createHarness({ appStyles: grid + breakpoint })
  try {
    await writeInline(h, columns, 'repeat(4, 1fr)')
    await setup(h)
    await tile(h, '4 × 2').click()
    await h.enter('Columns', 5)
    await h.settled()
    await tile(h, '5 × 2').waitFor()
    await h.page.setViewportSize({ width: 740, height: 1000 })
    await h.app.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await h.settled()
    assert.equal(await typed(h, columns), 'repeat(5, 1fr)')
    await undo(h)
    assert.equal(await typed(h, columns), 'repeat(4, 1fr)')
  } finally { await h.close() }
})

test('Grid suspends a stack of count previews at a different breakpoint and restores the stack on return', async () => {
  const h = await createHarness({ appStyles: grid + breakpoint })
  try {
    await setup(h)
    await tile(h, '2 × 2').click()
    await h.enter('Columns', 4)
    await h.settled()
    await h.enter('Columns', 5)
    await h.settled()
    await tile(h, '5 × 2').waitFor()
    await h.page.setViewportSize({ width: 740, height: 1000 })
    await tile(h, '3 × 2').waitFor()
    assert.equal((await h.journal()).length, 2)
    await h.page.setViewportSize({ width: 1100, height: 1400 })
    await tile(h, '5 × 2').waitFor()
    await undo(h)
    assert.equal(await typed(h, columns), 'repeat(4, 1fr)')
    await undo(h)
    assert.equal(await typed(h, columns), 'repeat(2, 1fr)')
  } finally { await h.close() }
})

test('Grid gaps with ambiguous or relative CSS remain read-only and a pixel collision cannot reactivate a saved edit', async () => {
  const h = await createHarness({ appStyles: grid + 'body #target { row-gap: 2rem; }' })
  let journal
  try {
    await setup(h)
    assert.equal(await h.css('row-gap'), '32px')
    assert.equal(await h.field('Vertical gap').getAttribute('readonly'), '')
    await h.enter('Horizontal gap', 24)
    await h.settled()
    journal = await h.journal()
    assert.deepEqual(journal.map(edit => [edit.before, edit.requested]), [['16px', '24px']])
  } finally { await h.close() }
  const reopened = await createHarness({ appStyles: grid + '#target { column-gap: 1rem; }', journal })
  try {
    await setup(reopened)
    assert.equal(await reopened.css('column-gap'), '16px')
    assert.equal(await reopened.field('Horizontal gap').getAttribute('readonly'), '')
    assert.equal(await reopened.field('Horizontal gap').getAttribute('placeholder'), '1rem')
    assert.equal((await reopened.journal()).length, 1)
  } finally { await reopened.close() }
})

test('legacy Flex axis and alignment records cannot replay onto a Grid with identical baselines', async () => {
  const h = await createHarness({ appStyles: '#target { flex-wrap: wrap; gap: 12px 16px; align-content: start; }' })
  let journal
  try {
    await setup(h)
    await h.enter('Horizontal gap', 28)
    await h.settled()
    await h.enter('Vertical gap', 29)
    await h.settled()
    await button(h, 'Vertical gap options').press('ArrowDown')
    await h.host.getByRole('menuitemradio', { name: 'Auto', exact: true }).click()
    await h.settled()
    journal = await h.journal()
    assert.deepEqual(journal.map(edit => edit.property), ['column-gap', 'row-gap', 'align-content'])
    assert.ok(journal.every(edit => edit.gridLayout === undefined))
  } finally { await h.close() }
  const reopened = await createHarness({ appStyles: grid, journal })
  try {
    await setup(reopened)
    assert.equal(await reopened.css('column-gap'), '16px')
    assert.equal(await reopened.css('row-gap'), '12px')
    assert.equal(await reopened.css('align-content'), 'start')
    assert.equal((await reopened.journal()).length, 3)
  } finally { await reopened.close() }
})
