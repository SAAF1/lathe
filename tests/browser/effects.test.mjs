import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { createHarness } from './harness.mjs'

const section = h => h.host.locator('[data-inspector-section="Effects"]')
const settings = h => h.host.getByRole('dialog', { name: 'Effect settings', exact: true })
const menu = h => h.host.getByRole('menu', { name: 'Effect type', exact: true })
const row = (h, index) => section(h).locator('.li-effect-row').nth(index)
const button = (root, name) => root.getByRole('button', { name, exact: true })
const target = h => h.app.locator('body > #target')
const inline = h => target(h).evaluate(node => node.style.cssText)
const add = async h => { await button(section(h), 'Add effect').click(); await settings(h).waitFor(); await h.settled() }
const close = async h => { await button(settings(h), 'Close effect settings').click(); await settings(h).waitFor({ state: 'detached' }) }
const undo = async h => { await h.previewAction('Undo last preview'); await h.settled() }
const select = async (h, index, type) => {
  await button(row(h, index), 'Effect type').click()
  await menu(h).getByRole('menuitemradio', { name: type, exact: true }).click()
  await h.settled()
}
const enter = async (h, field, value) => {
  const input = settings(h).getByLabel(field, { exact: true })
  await input.fill(String(value))
  await input.press('Enter')
  await h.settled()
}
const screenshot = async (h, file, popup = false) => {
  const directory = process.env.INSPECTOR_EFFECTS_SHOTS
  if (!directory) return
  await mkdir(directory, { recursive: true })
  const sectionBox = await section(h).boundingBox()
  const strokeBox = await h.host.locator('[data-inspector-section="Stroke"]').boundingBox()
  const popupBox = popup && await popup.boundingBox()
  const x = Math.max(0, Math.min(sectionBox.x, popupBox ? popupBox.x - 12 : sectionBox.x))
  const y = Math.max(0, Math.min(strokeBox?.y ?? sectionBox.y, popupBox ? popupBox.y - 12 : sectionBox.y))
  const bottom = Math.max(sectionBox.y + sectionBox.height, popupBox ? popupBox.y + popupBox.height + 12 : 0)
  await h.page.screenshot({ path: join(directory, `${file}.png`), scale: 'css',
    clip: { x, y, width: sectionBox.x + sectionBox.width - x, height: bottom - y } })
}

async function scrub(h, name, delta, cancel = false) {
  const handle = settings(h).getByLabel(name, { exact: true }).locator('..').locator('[data-scrub-handle]')
  const box = await handle.boundingBox()
  assert.ok(box, 'A scrub handle is available')
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await h.page.mouse.move(x, y)
  await h.page.mouse.down()
  await h.page.mouse.move(x + delta, y)
  if (cancel) await h.page.keyboard.press('Escape')
  await h.page.mouse.up()
  await h.settled()
}

test('adds a shadow, edits all fields, scrubs, compares, undoes and replays onto the same target', async () => {
  const h = await createHarness()
  let saved
  try {
    await target(h).evaluate(node => { node.style.borderStyle = 'none' })
    await h.open()
    await h.select()
    const h2 = section(h).locator('h2')
    assert.equal(await h2.evaluate(node => node.getBoundingClientRect().height), 40)
    assert.equal(await section(h).evaluate(node => node.previousElementSibling.dataset.inspectorSection), 'Stroke')
    await screenshot(h, 'empty')
    await add(h)
    assert.equal(await h.css('box-shadow'), 'rgba(0, 0, 0, 0.25) 0px 4px 4px 0px')
    assert.equal(await settings(h).evaluate(node => node.getBoundingClientRect().width), 240)
    assert.equal(await button(row(h, 0), 'Effect settings').getAttribute('aria-expanded'), 'true')
    await screenshot(h, 'drop-shadow-settings', settings(h))
    await enter(h, 'X', -12.5)
    await enter(h, 'Y', 18)
    await enter(h, 'Blur', 30)
    await enter(h, 'Spread', -3.5)
    await enter(h, 'Effect color', '334455')
    assert.equal(await h.css('box-shadow'), 'rgba(51, 68, 85, 0.25) -12.5px 18px 30px -3.5px')
    await enter(h, 'Effect opacity', 42)
    await scrub(h, 'Y', 12)
    assert.equal(await h.css('box-shadow'), 'rgba(51, 68, 85, 0.42) -12.5px 24px 30px -3.5px')
    const beforeCancel = await h.journal()
    await scrub(h, 'Spread', 20, true)
    assert.deepEqual(await h.journal(), beforeCancel)
    assert.equal(await settings(h).getByLabel('Spread', { exact: true }).inputValue(), '-3.5')
    await enter(h, 'Blur', 201)
    assert.equal(await settings(h).getByLabel('Blur', { exact: true }).getAttribute('aria-invalid'), 'true')
    await settings(h).getByLabel('Blur', { exact: true }).press('Escape')
    assert.equal(await settings(h).getByLabel('Blur', { exact: true }).inputValue(), '30')
    await button(settings(h), 'Change effect color').click()
    await settings(h).getByRole('textbox', { name: 'Custom color value' }).fill('#99887780')
    await settings(h).getByRole('textbox', { name: 'Custom color value' }).press('Enter')
    await h.settled()
    assert.match(await h.css('box-shadow'), /rgba\(153, 136, 119, 0.5\)/)
    await h.previewAction('Show original')
    assert.equal(await settings(h).count(), 0)
    assert.equal(await h.css('box-shadow'), 'none')
    assert.equal(await button(section(h), 'Add effect').isDisabled(), true)
    await h.previewAction('Show previews')
    await h.settled()
    await undo(h)
    assert.equal(await h.css('box-shadow'), 'rgba(51, 68, 85, 0.42) -12.5px 24px 30px -3.5px')
    saved = await h.journal()
  } finally { await h.close() }
  const reloaded = await createHarness({ journal: saved })
  try {
    assert.equal(await reloaded.css('box-shadow'), 'rgba(51, 68, 85, 0.42) -12.5px 24px 30px -3.5px')
  } finally { await reloaded.close() }
})

test('switches and stacks effects, preserves hidden rows through comparison, and undoes visibility and removal', async () => {
  const h = await createHarness({ appStyles: '#target { box-shadow: 1px 2px 3px 0px #553311 !important; backdrop-filter: blur(9px); }' })
  try {
    await h.open()
    await h.select()
    await add(h)
    await close(h)
    await button(row(h, 0), 'Effect type').press('ArrowDown')
    assert.deepEqual(await menu(h).getByRole('menuitemradio').allTextContents(), ['Inner shadow', 'Drop shadow', 'Layer blur', 'Background blur'])
    assert.equal(await menu(h).getByRole('menuitemradio', { name: 'Background blur' }).isDisabled(), true)
    await screenshot(h, 'effect-type-menu', menu(h))
    await menu(h).getByRole('menuitemradio', { name: 'Drop shadow' }).press('ArrowUp')
    await menu(h).getByRole('menuitemradio', { name: 'Inner shadow' }).press('Enter')
    await h.settled()
    assert.match(await h.css('box-shadow'), /^rgba\(0, 0, 0, 0.25\).*inset, rgb\(85, 51, 17\)/)
    await select(h, 0, 'Layer blur')
    const records = await h.journal()
    assert.equal(records.at(-1).group, records.at(-2).id)
    assert.equal(await h.css('filter'), 'blur(4px)')
    await button(row(h, 0), 'Effect settings').click()
    assert.equal(await settings(h).getByLabel('Blur', { exact: true }).inputValue(), '4')
    assert.equal(await settings(h).getByLabel('X', { exact: true }).count(), 0)
    await screenshot(h, 'layer-blur-settings', settings(h))
    await enter(h, 'Blur', 0)
    assert.equal(await h.css('filter'), 'blur(0px)')
    await close(h)
    await undo(h)
    await undo(h)
    assert.match(await h.css('box-shadow'), /inset/)
    assert.equal(await h.css('filter'), 'none')
    await button(row(h, 0), 'Hide effect').click()
    await h.settled()
    assert.doesNotMatch(await h.css('box-shadow'), /inset/)
    await add(h)
    await close(h)
    await screenshot(h, 'stacked')
    await button(row(h, 3), 'Effect settings').click()
    await screenshot(h, 'background-blur-settings', settings(h))
    await close(h)
    await h.previewAction('Show original')
    assert.equal(await row(h, 0).getByRole('button', { name: 'Effect settings' }).isDisabled(), true)
    assert.equal(await target(h).evaluate(node => node.style.getPropertyValue('box-shadow')), '')
    await screenshot(h, 'original')
    await h.previewAction('Show previews')
    await h.settled()
    assert.equal(await section(h).getByRole('button', { name: 'Show effect', exact: true }).count(), 1)
    assert.equal(await target(h).evaluate(node => node.style.getPropertyPriority('box-shadow')), 'important')
    const journal = await h.journal()
    await button(row(h, 1), 'Effect settings').click()
    await enter(h, 'Spread', -10)
    await close(h)
    await button(row(h, 1), 'Remove effect').click()
    await h.settled()
    assert.equal((await h.journal()).length, journal.length + 2)
    await undo(h)
    assert.equal(await button(row(h, 1), 'Show effect').isVisible(), true)
    await undo(h)
    await button(row(h, 1), 'Show effect').click()
    await h.settled()
    assert.match(await h.css('box-shadow'), /0px inset/)
    await undo(h)
    assert.doesNotMatch(await h.css('box-shadow'), /inset/)
    await button(row(h, 0), 'Remove effect').click()
    await h.settled()
    assert.equal((await h.journal()).at(-1).property, 'box-shadow')
  } finally { await h.close() }
})

test('protects variable-backed and chained declarations while keeping a sibling blur editable', async () => {
  const h = await createHarness({ appStyles: `#target { --ring: 0px 0px 0px 3px #00f;
    box-shadow: var(--ring); filter: blur(4px) brightness(.8); backdrop-filter: blur(3px); }` })
  try {
    await h.open()
    await h.select()
    assert.equal(await button(section(h), 'Add effect').isDisabled(), true)
    assert.deepEqual(await section(h).locator('strong').allTextContents(), ['Custom shadow', 'Custom filter'])
    await screenshot(h, 'custom')
    await button(row(h, 0), 'Effect settings').click()
    await enter(h, 'Blur', 22)
    assert.equal(await h.css('backdrop-filter'), 'blur(22px)')
    assert.equal(await h.css('filter'), 'blur(4px) brightness(0.8)')
    assert.equal(await h.css('box-shadow'), 'rgb(0, 0, 255) 0px 0px 0px 3px')
  } finally { await h.close() }
})

test('a failed type switch rolls both declarations back and a late app takeover leaves its declaration intact', async () => {
  const h = await createHarness()
  try {
    await target(h).evaluate(node => { node.style.cssText = 'box-shadow: #a26 1px 2px 3px !important; opacity: 0.8' })
    const baseline = await inline(h)
    await h.open()
    await h.select()
    await h.app.evaluate(() => { window.__settings.failSave = 1 })
    await select(h, 0, 'Layer blur')
    assert.equal(await inline(h), baseline)
    assert.deepEqual(await h.journal(), [])
    assert.match(await h.host.locator('#status').textContent(), /Simulated save failure/)
    await h.app.evaluate(() => { window.__settings.holdSave = 2 })
    await button(row(h, 0), 'Effect type').click()
    await menu(h).getByRole('menuitemradio', { name: 'Layer blur' }).click()
    await h.app.waitForFunction(() => window.__releaseSave)
    await target(h).evaluate(node => node.style.setProperty('box-shadow', '0px 0px 8px purple', 'important'))
    await h.app.evaluate(() => window.__releaseSave())
    await h.settled()
    assert.equal(await h.css('filter'), 'none')
    assert.equal(await h.css('box-shadow'), 'rgb(128, 0, 128) 0px 0px 8px 0px')
    assert.equal((await h.journal()).length, 2)
    await undo(h)
    assert.equal(await h.css('box-shadow'), 'rgb(128, 0, 128) 0px 0px 8px 0px')
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})


test('an app-owned declaration equal to an earlier shadow survives both Undos', async () => {
  const h = await createHarness({ holdSave: 2 })
  try {
    await h.open()
    await h.select()
    await add(h)
    await close(h)
    const owned = await target(h).evaluate(node => node.style.boxShadow)
    await button(row(h, 0), 'Effect type').click()
    await menu(h).getByRole('menuitemradio', { name: 'Layer blur' }).click()
    await h.app.waitForFunction(() => window.__releaseSave)
    await target(h).evaluate((node, value) => { node.style.boxShadow = value }, owned)
    await h.app.evaluate(() => window.__releaseSave())
    await h.settled()
    await undo(h)
    await undo(h)
    assert.equal(await target(h).evaluate(node => node.style.boxShadow), owned)
    assert.equal(await h.css('filter'), 'none')
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})

test('a delayed Add cannot leave a preview or settings on a new selection', async () => {
  const h = await createHarness({ holdSave: 1 })
  try {
    await h.open()
    await h.select()
    await button(section(h), 'Add effect').click()
    await h.app.waitForFunction(() => window.__releaseSave)
    await target(h).evaluate(node => { node.id = 'replaced'; node.removeAttribute('data-inspector-target') })
    await h.select('#other')
    await h.app.evaluate(() => window.__releaseSave())
    await h.settled()
    assert.equal(await settings(h).count(), 0)
    assert.equal(await h.css('box-shadow', '#replaced'), 'none')
    assert.equal(await h.css('box-shadow', '#other'), 'none')
    assert.equal((await h.journal()).length, 1)
    await undo(h)
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})

test('responds to a changed authored declaration and restores a type switch only on a compatible breakpoint', async () => {
  const h = await createHarness({ appStyles: `#target { box-shadow: 1px 2px 3px #112233; }
    @media (max-width: 900px) { #target { box-shadow: 0 0 0 2px #aabbcc; } }` })
  try {
    await h.open()
    await h.select()
    await select(h, 0, 'Layer blur')
    assert.equal(await h.css('box-shadow'), 'none')
    assert.equal(await h.css('filter'), 'blur(3px)')
    await h.page.setViewportSize({ width: 850, height: 1400 })
    await h.app.waitForFunction(() => getComputedStyle(document.querySelector('#target')).filter === 'none')
    assert.equal(await h.css('box-shadow'), 'rgb(170, 187, 204) 0px 0px 0px 2px')
    await h.page.setViewportSize({ width: 1100, height: 1400 })
    await h.app.waitForFunction(() => getComputedStyle(document.querySelector('#target')).filter === 'blur(3px)')
    assert.equal(await h.css('box-shadow'), 'none')
    assert.equal((await h.journal()).length, 2)
  } finally { await h.close() }
})


test('a sibling effect authored during a save appears and reserves its slot', async () => {
  const h = await createHarness({ holdSave: 1 })
  try {
    await h.open()
    await h.select()
    await button(section(h), 'Add effect').click()
    await h.app.waitForFunction(() => window.__releaseSave)
    await target(h).evaluate(node => { node.style.filter = 'blur(11px)' })
    await h.app.evaluate(() => window.__releaseSave())
    await settings(h).waitFor()
    await close(h)
    assert.equal(await button(row(h, 1), 'Effect type').innerText(), 'Layer blur')
    await button(row(h, 0), 'Effect type').click()
    assert.equal(await menu(h).getByRole('menuitemradio', { name: 'Layer blur' }).isDisabled(), true)
    assert.equal(await h.css('filter'), 'blur(11px)')
  } finally { await h.close() }
})

test('a nested variable-backed shadow stays read-only and blocks replay without locking a sibling blur', async () => {
  const first = await createHarness()
  let journal
  try {
    await first.open()
    await first.select()
    await add(first)
    journal = await first.journal()
  } finally { await first.close() }

  const h = await createHarness({ journal, appStyles: 'body { & > #target { --ring: none; box-shadow: var(--ring); } } #target { backdrop-filter: blur(2px); }' })
  try {
    assert.equal(await h.css('box-shadow'), 'none')
    await h.open()
    await h.select()
    assert.equal(await section(h).getByText('Custom shadow', { exact: true }).isVisible(), true)
    assert.equal(await button(section(h), 'Add effect').isEnabled(), true)
    await button(row(h, 0), 'Effect settings').click()
    await enter(h, 'Blur', 8)
    assert.equal(await h.css('backdrop-filter'), 'blur(8px)')
    assert.equal(await h.css('box-shadow'), 'none')
    await close(h)
    await h.select('#other')
    assert.equal(await button(section(h), 'Add effect').isEnabled(), true)
  } finally { await h.close() }
})

test('Undo preserves an app-owned shadow equal to the earlier preview after it takes over a scrub', async () => {
  const h = await createHarness()
  try {
    await h.open()
    await h.select()
    await add(h)
    const saved = await target(h).evaluate(node => node.style.boxShadow)
    const handle = settings(h).getByLabel('Y', { exact: true }).locator('..').locator('[data-scrub-handle]')
    const { x, y, width, height } = await handle.boundingBox()
    await h.page.mouse.move(x + width / 2, y + height / 2)
    await h.page.mouse.down()
    await h.page.mouse.move(x + width / 2 + 18, y + height / 2)
    assert.match(await h.css('box-shadow'), /0px 13px 4px/)
    await target(h).evaluate((node, value) => { node.style.boxShadow = value }, saved)
    await h.page.mouse.up()
    await h.settled()
    assert.equal((await h.journal()).length, 1)
    await undo(h)
    assert.deepEqual(await h.journal(), [])
    assert.equal(await target(h).evaluate(node => node.style.boxShadow), saved)
  } finally { await h.close() }
})

test('hidden-row Undo preserves a sibling app effect and consumes a stale operation', async () => {
  const h = await createHarness()
  try {
    await h.open()
    await h.select()
    await add(h)
    await close(h)
    await button(row(h, 0), 'Hide effect').click()
    await h.settled()
    const journal = await h.journal()
    await button(row(h, 0), 'Effect settings').click()
    await enter(h, 'Blur', 33)
    await close(h)
    await target(h).evaluate(node => { node.style.backdropFilter = 'blur(2px)' })
    await undo(h)
    assert.deepEqual(await h.journal(), journal)
    assert.equal(await h.css('box-shadow'), 'none')
    assert.equal(await h.css('backdrop-filter'), 'blur(2px)')
    await button(row(h, 0), 'Effect settings').click()
    assert.equal(await settings(h).getByLabel('Blur', { exact: true }).inputValue(), '4')
    await enter(h, 'Blur', 22)
    await close(h)
    const takeover = '0px 0px 6px green'
    await target(h).evaluate((node, value) => { node.style.boxShadow = value }, takeover)
    await undo(h)
    assert.deepEqual(await h.journal(), journal)
    assert.match(await h.css('box-shadow'), /rgb\(0, 128, 0\) 0px 0px 6px/)
  } finally { await h.close() }
})

test('an open picker adjusts opacity from the latest hex and opacity fields', async () => {
  const h = await createHarness()
  try {
    await h.open()
    await h.select()
    await add(h)
    await button(settings(h), 'Change effect color').click()
    const opacity = settings(h).getByRole('slider', { name: 'Opacity', exact: true })
    await enter(h, 'Effect color', 'FF0000')
    await opacity.press('ArrowRight')
    await h.settled()
    assert.match(await h.css('box-shadow'), /rgba\(255, 0, 0, 0.26\)/)
    await enter(h, 'Effect opacity', 50)
    assert.equal(await opacity.inputValue(), '50')
    await opacity.press('ArrowRight')
    await h.settled()
    assert.match(await h.css('box-shadow'), /rgba\(255, 0, 0, 0.51\)/)
  } finally { await h.close() }
})

test('fractional opacity saves the browser value and replays it after reload', async () => {
  const h = await createHarness()
  let journal, computed
  try {
    await h.open()
    await h.select()
    await add(h)
    await enter(h, 'Effect opacity', 12.34)
    assert.equal(await settings(h).getByLabel('Effect opacity', { exact: true }).inputValue(), '12.34')
    journal = await h.journal()
    assert.equal(journal.length, 2)
    computed = await h.css('box-shadow')
    const [, alpha] = /rgba\(0, 0, 0, ([\d.]+)\)/.exec(computed)
    assert.equal(Math.round(Number(alpha) * 255), Math.round(0.1234 * 255))
    assert.equal(journal.at(-1).observed, '0px 4px 4px 0px rgba(0, 0, 0, ' + alpha + ')')
  } finally { await h.close() }
  const reloaded = await createHarness({ journal })
  try { assert.equal(await reloaded.css('box-shadow'), computed) }
  finally { await reloaded.close() }
})

test('unrelated Tailwind v4 nested utility rules do not lock Effects on plain elements', async () => {
  const h = await createHarness({ appStyles: `
    @layer utilities {
      .hover\\:shadow-md { &:hover { box-shadow: var(--tw-shadow); } }
      .after\\:backdrop-blur-lg { &::after { backdrop-filter: var(--tw-backdrop-blur); } }
      .group-hover\\:blur-sm { &:is(:where(.group):hover *) { filter: var(--tw-blur); } }
    }
  ` })
  try {
    await h.open()
    await h.select()
    assert.deepEqual(await section(h).locator('strong').allTextContents(), [])
    assert.equal(await button(section(h), 'Add effect').isDisabled(), false)
    await add(h)
    assert.equal(await h.css('box-shadow'), 'rgba(0, 0, 0, 0.25) 0px 4px 4px 0px')
  } finally { await h.close() }
})
