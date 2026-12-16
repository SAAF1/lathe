import assert from 'node:assert/strict'
import test from 'node:test'
import { join } from 'node:path'
import { createHarness } from './harness.mjs'

const columns = 'grid-template-columns'
const rows = 'grid-template-rows'
const uniform = `#target { display: grid; width: 624px; height: 320px; padding: 16px 24px;
  grid-template-columns: repeat(3, minmax(0, 2fr)); grid-template-rows: 1fr 1fr;
  gap: 12px 16px; justify-items: stretch; align-items: start; justify-content: normal; }`
const target = h => h.app.locator('body > #target')
const button = (h, name) => h.host.getByRole('button', { name, exact: true })
const tile = h => h.host.getByRole('button', { name: /^Grid tracks:/ })
const picker = h => h.host.getByRole('dialog', { name: 'Grid tracks', exact: true })
const setup = async h => { await h.open(); await h.select() }
const undo = async h => { await h.previewAction('Undo last preview'); await h.settled() }
const inline = (h, property) => target(h).evaluate((node, name) => [node.style.getPropertyValue(name), node.style.getPropertyPriority(name)], property)
const typed = (h, property) => target(h).evaluate((node, name) => node.computedStyleMap().get(name).toString(), property)

async function drag(h, name, delta, cancel = false) {
  const box = await h.field(name).locator('xpath=..').locator('[data-scrub-handle]').boundingBox()
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  await h.page.mouse.move(x, y)
  await h.page.mouse.down()
  await h.page.mouse.move(x + delta, y, { steps: 4 })
  if (cancel) await h.page.keyboard.press('Escape')
  await h.page.mouse.up()
  await h.settled()
}

async function capture(h, name, popup) {
  const directory = process.env.INSPECTOR_GRID_SCREENSHOTS
  if (!directory) return
  const [panel, layout, overlay] = await Promise.all([h.host.locator('#inspector-panel').boundingBox(),
    h.host.locator('.li-grid-layout').boundingBox(), popup?.boundingBox()])
  const bottom = Math.max(layout.y + layout.height, overlay ? overlay.y + overlay.height : 0)
  await h.page.screenshot({ path: join(directory, name + '.png'),
    clip: { x: panel.x, y: panel.y, width: panel.width, height: Math.ceil(bottom - panel.y + (overlay ? 10 : 0)) }, scale: 'css' })
}

test('uniform Grid counts support typing, integer scrubbing, quick pick, Original, Undo, and replay', async () => {
  const h = await createHarness({ appStyles: uniform })
  let journal
  try {
    await target(h).evaluate(node => { node.ariaLabel = 'Product grid' })
    await setup(h)
    const flow = h.host.getByRole('group', { name: 'Flow', exact: true })
    assert.deepEqual(await flow.getByRole('button').evaluateAll(items => items.map(item =>
      [item.getAttribute('aria-label'), item.disabled, item.getAttribute('aria-pressed')])), [
      ['Freeform', true, 'false'], ['Vertical', true, 'false'], ['Horizontal', true, 'false'], ['Grid', false, 'true'],
    ])
    assert.equal(await button(h, 'Wrap').count(), 0)
    assert.equal(await button(h, 'Reverse flow').count(), 0)
    assert.equal(await tile(h).innerText(), '3 × 2')
    await capture(h, 'uniform')
    await target(h).locator('span').first().evaluate(node => { node.style.gridColumn = '5' })
    assert.equal((await h.css(columns)).split(' ').length, 5)
    assert.equal(await tile(h).innerText(), '3 × 2')
    await tile(h).click()
    assert.equal(await picker(h).getByRole('group', { name: 'Quick pick grid size' }).getByRole('button').count(), 96)
    assert.equal(await h.field('Columns').evaluate(input => input.getRootNode().activeElement === input), true)
    await capture(h, 'count-picker', picker(h))
    await h.enter('Columns', 25)
    assert.equal(await h.field('Columns').getAttribute('aria-invalid'), 'true')
    await h.field('Columns').press('Escape')
    assert.equal(await h.field('Columns').inputValue(), '3')
    await h.enter('Columns', 4)
    await h.settled()
    assert.deepEqual(await inline(h, columns), ['repeat(4, minmax(0px, 2fr))', ''])
    await h.field('Rows').fill('3')
    await h.field('Columns').focus()
    await h.settled()
    assert.equal(await typed(h, rows), 'repeat(3, 1fr)')
    await drag(h, 'Rows', 8, true)
    assert.equal(await typed(h, rows), 'repeat(3, 1fr)')
    await drag(h, 'Rows', 5)
    assert.equal(await typed(h, rows), 'repeat(6, 1fr)')
    await picker(h).getByRole('button', { name: '12 columns × 8 rows', exact: true }).click()
    await h.settled()
    assert.equal(await tile(h).innerText(), '12 × 8')
    const picked = (await h.journal()).slice(-2)
    assert.deepEqual(picked.map(edit => [edit.property, edit.group]), [[columns, picked[0].id], [rows, picked[0].id]])
    await h.previewAction('Show original')
    assert.equal(await picker(h).count(), 0)
    assert.equal(await tile(h).innerText(), '3 × 2')
    assert.equal(await tile(h).isDisabled(), true)
    assert.equal(await button(h, 'Grid alignment').isDisabled(), true)
    assert.equal(await h.field('Horizontal gap').isDisabled(), true)
    assert.equal(await h.field('Width').isDisabled(), true)
    assert.equal(await h.field('Horizontal padding').isDisabled(), true)
    await h.previewAction('Show previews')
    assert.equal(await tile(h).innerText(), '12 × 8')
    await undo(h)
    assert.equal(await tile(h).innerText(), '4 × 6', 'One Undo restores both quick-pick axes')
    assert.equal(await h.css('display'), 'grid')
    assert.equal(await h.css('grid-auto-flow'), 'row')
    journal = await h.journal()
  } finally { await h.close() }
  const reopened = await createHarness({ appStyles: uniform, journal })
  try {
    await setup(reopened)
    assert.equal(await tile(reopened).innerText(), '4 × 6')
    await undo(reopened)
    assert.equal(await tile(reopened).innerText(), '4 × 3')
    await reopened.enter('Width', 600); await reopened.settled()
    await reopened.enter('Horizontal padding', 20); await reopened.settled()
    assert.equal(await reopened.css('width'), '600px')
    assert.equal(await reopened.css('padding-left'), '20px')
  } finally { await reopened.close() }
})

test('custom columns show the authored hint and leave uniform rows editable', async () => {
  const h = await createHarness({ appStyles: uniform + '#target { display: inline-grid; grid-template-columns: 240px 1fr auto; }' })
  try {
    await target(h).evaluate(node => { node.ariaLabel = 'Product grid' })
    await setup(h)
    assert.equal(await tile(h).innerText(), 'Custom × 2')
    await tile(h).click()
    assert.equal(await h.field('Columns').getAttribute('placeholder'), 'Custom')
    assert.equal(await h.field('Columns').getAttribute('readonly'), '')
    assert.match(await picker(h).innerText(), /240px 1fr auto/)
    assert.equal(await picker(h).getByRole('group', { name: 'Quick pick grid size' }).count(), 0)
    await capture(h, 'custom', picker(h))
    await h.enter('Rows', 6); await h.settled()
    assert.equal(await typed(h, columns), '240px 1fr auto')
    assert.equal(await tile(h).innerText(), 'Custom × 6')
  } finally { await h.close() }
})

test('Grid track classification rejects named, auto, implicit, and variable templates and retains a calculated minimum', async () => {
  const h = await createHarness({ appStyles: uniform + ':root { --minimum: 1rem; --tracks: repeat(3, 1fr); }' })
  try {
    await setup(h)
    for (const template of ['none', '[named] 1fr 1fr', 'repeat(auto-fit, minmax(50px, 1fr))',
      'var(--tracks)', 'repeat(2, minmax(var(--minimum, 1rem), 2fr))']) {
      await target(h).evaluate((node, value) => { node.style.gridTemplateColumns = value }, template)
      await button(h, 'Grid tracks: Custom × 2').waitFor()
      assert.match(await typed(h, columns), /./)
    }
    await target(h).evaluate(node => { node.style.gridTemplateColumns = 'repeat(2, minmax(calc(1rem + 2%), 2fr))' })
    await button(h, 'Grid tracks: 2 × 2').click()
    await h.enter('Columns', 4); await h.settled()
    assert.deepEqual(await inline(h, columns), ['repeat(4, minmax(calc(2% + 1rem), 2fr))', ''])
    assert.equal(await typed(h, columns), 'repeat(4, minmax(calc(2% + 16px), 2fr))')
  } finally { await h.close() }
})

test('Grid gaps show Normal and unsupported units, retain a sibling, and bind and detach an axis token', async () => {
  const spacingCatalog = { source: 'src/spacing.css', names: ['--space-4'] }
  const appStyles = uniform + ':root { --space-4:16px; } #target { gap: normal; }'
  const h = await createHarness({ appStyles, spacingCatalog })
  try {
    await target(h).evaluate(node => { node.ariaLabel = 'Product grid' })
    await target(h).evaluate(node => node.style.setProperty('gap', '8px normal', 'important'))
    await setup(h)
    assert.equal(await h.field('Horizontal gap').getAttribute('placeholder'), 'Normal')
    assert.match(await h.field('Horizontal gap').getAttribute('aria-description'), /0 px/)
    await drag(h, 'Horizontal gap', 20)
    assert.equal(await h.css('column-gap'), '10px')
    assert.deepEqual(await inline(h, 'row-gap'), ['8px', 'important'])
    await h.previewAction('Show original')
    assert.deepEqual(await inline(h, 'gap'), ['8px normal', 'important'])
    await h.previewAction('Show previews')
    await undo(h)
    assert.deepEqual(await inline(h, 'gap'), ['8px normal', 'important'])
    await h.app.evaluate(() => { window.__settings.failSave = window.__saveCount + 1 })
    await h.enter('Vertical gap', 12); await h.settled()
    assert.match(await h.host.locator('#status').innerText(), /Simulated save failure/)
    assert.deepEqual(await inline(h, 'gap'), ['8px normal', 'important'])
    await h.enter('Vertical gap', 12); await h.settled()
    assert.equal(await h.css('column-gap'), 'normal')
    await undo(h)
    assert.deepEqual(await inline(h, 'gap'), ['8px normal', 'important'])

    await target(h).evaluate(node => { node.style.gap = '10% normal' })
    await h.host.getByText('Vertical gap uses a percentage. Edit it in source.', { exact: true }).waitFor()
    assert.equal(await h.field('Vertical gap').getAttribute('placeholder'), '10%')
    assert.equal(await h.field('Vertical gap').getAttribute('readonly'), '')
    await h.enter('Horizontal gap', 2500)
    assert.equal(await h.field('Horizontal gap').getAttribute('aria-invalid'), 'true')
    await capture(h, 'gap-validation')
    await h.field('Horizontal gap').press('Escape')
    await button(h, 'Horizontal gap options').press('Enter')
    await h.host.getByRole('menuitem', { name: 'Apply variable…' }).click()
    await h.host.getByRole('dialog', { name: 'Spacing variables' }).getByRole('option', { name: /space-4/ }).click()
    await h.settled()
    const pill = button(h, '16, Horizontal gap variable space-4')
    await pill.waitFor()
    await button(h, 'Horizontal gap options').click()
    await capture(h, 'gap-token', h.host.getByRole('menu', { name: 'Horizontal gap options' }))
    await h.page.keyboard.press('Escape')
    assert.deepEqual(await inline(h, 'column-gap'), ['var(--space-4)', ''])
    await pill.press('Backspace'); await h.settled()
    assert.deepEqual(await inline(h, 'column-gap'), ['16px', ''])
    assert.equal(await h.css('row-gap'), '10%')
    await undo(h)
    await pill.waitFor()
    await undo(h)
    assert.deepEqual(await inline(h, 'gap'), ['10% normal', ''])
    await target(h).evaluate(node => { node.style.rowGap = '1rem' })
    await h.host.getByText('Vertical gap uses 1rem. Edit it in source.', { exact: true }).waitFor()
    assert.equal(await h.field('Vertical gap').getAttribute('placeholder'), '1rem')
    assert.equal(await h.field('Vertical gap').getAttribute('readonly'), '')
  } finally { await h.close() }
})

test('a shared inline Grid gap token detaches both axes and restores the original shorthand', async () => {
  const h = await createHarness({ appStyles: uniform + ':root { --row:12px; --column:16px; }' })
  try {
    await target(h).evaluate(node => node.style.setProperty('gap', 'var(--row) var(--column)', 'important'))
    await setup(h)
    assert.equal(await h.field('Horizontal gap').getAttribute('readonly'), '')
    assert.equal(await h.field('Vertical gap').getAttribute('readonly'), '')
    await button(h, 'Horizontal gap options').press('Enter')
    await h.host.getByRole('menuitem', { name: 'Detach both gaps', exact: true }).click(); await h.settled()
    assert.deepEqual(await inline(h, 'gap'), ['12px 16px', ''])
    assert.deepEqual((await h.journal()).map(edit => [edit.property, edit.requested]), [['gap', '12px 16px']])
    await h.enter('Horizontal gap', 22); await h.settled()
    assert.equal(await h.css('row-gap'), '12px')
    await undo(h)
    await undo(h)
    assert.deepEqual(await inline(h, 'gap'), ['var(--row) var(--column)', 'important'])
  } finally { await h.close() }
})

test('Grid alignment edits one logical property per menu and preserves the current unsupported keyword', async () => {
  const h = await createHarness({ appStyles: uniform })
  try {
    await target(h).evaluate(node => { node.ariaLabel = 'Product grid' })
    await setup(h)
    await button(h, 'Grid alignment').click()
    const settings = h.host.getByRole('dialog', { name: 'Grid alignment', exact: true })
    await capture(h, 'alignment', settings)
    await settings.press('Escape')
    await target(h).evaluate(node => { node.style.alignContent = 'safe center' })
    await button(h, 'Grid alignment').click()
    assert.equal(await button(h, 'Tracks in container, Block').innerText(), 'safe center')
    const changes = [
      ['Items in cells, Inline', 'Center', 'justify-items', 'center'], ['Items in cells, Block', 'End', 'align-items', 'end'],
      ['Tracks in container, Inline', 'Space around', 'justify-content', 'space-around'],
      ['Tracks in container, Block', 'Space evenly', 'align-content', 'space-evenly'],
    ]
    for (const [label, option, property, value] of changes) {
      await button(h, label).press('ArrowDown')
      await settings.getByRole('menu', { name: label }).getByRole('menuitemradio', { name: option, exact: true }).click()
      await h.settled()
      assert.equal(await h.css(property), value)
    }
    assert.deepEqual((await h.journal()).map(edit => edit.property), changes.map(change => change[2]))
    await undo(h)
    assert.equal(await h.css('align-content'), 'safe center')
  } finally { await h.close() }
})

test('a failed quick-pick save rolls back both axes and a breakpoint invalidates a saved pick replay', async () => {
  const responsive = '#target { grid-template-columns: repeat(3, minmax(0, 3fr)); }'
  const appStyles = uniform + '#target { width: 622px; } @media (max-width: 800px) { ' + responsive + ' }'
  const h = await createHarness({ appStyles, failSave: 1 })
  let journal
  try {
    await target(h).evaluate((node, property) => node.style.setProperty(property, '2fr 2fr', 'important'), rows)
    await setup(h)
    const originalPixels = await h.css(columns)
    await tile(h).click()
    await picker(h).getByRole('button', { name: '5 columns × 4 rows', exact: true }).click(); await h.settled()
    assert.match(await h.host.locator('#status').innerText(), /Simulated save failure/)
    assert.doesNotMatch(await h.host.locator('#status').innerText(), /change saved/)
    assert.deepEqual(await inline(h, rows), ['2fr 2fr', 'important'])
    assert.deepEqual(await inline(h, columns), ['', ''])
    assert.equal(await tile(h).innerText(), '3 × 2')
    assert.deepEqual(await h.journal(), [])
    await picker(h).getByRole('button', { name: '5 columns × 4 rows', exact: true }).click(); await h.settled()
    assert.equal(await tile(h).innerText(), '5 × 4')
    journal = await h.journal()
    assert.equal(journal.length, 2)
    assert.deepEqual(journal.map(edit => edit.group), [journal[0].id, journal[0].id])
    await h.page.setViewportSize({ width: 740, height: 1000 })
    await button(h, 'Grid tracks: 3 × 2').waitFor()
    assert.deepEqual(await inline(h, columns), ['', ''])
    assert.deepEqual(await inline(h, rows), ['2fr 2fr', 'important'], 'The stale pick is suspended as one operation')
    assert.equal(await typed(h, columns), 'repeat(3, minmax(0px, 3fr))')
    assert.equal(await h.css(columns), originalPixels)
    await undo(h)
    assert.deepEqual(await h.journal(), [])
    assert.deepEqual(await inline(h, rows), ['2fr 2fr', 'important'])
  } finally { await h.close() }
  const reopened = await createHarness({ appStyles: appStyles + responsive, journal })
  try {
    await setup(reopened)
    assert.equal(await tile(reopened).innerText(), '3 × 2')
    assert.deepEqual(await inline(reopened, columns), ['', ''])
  } finally { await reopened.close() }
})

test('Tailwind v4 layered rules with nested @media queries keep Grid tracks and gaps editable', async () => {
  const appStyles = `
    :root { --spacing: 0.25rem; }
    @layer utilities {
      .grid { display: grid; }
      .gap-4 { gap: calc(var(--spacing) * 4); }
      .sm\\:grid-cols-2 {
        @media (width >= 40rem) {
          grid-template-columns: repeat(2, minmax(0px, 1fr));
        }
      }
      .lg\\:grid-cols-4 {
        @media (width >= 64rem) {
          grid-template-columns: repeat(4, minmax(0px, 1fr));
        }
      }
    }
  `
  const h = await createHarness({ appStyles })
  try {
    await h.page.setViewportSize({ width: 800, height: 900 })
    await h.app.evaluate(() => {
      const node = document.createElement('div')
      node.id = 'tw-grid'
      node.className = 'grid gap-4 sm:grid-cols-2 lg:grid-cols-4'
      node.style.width = '624px'
      node.style.padding = '16px'
      node.innerHTML = '<div>A</div><div>B</div>'
      document.body.append(node)
    })
    await h.open()
    await h.select('#tw-grid')
    assert.equal(await tile(h).innerText(), '2 × Custom')
    const colGap = h.field('Horizontal gap')
    assert.equal(await colGap.isDisabled(), false)
    assert.equal(await colGap.inputValue(), '16')
    await button(h, 'Horizontal gap options').click()
    await h.host.getByRole('menuitem', { name: 'Detach variable', exact: true }).click(); await h.settled()
    await colGap.fill('24'); await colGap.press('Enter'); await h.settled()
    assert.equal(await h.css('column-gap', '#tw-grid'), '24px')
    assert.equal(await h.css('row-gap', '#tw-grid'), '16px')
    await tile(h).click()
    const colsField = picker(h).getByRole('spinbutton', { name: 'Columns', exact: true })
    assert.equal(await colsField.isDisabled(), false)
    assert.equal(await colsField.inputValue(), '2')
    await colsField.fill('3'); await colsField.press('Enter'); await h.settled()
    assert.equal(await h.app.locator('#tw-grid').evaluate((node, name) => node.computedStyleMap().get(name).toString(), columns), 'repeat(3, minmax(0px, 1fr))')
  } finally { await h.close() }
})
