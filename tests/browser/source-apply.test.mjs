import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { applyComponentPropEdit, inspectComponentCallSite } from '../../source-prop-apply.mjs'
import { popAndRestoreSnapshot } from '../../source-snapshots.mjs'
import { locateLineCol, makeWorkspace } from '../support/source-prop-fixture.mjs'
import { createHarness } from './harness.mjs'

test('reopening five pending edits waits for a local edit and Original locks all source actions', async () => {
  const journal = Array.from({ length: 5 }, (_, i) => ({
    id: 'seed-' + i, route: '/', target: { tag: 'div', id: i === 0 ? 'target' : 'seed-target-' + i, slot: null },
    property: 'opacity', before: String(1 - i / 10), observed: String(0.9 - i / 10),
    requested: String(0.9 - i / 10), restore: 'unique',
  }))
  const snapshots = [{ id: 'earlier', label: 'Earlier save', createdAt: new Date().toISOString(), files: [] }]
  const h = await createHarness({ journal, pendingEdits: true, sourceApplyStatus: { status: 'idle', supported: true, snapshots } })
  try {
    await h.open()
    await h.showEdits()
    const save = h.host.locator('#apply-source')
    await save.waitFor()
    const note = h.host.locator('#source-apply-status')
    assert.equal(await save.isEnabled(), true)
    assert.equal(await note.textContent(), '')
    await h.app.evaluate(() => {
      const bridge = window.phaseABridge
      window.sourceWrites = []
      window.phaseABridge = message => {
        if (['applyToSource', 'undoSourceSnapshot'].includes(message.type)) {
          window.sourceWrites.push(message.type)
          return { status: 'applied', appliedIds: ['test'], snapshots: [] }
        }
        return bridge(message)
      }
    })
    await h.previewAction('Show original')
    await h.settled()
    for (const id of ['apply-source', 'undo-last-source', 'undo-source']) {
      const button = h.host.locator('#' + id)
      assert.equal(await button.isDisabled(), true, id)
      await button.evaluate(node => node.onclick())
    }
    assert.deepEqual(await h.app.evaluate(() => window.sourceWrites), [])
    await h.previewAction('Show previews')
    await h.settled()
    assert.equal(await save.isEnabled(), true)
    await h.app.evaluate(() => {
      window.__journal.push({ ...window.__journal[0], id: 'remote', route: '/other' })
      window.__revision++
      window.dispatchEvent(new Event('focus'))
    })
    await h.host.getByRole('tab', { name: 'Edits 6' }).waitFor()
    assert.deepEqual(await h.app.evaluate(() => window.sourceWrites), [])
    await h.host.locator('#design-tab').click()
    await h.select()
    await h.enter('Corner radius', 12)
    await h.settled()
    await h.app.waitForFunction(() => window.sourceWrites.length > 0)
    assert.deepEqual(await h.app.evaluate(() => window.sourceWrites), ['applyToSource'])
  } finally { await h.close() }
})

test('a source save with an off-page target stays unverified after the journal retires', async () => {
  const journal = [{
    id: 'off-page', route: '/another', target: { tag: 'div', id: 'another', slot: null },
    property: 'opacity', before: '1', requested: '0.7', observed: '0.7', restore: 'unique',
  }]
  const h = await createHarness({ journal, pendingEdits: true,
    sourceApplyStatus: { status: 'idle', supported: true, snapshots: [] } })
  try {
    await h.app.evaluate(() => {
      const bridge = window.phaseABridge
      window.phaseABridge = message => {
        if (message.type !== 'applyToSource') return bridge(message)
        window.__journal = []
        window.__revision++
        return { status: 'applied', appliedIds: ['off-page'], snapshots: [] }
      }
    })
    await h.open()
    await h.showEdits()
    await h.host.locator('#apply-source').click()
    const note = h.host.locator('#source-apply-status[data-error]')
    await note.waitFor()
    assert.match(await note.innerText(), /Source updated/)
    assert.deepEqual(await h.operations(), [])
  } finally { await h.close() }
})

test('a reused button with identical props refuses the previous call site and edits the refreshed one on retry', async t => {
  const file = 'src/pages/Checkout.tsx'
  const source = `import { Button } from '../components/ui/button'
export function Checkout({ shipping }) {
  return shipping
    ? <Button emphasized={false}>Shipping</Button>
    : <Button emphasized={false}>Billing</Button>
}`
  const shipping = locateLineCol(source, '<Button emphasized={false}>Shipping')
  const billing = locateLineCol(source, '<Button emphasized={false}>Billing')
  const ws = await makeWorkspace({
    [file]: source,
    'src/components/ui/button.tsx': `export function Button({ emphasized }: { emphasized?: boolean }) {
      return <button className={emphasized ? 'font-bold' : ''}/>
    }`,
  })
  t.after(ws.cleanup)
  const h = await createHarness({ sourceApplyStatus: { status: 'idle', supported: true, snapshots: [] } })
  t.after(h.close)
  const writes = []
  await h.page.exposeFunction('checkoutPropRequest', ({ type, request }) => {
    if (type === 'inspectComponentCallSite') return inspectComponentCallSite(ws.repoRoot, request)
    writes.push(request.line)
    return applyComponentPropEdit(ws.repoRoot, request, ws)
  })
  await h.app.evaluate(({ file, line, column }) => {
    const root = { tag: 3, stateNode: {} }
    root.stateNode.current = root
    const component = {
      tag: 0, type: function Button() {}, return: root,
      _debugSource: { fileName: file, lineNumber: line, columnNumber: column },
      memoizedProps: { emphasized: false },
    }
    document.querySelector('#other').__reactFiber$test = { tag: 5, return: component }
    const bridge = window.phaseABridge
    window.phaseABridge = message => ['inspectComponentCallSite', 'applyComponentProp'].includes(message.type)
      ? window.checkoutPropRequest(message) : bridge(message)
  }, { file, ...shipping })

  await h.open()
  await h.select('#other')
  const toggle = h.host.getByRole('switch', { name: 'Emphasized' })
  await h.host.getByText(file + ':' + shipping.line, { exact: true }).waitFor()
  const button = h.app.locator('#other')
  await button.evaluate((node, line) => { node.__reactFiber$test.return._debugSource.lineNumber = line }, billing.line)
  await toggle.click()
  await h.settled()
  assert.deepEqual(writes, [])
  assert.equal(await readFile(join(ws.repoRoot, file), 'utf8'), source)

  await h.host.getByText(file + ':' + billing.line, { exact: true }).waitFor()
  await toggle.click()
  await h.settled()
  assert.deepEqual(writes, [billing.line])
  assert.equal(await readFile(join(ws.repoRoot, file), 'utf8'), source.replace('emphasized={false}>Billing', 'emphasized={true}>Billing'))

  await button.evaluate(node => { delete node.__reactFiber$test })
  await toggle.click()
  await toggle.waitFor({ state: 'detached' })
  assert.deepEqual(writes, [billing.line])
})

test('a visibly rendered text prop edits source on Enter, ignores Escape, survives clearing, and restores a refused value', async t => {
  const file = 'src/pages/Promo.tsx'
  const source = `import { Banner } from '../components/Banner'
export function Promo() {
  return <Banner title="Other target" color="error" sx={{ bgcolor: 'grey.800' }} trackingCode="abc" />
}`
  const site = locateLineCol(source, '<Banner')
  const ws = await makeWorkspace({
    [file]: source,
    'src/components/Banner.tsx': `export function Banner({ title, color, trackingCode }: { title?: string, color?: 'primary' | 'error', trackingCode?: string, sx?: any }) {
      return <button data-code={trackingCode} data-color={color}>{title}</button>
    }`,
  })
  t.after(ws.cleanup)
  const h = await createHarness({ sourceApplyStatus: { status: 'idle', supported: true, snapshots: [] } })
  t.after(h.close)
  const snapshots = []
  await h.page.exposeFunction('promoPropRequest', async ({ type, request }) => {
    if (type === 'inspectComponentCallSite') return inspectComponentCallSite(ws.repoRoot, request)
    const result = await applyComponentPropEdit(ws.repoRoot, request, ws)
    if (result.snapshotId) snapshots.push(result.snapshotId)
    return result
  })
  await h.app.evaluate(({ file, line, column }) => {
    const root = { tag: 3, stateNode: {} }
    root.stateNode.current = root
    const props = { title: 'Other target', trackingCode: 'abc' }
    const component = { tag: 0, type: function Banner() {}, return: root, memoizedProps: props,
      _debugSource: { fileName: file, lineNumber: line, columnNumber: column } }
    document.querySelector('#other').__reactFiber$test = { tag: 5, return: component }
    const bridge = window.phaseABridge
    window.phaseABridge = async message => {
      if (!['inspectComponentCallSite', 'applyComponentProp'].includes(message.type)) return bridge(message)
      // A refusal from the helper, then a Fast Refresh that hands the component its saved prop.
      if (message.type === 'applyComponentProp' && window.refuseNext) {
        window.refuseNext = false
        return { ok: false, applied: false, reason: 'stale-file-version' }
      }
      const result = await window.promoPropRequest(message)
      if (result.applied) props[message.request.prop] = message.request.requested
      return result
    }
  }, { file, ...site })
  const read = () => readFile(join(ws.repoRoot, file), 'utf8')
  const commit = async value => {
    await title.fill(value)
    await title.press('Enter')
    await h.settled()
  }

  await h.open()
  await h.select('#other')
  const title = h.host.getByRole('textbox', { name: 'Title', exact: true })
  await title.waitFor()
  const colorInfo = h.host.getByRole('button', { name: 'About color style override', exact: true })
  await colorInfo.waitFor()
  assert.match(await colorInfo.getAttribute('aria-description'), /Fixed fill \(grey\.800\)/)
  assert.equal(await title.inputValue(), 'Other target')
  assert.equal(await h.host.getByText('Tracking code').count(), 0, 'an authored string the page does not show gets no row')

  await title.fill('Draft')
  await title.press('Escape')
  await h.settled()
  assert.equal(await title.inputValue(), 'Other target')
  assert.equal(await read(), source, 'Escape writes nothing')

  await commit('Pay now')
  assert.equal(snapshots.length, 1, 'Enter commits once')
  assert.equal(await read(), source.replace('title="Other target"', 'title="Pay now"'))
  assert.equal(await title.inputValue(), 'Pay now', 'the row stays after the page text no longer matches')

  await h.app.evaluate(() => { window.refuseNext = true })
  await commit('Refused')
  assert.match(await h.host.locator('#status[data-error]').innerText(), /file changed/i)
  assert.equal(await title.inputValue(), 'Pay now', 'a refused save restores the source value')
  assert.equal(snapshots.length, 1)

  await commit('')
  assert.equal(await read(), source.replace('title="Other target"', 'title=""'), 'clearing writes an explicit empty string')
  assert.equal(await title.inputValue(), '')
  assert.equal(await title.isEditable(), true, 'a cleared prop stays editable')

  for (const id of snapshots.reverse()) await popAndRestoreSnapshot(ws.stateDir, ws.bindingId, ws.repoRoot, id)
  assert.equal(await read(), source, 'Undo restores the file byte for byte')
})

test('Save now clicked during an in-flight edit under manual save queues and runs once settled', async () => {
  const journal = [{
    id: 'seed-0', route: '/', target: { tag: 'div', id: 'seed-target-0', slot: null },
    property: 'opacity', before: '1', observed: '0.9', requested: '0.9', restore: 'unique',
  }]
  const h = await createHarness({ journal, pendingEdits: true, holdSave: 1,
    sourceApplyStatus: { status: 'idle', supported: true, autoSave: false, snapshots: [] } })
  try {
    await h.open()
    await h.app.evaluate(() => {
      const bridge = window.phaseABridge
      window.sourceWrites = []
      window.phaseABridge = message => {
        if (message.type === 'applyToSource') {
          window.sourceWrites.push(message.editIds)
          window.__journal = []
          window.__revision++
          return { status: 'applied', appliedIds: message.editIds, snapshots: [] }
        }
        return bridge(message)
      }
    })
    await h.select()
    await h.enter('Corner radius', 12)
    await h.app.waitForFunction(() => typeof window.__releaseSave === 'function')
    await h.showEdits()
    await h.host.locator('#apply-source').click()
    assert.deepEqual(await h.app.evaluate(() => window.sourceWrites), [])
    await h.app.evaluate(() => window.__releaseSave())
    await h.settled()
    await h.app.waitForFunction(() => window.sourceWrites.length === 1)
    assert.equal(await h.app.evaluate(() => window.sourceWrites.length), 1)
  } finally { await h.close() }
})
