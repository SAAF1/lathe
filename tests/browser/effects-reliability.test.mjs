import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from 'tailwindcss'
import { retireSourceEdits } from '../../journal-edits.mjs'
import { applyDirectSourceEdits } from '../../source-direct-apply.mjs'
import { tailwindFixture } from '../source-apply-fixture.mjs'
import { createHarness } from './harness.mjs'

const section = h => h.host.locator('[data-inspector-section="Effects"]')
const settings = h => h.host.getByRole('dialog', { name: 'Effect settings', exact: true })
const button = (root, name) => root.getByRole('button', { name, exact: true })
const field = (h, name) => settings(h).getByLabel(name, { exact: true })
const effectRow = (h, index = 0) => section(h).locator('.li-effect-row').nth(index)
const target = h => h.app.locator('#target')
const open = async h => { await h.open(); await h.select() }
const add = async h => { await button(section(h), 'Add effect').click(); await settings(h).waitFor() }
const close = h => button(settings(h), 'Close effect settings').click()
const undo = async h => { await h.previewAction('Undo last preview'); await h.settled() }
const enter = async (h, name, value) => {
  await field(h, name).fill(String(value))
  await field(h, name).press('Enter')
  await h.settled()
}
const shadow = (h, pattern) => h.app.waitForFunction(pattern =>
  new RegExp(pattern).test(getComputedStyle(document.querySelector('#target')).boxShadow), pattern)

test('a transitioning element keeps the earlier shadow, editability, and its journal entry after scrub and Undo', async () => {
  const h = await createHarness({ appStyles: '#target { transition: all 150ms ease; }' })
  try {
    await open(h)
    await add(h)
    await shadow(h, '0px 4px 4px 0px$')
    const y = field(h, 'Y')
    assert.equal(await y.inputValue(), '4')
    const handle = y.locator('..').locator('[data-scrub-handle]')
    const { x, y: top, width, height } = await handle.boundingBox()
    await h.page.mouse.move(x + width / 2, top + height / 2)
    await h.page.mouse.down()
    await h.page.mouse.move(x + width / 2 + 24, top + height / 2)
    assert.equal(await y.inputValue(), '16')
    await h.page.mouse.up()
    await h.settled()
    await shadow(h, '0px 16px 4px 0px$')
    assert.equal((await h.journal()).length, 2)
    await undo(h)
    await shadow(h, '0px 4px 4px 0px$')
    assert.equal((await h.journal()).length, 1)
    await h.host.getByRole('tab', { name: 'Design' }).click()
    await button(effectRow(h), 'Effect settings').click()
    assert.equal(await field(h, 'Y').inputValue(), '4')
    await enter(h, 'Y', 9)
    await shadow(h, '0px 9px 4px 0px$')
  } finally { await h.close() }
})

test('hover shadows and keyboard focus rings temporarily replace and then release a saved shadow', async () => {
  const h = await createHarness({ appStyles: String.raw`
    #target { transition: all 120ms ease; }
    .hover\:shadow:hover { box-shadow: 0 0 0 3px rgb(0, 0, 255); }
    .focus-visible\:ring { &:focus-visible { --ring: 0 0 0 5px rgb(255, 0, 0); box-shadow: var(--ring); } }
  ` })
  try {
    await target(h).evaluate(node => { node.className = 'hover:shadow focus-visible:ring'; node.tabIndex = 0 })
    await open(h)
    await h.page.mouse.move(550, 300)
    await add(h)
    await close(h)
    await shadow(h, '0px 4px 4px 0px$')
    await target(h).hover()
    await shadow(h, 'rgb\\(0, 0, 255\\) 0px 0px 0px 3px')
    assert.equal(await target(h).evaluate(node => node.style.boxShadow), '')
    await h.page.mouse.move(550, 300)
    await shadow(h, '0px 4px 4px 0px$')
    await h.app.locator('body').click({ position: { x: 500, y: 5 } })
    await h.page.keyboard.press('Tab')
    await shadow(h, 'rgb\\(255, 0, 0\\) 0px 0px 0px 5px')
    assert.equal(await target(h).evaluate(node => node.matches(':focus-visible')), true)
    await h.page.keyboard.press('Tab')
    await shadow(h, '0px 4px 4px 0px$')
    assert.equal((await h.journal()).length, 1)
  } finally { await h.close() }
})

test('nested selector lists and literal ampersands protect only matching targets', async () => {
  const h = await createHarness({ appStyles: `
    body { & [title="A&B"] { box-shadow: var(--audit-shadow, none); } }
    .group { & .first, & .second { filter: var(--fx, none); } }
  ` })
  try {
    await h.app.locator('body').evaluate(body => {
      body.className = 'group'
      body.querySelector('#target').title = 'A&B'
      body.querySelector('#target').className = 'second'
    })
    await open(h)
    assert.deepEqual(await section(h).locator('strong').allTextContents(), ['Custom shadow', 'Custom filter'])
    await add(h)
    assert.equal(await h.css('backdrop-filter'), 'blur(4px)')
    assert.equal(await h.css('box-shadow'), 'none')
    assert.equal(await h.css('filter'), 'none')
    await close(h)
    await h.select('#other')
    assert.deepEqual(await section(h).locator('strong').allTextContents(), [])
    await add(h)
    assert.match(await h.css('box-shadow', '#other'), /0px 4px 4px 0px/)
  } finally { await h.close() }
})

test('scope roots and limits, container queries, and inline cascade priority constrain Effects', async () => {
  const h = await createHarness({ appStyles: `
    body { container-type: inline-size; }
    @scope (.root) to (.limit) { :scope > #target, .limited { box-shadow: var(--fx, none); } }
    @scope (.missing) { #other { box-shadow: var(--fx, none); } }
    @container (width > 1500px) { #target { filter: var(--fx, none); } }
    @container (width > 100px) { #target { backdrop-filter: var(--fx, none); } }
    body { & > #other { box-shadow: var(--fx, none); } }
  ` })
  try {
    await h.app.locator('body').evaluate(body => {
      body.classList.add('root')
      const other = body.querySelector('#other')
      other.style.boxShadow = 'red 0px 0px 4px'
      const limit = document.createElement('div')
      limit.className = 'limit'
      limit.innerHTML = '<button class="limited">Scoped out</button>'
      body.append(limit)
    })
    await open(h)
    assert.deepEqual(await section(h).locator('strong').allTextContents(), ['Custom shadow', 'Custom backdrop filter'])
    await add(h)
    assert.equal(await h.css('filter'), 'blur(4px)')
    await close(h)
    await h.select('#other')
    assert.deepEqual(await section(h).locator('strong').allTextContents(), [])
    assert.match(await effectRow(h).innerText(), /Drop shadow/)
    await h.select('.limited')
    assert.deepEqual(await section(h).locator('strong').allTextContents(), [])
  } finally { await h.close() }
})

test('queued field drafts survive delayed saves and Enter keeps focus in the popup', async () => {
  const h = await createHarness({ holdSave: 2 })
  try {
    await open(h)
    await add(h)
    await field(h, 'X').fill('7')
    await field(h, 'X').press('Tab')
    await h.app.waitForFunction(() => window.__releaseSave)
    await field(h, 'Y').fill('39')
    await field(h, 'Y').press('Tab')
    await h.app.evaluate(() => window.__releaseSave())
    await shadow(h, '7px 39px 4px 0px$')
    await enter(h, 'Blur', 12)
    assert.equal(await field(h, 'Blur').evaluate(input => input.getRootNode().activeElement === input), true)
    await h.app.evaluate(() => { window.__releaseSave = undefined; window.__settings.holdSave = window.__saveCount + 1 })
    await field(h, 'Effect color').fill('FF0000')
    await field(h, 'Effect color').press('Tab')
    await h.app.waitForFunction(() => window.__releaseSave)
    await field(h, 'Effect opacity').fill('63')
    await field(h, 'Effect opacity').press('Tab')
    await h.app.evaluate(() => window.__releaseSave())
    await shadow(h, 'rgba\\(255, 0, 0, 0.63\\) 7px 39px 12px')
    assert.equal((await h.journal()).length, 6)
  } finally { await h.close() }
})

test('blur commits keep a clicked swatch and row visibility control actionable', async () => {
  const h = await createHarness()
  try {
    await open(h)
    await add(h)
    await field(h, 'Blur').fill('17')
    await button(settings(h), 'Change effect color').click()
    await settings(h).getByRole('slider', { name: 'Hue' }).waitFor()
    await shadow(h, '0px 4px 17px 0px$')
    await field(h, 'X').fill('11')
    await button(effectRow(h), 'Hide effect').click()
    await button(effectRow(h), 'Show effect').waitFor()
    assert.equal(await h.css('box-shadow'), 'none')
    assert.equal((await h.journal()).length, 4)
    await undo(h)
    await shadow(h, '11px 4px 17px 0px$')
    await h.host.getByRole('tab', { name: 'Design' }).click()
    await button(effectRow(h), 'Effect settings').click()
    await field(h, 'Y').fill('13')
    await button(settings(h), 'Effect type').click()
    await settings(h).getByRole('menu', { name: 'Effect type' }).waitFor()
    await shadow(h, '11px 13px 17px 0px$')
  } finally { await h.close() }
})

test('Effects picker preserves hue on black and rejects colors outside its grammar', async () => {
  const h = await createHarness()
  try {
    await open(h)
    await add(h)
    await button(settings(h), 'Change effect color').click()
    const hue = settings(h).getByRole('slider', { name: 'Hue' })
    await hue.fill('235')
    assert.equal(await hue.inputValue(), '235')
    const plane = settings(h).getByRole('button', { name: /Saturation and brightness/ })
    const { width } = await plane.boundingBox()
    await plane.click({ position: { x: width - 3, y: 3 } })
    await h.settled()
    const [, r, g, b] = /rgba?\((\d+), (\d+), (\d+)/.exec(await h.css('box-shadow'))
    assert.ok(Number(b) > 200 && Number(b) > Number(r) + 80 && Number(b) > Number(g) + 80)
    const before = await h.journal()
    const custom = settings(h).getByRole('textbox', { name: 'Custom color value' })
    await custom.fill('oklch(60% 0.15 250)')
    await custom.press('Enter')
    await settings(h).getByText('Enter a hex, RGB, or RGBA color for this effect.', { exact: true }).waitFor()
    assert.deepEqual(await h.journal(), before)
  } finally { await h.close() }
})

test('Undo Show restores the hidden row by identity and keeps an app-authored blur', async () => {
  const h = await createHarness()
  try {
    await open(h)
    await add(h)
    await close(h)
    await button(effectRow(h), 'Hide effect').click()
    await button(effectRow(h), 'Show effect').waitFor()
    const id = await effectRow(h).getAttribute('id')
    await button(effectRow(h), 'Effect settings').click()
    await enter(h, 'Blur', 31)
    await close(h)
    await button(effectRow(h), 'Show effect').click()
    await shadow(h, '0px 4px 31px 0px$')
    await target(h).evaluate(node => { node.style.backdropFilter = 'blur(3px)' })
    await undo(h)
    assert.equal(await h.css('box-shadow'), 'none')
    assert.equal(await h.css('backdrop-filter'), 'blur(3px)')
    assert.equal(await effectRow(h).getAttribute('id'), id)
    await h.host.getByRole('tab', { name: 'Design' }).click()
    await button(effectRow(h), 'Effect settings').click()
    assert.equal(await field(h, 'Blur').inputValue(), '31')
    assert.equal((await h.journal()).length, 3)
  } finally { await h.close() }
})

test('Add uses available blur slots on a custom or full shadow stack and exposes the authored binding', async () => {
  const h = await createHarness({ appStyles: '#target { --tw-shadow: 0 0 4px red; box-shadow: var(--tw-shadow); }' })
  try {
    await open(h)
    assert.match(await section(h).locator('.li-effect-notice').innerText(), /var\(--tw-shadow\)/)
    await add(h)
    assert.equal(await h.css('filter'), 'blur(4px)')
    await close(h)
    await add(h)
    assert.equal(await h.css('backdrop-filter'), 'blur(4px)')
    await close(h)
    assert.equal(await button(section(h), 'Add effect').isDisabled(), true)
    assert.equal(await h.css('box-shadow'), 'rgb(255, 0, 0) 0px 0px 4px 0px')
    await h.app.locator('#other').evaluate(node => {
      node.style.boxShadow = Array(8).fill('0px 1px 1px black').join(', ')
    })
    await h.select('#other')
    await add(h)
    assert.equal(await h.css('filter', '#other'), 'blur(4px)')
    assert.equal((await h.css('box-shadow', '#other')).split('rgb(').length - 1, 8)
  } finally { await h.close() }
})

test('settings close once their anchor scrolls out of the visible inspector', async () => {
  const h = await createHarness()
  try {
    await h.page.setViewportSize({ width: 1100, height: 670 })
    await open(h)
    await add(h)
    const pane = h.host.locator('.li-properties')
    await pane.evaluate(node => { node.scrollTop = 0 })
    await settings(h).waitFor({ state: 'detached' })
    assert.equal(await button(effectRow(h), 'Effect settings').getAttribute('aria-expanded'), 'false')
  } finally { await h.close() }
})

const compileEffects = async tokens => {
  const compiler = await compile(`
    @theme {
      --shadow-xs: 0 1px 2px 0 rgb(0 0 0 / 0.05);
      --shadow-sm: 0 1px 3px 0 rgb(0 0 0 / 0.1), 0 1px 2px -1px rgb(0 0 0 / 0.1);
    }
    @tailwind utilities;
  `)
  return compiler.build(tokens)
}

const sourceEnabled = { pendingEdits: true, sourceApplyStatus: { status: 'idle', supported: true, snapshots: [] } }
const seeds = Array.from({ length: 4 }, (_, index) => ({
  id: 'seed-' + index, route: '/details', target: { tag: 'div', id: 'seed-' + index, slot: null, sourceLocation: 'Dashboard.tsx:' + (index + 2) },
  property: 'opacity', before: '1', requested: '0.75', observed: '0.75', restore: 'unique',
}))
const savedToCode = h => h.host.locator('#source-apply-status').filter({ hasText: /^Saved$/ }).waitFor({ state: 'attached' })

test('five interactions save only after the Dashboard effect picker closes and the source shadow stays editable', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'inspector-effects-source-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  await tailwindFixture(directory)
  const file = join(directory, 'Dashboard.tsx')
  await writeFile(file, 'export const Dashboard = () => [<div className="transition-all" />,\n' +
    seeds.map(() => '<div className="opacity-100" />').join(',\n') + ']\n')
  const h = await createHarness({ ...sourceEnabled, journal: seeds, appStyles: '#target { transition: all 150ms ease }' })
  try {
    await h.page.exposeFunction('applyDashboardSource', async records => {
      const result = await applyDirectSourceEdits(directory, records, { stateDir: join(directory, 'state'), bindingId: 'fixture' })
      assert.deepEqual(result.fallback, [])
      const className = /className="([^"]*)"/.exec(await readFile(file, 'utf8'))[1]
      return { appliedIds: result.applied.map(edit => edit.id), className, css: await compileEffects(className.split(' ')) }
    })
    await h.app.evaluate(() => {
      const node = document.querySelector('#target')
      node.setAttribute('data-inspector-target', 'dashboard')
      node.setAttribute('data-inspector-source', 'Dashboard.tsx:1')
      const bridge = window.phaseABridge
      window.sourceBatches = []
      window.phaseABridge = async message => {
        if (message.type !== 'applyToSource') return bridge(message)
        window.sourceBatches.push(message.editIds)
        const { appliedIds, className, css } = await window.applyDashboardSource(
          window.__journal.filter(edit => message.editIds.includes(edit.group ?? edit.id)))
        const sheet = document.createElement('style')
        sheet.textContent = css
        document.head.append(sheet)
        node.className = className
        window.__journal = window.__journal.filter(edit => !appliedIds.includes(edit.id))
        window.__revision++
        return { status: 'applied', appliedIds, snapshots: [] }
      }
    })
    await open(h)
    await add(h)
    await enter(h, 'X', 1)
    await enter(h, 'Y', 2)
    await enter(h, 'Blur', 10)
    await field(h, 'Spread').fill('4')
    await button(settings(h), 'Change effect color').click()
    const plane = settings(h).getByRole('button', { name: /Saturation and brightness/ })
    await plane.waitFor()
    await plane.click({ position: { x: 80, y: 20 } })
    await shadow(h, '1px 2px 10px 4px$')
    const ids = (await h.operations()).map(edit => edit.id)
    assert.equal(ids.length, 10)
    assert.deepEqual(await h.app.evaluate(() => window.sourceBatches), [])
    await close(h)
    await savedToCode(h)
    assert.deepEqual(await h.app.evaluate(() => window.sourceBatches), [ids])
    assert.deepEqual(await h.operations(), [])
    assert.equal(await target(h).evaluate(node => node.style.boxShadow), '')
    assert.equal(await h.host.locator('#source-apply-status').getAttribute('data-error'), null)
    assert.equal(await section(h).getByText('Custom shadow').count(), 0)
    await h.select('#other')
    await h.select()
    await button(effectRow(h), 'Effect settings').click()
    for (const [name, value] of [['X', '1'], ['Y', '2'], ['Blur', '10'], ['Spread', '4']]) {
      assert.equal(await field(h, name).inputValue(), value)
    }
  } finally { await h.close() }
})

test('Tailwind v4 effects remain editable and replay while rings and filter chains stay protected', async () => {
  const tokens = ['shadow-xs', 'shadow-sm', 'ring-2', 'shadow-[1px_2px_10px_4px_rgba(0,0,0,0.25)]',
    'blur-[6px]', 'backdrop-blur-[12px]', 'brightness-110']
  const h = await createHarness({ appStyles: await compileEffects(tokens) })
  try {
    await h.app.evaluate(tokens => {
      const target = document.querySelector('#target')
      target.className = tokens[0]
      document.querySelector('#other').className = tokens.slice(1, 3).join(' ')
      for (const [id, classes] of [['utilities', tokens.slice(3, 6)], ['chain', [tokens[4], tokens[6]]]]) {
        const button = document.createElement('button')
        button.id = id
        button.className = classes.join(' ')
        button.textContent = id
        document.body.append(button)
      }
    }, tokens)
    await open(h)
    await button(effectRow(h), 'Effect settings').click()
    assert.equal(await field(h, 'Y').inputValue(), '1')
    await enter(h, 'Y', 7)
    await shadow(h, '0px 7px 2px 0px$')
    await close(h)
    await h.previewAction('Show original')
    await h.previewAction('Show previews')
    await shadow(h, '0px 7px 2px 0px$')
    await h.select('#utilities')
    assert.deepEqual(await section(h).locator('.li-effect-row .li-select').allTextContents(), ['Drop shadow', 'Layer blur', 'Background blur'])
    for (const [index, blur] of [[0, '10'], [1, '6'], [2, '12']]) {
      await button(effectRow(h, index), 'Effect settings').click()
      assert.equal(await field(h, 'Blur').inputValue(), blur)
      await close(h)
    }
    await h.select('#other')
    await section(h).getByText('Tailwind rings and separate inset shadows are read-only.').waitFor()
    await h.select('#chain')
    await section(h).getByText('Tailwind filter chains are read-only.').waitFor()
  } finally { await h.close() }
})

test('a finishing source batch preserves a later effect, its focused draft, and its Undo', async () => {
  const h = await createHarness({ ...sourceEnabled, journal: seeds })
  try {
    await h.app.evaluate(() => {
      for (const id of ['target', 'other']) document.querySelector('#' + id).setAttribute('data-inspector-target', id)
      const bridge = window.phaseABridge
      window.phaseABridge = async message => {
        if (message.type !== 'applyToSource') return bridge(message)
        const ids = message.editIds
        window.sourceBatch = ids
        await new Promise(resolve => { window.finishSource = resolve })
        const applied = window.__journal.filter(edit => ids.includes(edit.group ?? edit.id))
        const shadow = applied.findLast(edit => edit.property === 'box-shadow')
        const sheet = document.createElement('style')
        sheet.textContent = '#target { box-shadow: ' + shadow.effectSourceValue + '; }'
        document.head.append(sheet)
        window.__journal = window.__journal.filter(edit => !ids.includes(edit.group ?? edit.id))
        window.__revision++
        return { status: 'applied', appliedIds: applied.map(edit => edit.id), snapshots: [] }
      }
    })
    await open(h)
    await add(h)
    // Hide directly from settings. The full shadow remains the source intent.
    await button(effectRow(h), 'Hide effect').click()
    await section(h).getByText('Hidden in preview · still applies to code', { exact: true }).waitFor()
    await h.app.waitForFunction(() => window.finishSource)
    assert.equal(await h.css('box-shadow'), 'none')
    const batch = await h.app.evaluate(() => window.sourceBatch)
    assert.equal(batch.length, 6)
    await h.select('#other')
    await add(h)
    await field(h, 'X').fill('12')
    await h.app.evaluate(() => window.finishSource())
    await savedToCode(h)
    assert.equal(await target(h).evaluate(node => node.style.boxShadow), '')
    await shadow(h, '0px 4px 4px 0px$')
    assert.equal(await field(h, 'X').inputValue(), '12')
    assert.equal(await field(h, 'X').evaluate(node => node.getRootNode().activeElement === node), true)
    assert.equal((await h.operations()).length, 1)
    await field(h, 'X').press('Enter')
    await h.app.waitForFunction(() => getComputedStyle(document.querySelector('#other')).boxShadow.includes('12px 4px'))
    await undo(h)
    assert.match(await h.css('box-shadow', '#other'), /0px 4px 4px 0px/)
    assert.equal((await h.operations()).length, 1)
  } finally { await h.close() }
})

test('multiple saves on one effect count once after leaving its settings', async () => {
  const h = await createHarness(sourceEnabled)
  try {
    await open(h)
    await add(h)
    for (const [name, value] of [['X', 3], ['Y', 8], ['Blur', 12], ['Spread', 7], ['Effect opacity', 50]]) {
      await enter(h, name, value)
    }
    await close(h)
    await h.showEdits()
    await h.host.getByText('Saves in 4 edits', { exact: true }).waitFor()
    assert.equal((await h.operations()).length, 6)
    await h.host.getByRole('tab', { name: 'Design' }).click()
    await add(h)
    await close(h)
    await h.showEdits()
    await h.host.getByText('Saves in 3 edits', { exact: true }).waitFor()
    assert.equal((await h.operations()).length, 7)
  } finally { await h.close() }
})

test('Undo of an effect saved during apply reveals the promoted version of that same shadow', async () => {
  const h = await createHarness({ ...sourceEnabled, journal: seeds })
  try {
    await h.page.exposeFunction('retireFixtureSource', retireSourceEdits)
    await h.app.evaluate(() => {
      const node = document.querySelector('#target')
      node.setAttribute('data-inspector-target', 'overlap')
      const bridge = window.phaseABridge
      window.phaseABridge = async message => {
        if (message.type !== 'applyToSource') return bridge(message)
        await new Promise(resolve => { window.finishOverlappingSource = resolve })
        const applied = window.__journal.filter(edit => message.editIds.includes(edit.group ?? edit.id))
        const saved = applied.findLast(edit => edit.property === 'box-shadow')
        const sheet = document.createElement('style')
        sheet.textContent = '#target { box-shadow: ' + saved.requested + '; }'
        document.head.append(sheet)
        // Give live style recovery a frame before the helper confirms retirement.
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        const appliedIds = applied.map(edit => edit.id)
        window.__journal = await window.retireFixtureSource(window.__journal, appliedIds)
        window.__revision++
        return { status: 'applied', appliedIds, snapshots: [] }
      }
    })
    await open(h)
    await add(h)
    await close(h)
    await h.app.waitForFunction(() => window.finishOverlappingSource)
    await button(effectRow(h), 'Effect settings').click()
    await enter(h, 'Y', 18)
    await shadow(h, '0px 18px 4px 0px$')
    await h.app.evaluate(() => window.finishOverlappingSource())
    await savedToCode(h)
    await shadow(h, '0px 18px 4px 0px$')
    assert.equal((await h.operations()).length, 1)
    await h.previewAction('Show original')
    await shadow(h, '0px 4px 4px 0px$')
    await h.previewAction('Show previews')
    await shadow(h, '0px 18px 4px 0px$')
    await undo(h)
    await shadow(h, '0px 4px 4px 0px$')
    assert.equal(await target(h).evaluate(node => node.style.boxShadow), '')
    assert.equal((await h.operations()).length, 0)
  } finally { await h.close() }
})

test('a new preview can finish saving across a confirmed source retirement', async () => {
  const h = await createHarness({ ...sourceEnabled, journal: seeds, holdSave: 2 })
  try {
    await h.app.evaluate(() => {
      const original = window.phaseABridge
      window.phaseABridge = async message => {
        if (message.type === 'applyStatus' && window.completedSource) return window.completedSource
        if (message.type !== 'applyToSource') return original(message)
        await new Promise(resolve => { window.finishSource = resolve })
        const ids = message.editIds
        const applied = window.__journal.filter(edit => ids.includes(edit.group ?? edit.id))
        const style = document.createElement('style')
        style.textContent = '#target { box-shadow: ' + applied.at(-1).requested + '; }'
        document.head.append(style)
        window.__journal = window.__journal.filter(edit => !ids.includes(edit.group ?? edit.id))
        window.__revision++
        return (window.completedSource = { status: 'applied', appliedIds: applied.map(edit => edit.id), snapshots: [] })
      }
    })
    await open(h)
    await add(h)
    await close(h)
    await h.app.waitForFunction(() => window.finishSource)
    await h.select('#other')
    await button(section(h), 'Add effect').click()
    await h.app.waitForFunction(() => window.__releaseSave)
    await h.app.evaluate(() => window.finishSource())
    await h.app.waitForFunction(() => window.completedSource)
    await h.app.evaluate(() => window.__releaseSave())
    await settings(h).waitFor()
    await savedToCode(h)
    assert.match(await h.css('box-shadow', '#other'), /0px 4px 4px 0px/)
    assert.equal((await h.operations()).length, 1)
  } finally { await h.close() }
})
