import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

async function workspace(t, options = {}) {
  const harness = await createHarness({ canvas: true, dock: true, ...options })
  t.after(() => harness.close())
  return harness
}

test('hidden feedback builds no groups and switching tabs releases stale messages', async t => {
  const { page } = await workspace(t)
  const counts = await page.evaluate(async () => {
    const { createFeedbackRail } = await import('./variant-review-feedback.mjs')
    const dock = document.createElement('div'), host = document.createElement('div')
    dock.append(host)
    document.body.append(dock)
    const rail = createFeedbackRail(dock, {})
    rail.setEntries(Array.from({ length: 500 }, (_, i) => ({
      id: 'entry-' + i, label: 'Entry ' + i, comments: [{ id: 'comment-' + i, body: 'Which?' }], marks: [],
    })))
    const count = () => host.querySelectorAll('.vr-fb-group').length
    const hidden = count()
    dock.dataset.inspectorOpen = ''
    function tab(name) {
      host.dataset.inspectorTab = name
      host.dispatchEvent(new CustomEvent('inspector-tab-change', { detail: { tab: name } }))
      return count()
    }
    return [hidden, tab('feedback'), tab('design'), tab('feedback')]
  })
  assert.deepEqual(counts, [0, 500, 0, 500])
})

test('only marked mounted frames observe and measure bounds', async t => {
  const { page } = await workspace(t)
  const result = await page.evaluate(async () => {
    const { createCanvasScreenMarks } = await import('./canvas-screen-marks.mjs')
    const map = document.createElement('div')
    document.body.append(map)
    const frames = new Map(), marks = new Map()
    for (const id of ['a', 'b']) {
      const element = document.createElement('section')
      element.dataset.variant = id
      element.className = 'linked-frame'
      map.append(element)
      frames.set(id, { element })
    }
    const NativeObserver = window.ResizeObserver
    const width = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth')
    let active = 0, reads = 0, scans = 0
    window.ResizeObserver = class extends NativeObserver {
      observe(node) { active++; super.observe(node) }
      disconnect() { active--; super.disconnect() }
    }
    Object.defineProperty(Element.prototype, 'clientWidth', { ...width, get() { reads++; return width.get.call(this) } })
    map.querySelector = () => { scans++; return null }
    try {
      const screen = createCanvasScreenMarks({ map, store: { marksOf: id => marks.get(id) ?? [], variant: () => null }, getActiveMarkId: () => null })
      frames.set('offscreen', { frame: null })
      screen.syncFrames(frames)
      const empty = [active, reads, scans]
      marks.set('b', [{ id: 'm', rect: [0, 0, 0.2, 0.2] }])
      screen.renderVariant('b')
      const marked = [active, map.querySelectorAll('[data-mark-id="m"]').length]
      marks.delete('b')
      screen.renderVariant('b')
      const removed = active
      marks.set('a', [{ id: 'm', rect: [0, 0, 0.2, 0.2] }])
      screen.renderAll()
      frames.get('a').element.remove()
      await Promise.resolve()
      return { empty, marked, removed, afterUnmount: active }
    } finally {
      Object.defineProperty(Element.prototype, 'clientWidth', width)
      window.ResizeObserver = NativeObserver
      map.remove()
    }
  })
  assert.deepEqual(result, { empty: [0, 0, 0], marked: [1, 1], removed: 0, afterUnmount: 0 })
})

test('a mark refresh keeps an in-progress text annotation focused', async t => {
  const { page } = await workspace(t)
  const result = await page.evaluate(async () => {
    const { createMarkOverlay } = await import('./variant-review-marks.mjs')
    const preview = document.createElement('div')
    Object.assign(preview.style, { position: 'fixed', inset: '0', width: '400px', height: '300px' })
    document.body.append(preview)
    const saves = []
    const overlay = createMarkOverlay(preview, 'test', { editable: true, getActiveTool: () => 'text',
      getActiveMarkId: () => null, getMarks: () => [], onSaveMark: (_, mark) => saves.push(mark.note) })
    overlay.beginDrag(new PointerEvent('pointerdown', { clientX: 20, clientY: 20 }))
    const input = preview.querySelector('.vr-text-input')
    input.value = 'Draft'
    overlay.render()
    const retained = document.activeElement === input
    input.value = 'Finished note'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }))
    overlay.destroy()
    preview.remove()
    return { retained, saves }
  })
  assert.deepEqual(result, { retained: true, saves: ['Finished note'] })
})

test('indexed find cycles matches and restores keyboard focus', async t => {
  const { page } = await workspace(t)
  // Use the production module with its own keyboard scope. The workspace's
  // legacy Find listener belongs to the integration lane.
  await page.goto(new URL('frame-1.png', page.url()).href)
  await page.evaluate(async () => {
    const { createCanvasFind } = await import('./canvas-find.mjs')
    const trigger = document.createElement('button')
    trigger.id = 'find-trigger'
    document.body.append(trigger)
    trigger.focus()
    const editor = document.createElement('input')
    editor.id = 'editor'
    document.body.append(editor)
    window.jumps = []
    createCanvasFind({ container: document.body, getItems: () => [
      { id: 'a', label: 'Inbox first' }, { id: 'b', label: 'Draft' }, { id: 'c', label: 'Inbox last' },
    ], focusItem: item => window.jumps.push(item.id), isEditorFocused: () => document.activeElement === editor })
  })
  const passedThrough = await page.locator('#editor').evaluate(editor => {
    editor.focus()
    return editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', metaKey: true, bubbles: true, cancelable: true }))
  })
  assert.equal(passedThrough, true)
  assert.equal(await page.getByRole('searchbox').count(), 0)
  await page.locator('#find-trigger').focus()
  await page.keyboard.press('Control+f')
  const field = page.getByRole('searchbox', { name: 'Find in canvas' })
  await field.fill('inbox', { timeout: 2000 })
  await field.press('Enter')
  await field.press('Shift+Meta+g')
  assert.deepEqual(await page.evaluate(() => window.jumps), ['a', 'c', 'a'])
  assert.match(await page.getByRole('status').filter({ hasText: '1 of 2' }).textContent(), /1 of 2/)
  assert.equal(await page.locator('[data-read-all-sections]').count(), 0)
  await field.press('Escape')
  assert.equal(await page.evaluate(() => document.activeElement.id), 'find-trigger')
})

test('Layers bounds the mounted tree and navigates to the last app row', async t => {
  const body = Array.from({ length: 240 }, (_, i) => '<button>Item ' + i + '</button>').join('')
  const h = await workspace(t, { flowPages: { '/': { body } } })
  await h.open()
  const tree = h.page.getByRole('tree', { name: 'Layers' })
  const rows = tree.getByRole('treeitem')
  await rows.first().waitFor()
  assert.ok(await rows.count() <= 60)
  await rows.first().press('End')
  const last = tree.getByRole('treeitem', { name: 'Item 239', exact: true })
  assert.equal(await last.evaluate(node => node === node.getRootNode().activeElement), true)
  await last.press('Enter')
  await tree.getByRole('treeitem', { name: 'Item 239', selected: true }).waitFor()
  assert.ok(await rows.count() <= 60)
})

test('a 3,000-row outline skips closed renders and reveals a distant hovered row', async t => {
  const { page } = await workspace(t)
  const result = await page.evaluate(async () => {
    const { createWorkspaceLayers } = await import('./workspace-layers.mjs')
    const items = Array.from({ length: 3000 }, (_, i) => ({ kind: 'frame', key: 'v' + i, label: 'Layer ' + i, children: [] }))
    const pane = document.createElement('div')
    Object.assign(pane.style, { height: '800px', overflow: 'auto' })
    const host = document.createElement('div')
    document.body.append(host)
    host.attachShadow({ mode: 'open' }).append(pane)
    pane.hidden = true
    let reads = 0
    const layers = createWorkspaceLayers({ getDocument: () => null, getOutline() { reads++; return { items } } })
    layers.render(pane)
    const closed = [reads, pane.childElementCount]
    pane.hidden = false
    const start = performance.now()
    layers.render(pane)
    const elapsed = performance.now() - start
    const before = pane.querySelectorAll('[role=treeitem]').length
    layers.setHovered('v2980')
    const hovered = pane.querySelector('[data-hovered]')?.getAttribute('aria-label')
    const after = pane.querySelectorAll('[role=treeitem]').length
    layers.render(null)
    return { closed, before, after, hovered, elapsed }
  })
  t.diagnostic('3,000-row outline first render: ' + result.elapsed.toFixed(1) + ' ms')
  assert.deepEqual(result.closed, [0, 0])
  assert.ok(result.before > 0 && result.before <= 60)
  assert.ok(result.after > 0 && result.after <= 60)
  assert.equal(result.hovered, 'Layer 2980')
})

test('review grid releases distant cards and mounts the last match on demand', async t => {
  const { page } = await workspace(t)
  const counts = await page.evaluate(async () => {
    const { createVariantReview } = await import('./variant-review.mjs')
    const viewport = document.createElement('div')
    document.body.append(viewport)
    const dock = document.createElement('div')
    const review = createVariantReview(viewport, new Map([['f', { label: 'Flow' }]]), { dock })
    Object.assign(review.element.style, { position: 'fixed', inset: '0', height: '500px', overflow: 'auto' })
    const items = Array.from({ length: 1000 }, (_, i) => ({ id: 'card-' + i, label: 'Card ' + i, anchor: 'f', section: 'Review' }))
    review.update([...items, { id: 'other', anchor: 'f', label: 'Other', section: 'Other section' }])
    const key = JSON.stringify(['f', 'Review'])
    const loaded = []
    review.store.ensureSectionLoaded = section => { loaded.push(section) }
    review.select(key)
    review.show(true)
    await Promise.resolve()
    const count = () => review.element.querySelectorAll('.variant-review-card').length
    const initial = count()
    review.element.scrollTop = review.element.scrollHeight
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const bottom = [count(), Boolean(review.element.querySelector('[data-variant-id="card-999"]'))]
    review.focusVariant('card-119', { scrollCard: true, log: false })
    const active = review.element.querySelector('[data-focused]')
    active.focus()
    active.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    const end = document.activeElement.dataset.variantId
    review.element.querySelector('[data-variant-id="card-998"]').click()
    const clicked = review.element.querySelector('[data-focused]')?.dataset.variantId
    return { initial, bottom, focused: active.dataset.variantId, end, clicked, loaded,
      filtered: !review.element.querySelector('[data-review-section*="Other section"]') }
  })
  assert.ok(counts.initial > 0 && counts.initial <= 60)
  assert.ok(counts.bottom[0] > 0 && counts.bottom[0] <= 60)
  assert.equal(counts.bottom[1], true)
  assert.equal(counts.focused, 'card-119')
  assert.equal(counts.end, 'card-999')
  assert.equal(counts.clicked, 'card-998')
  assert.equal(counts.filtered, true)
  assert.deepEqual(counts.loaded, [JSON.stringify(['f', 'Review'])])
})

test('nested directions share their owning review request and refresh once for a new member', async t => {
  const { page } = await workspace(t)
  const requests = []
  const key = anchor => JSON.stringify([anchor, 'Review'])
  const mark = { id: 'pin', rect: [0.1, 0.1, 0.2, 0.2] }
  const rows = new Map([[key('a'), [
    { id: 'one', marks: [mark] }, { id: 'two', comments: [{ id: 'comment', body: 'Question' }] },
  ]], [key('b'), [{ id: 'other' }]]])
  await page.route('**/review-context*', route => {
    const section = new URL(route.request().url()).searchParams.get('section')
    requests.push(section)
    return route.fulfill({ json: { ok: true, value: { variants: rows.get(section) ?? [] } } })
  })
  await page.evaluate(async () => {
    const { createCanvasScreenMarks } = await import('./canvas-screen-marks.mjs')
    const { createReviewStore } = await import('./variant-review-store.mjs')
    const { mountVariantSections } = await import('./variant-sections.mjs')
    const map = document.createElement('div')
    map.id = 'membership-test'
    document.body.append(map)
    const store = createReviewStore()
    const screen = createCanvasScreenMarks({ map, store, getActiveMarkId: () => null })
    const items = []
    const frames = new Map()
    window.addDirection = (id, anchor, direction) => {
      items.push({ id, anchor, section: 'Review', sectionPath: [direction] })
    }
    window.syncDirections = () => {
      mountVariantSections(map, items, new Map([['a', {}], ['b', {}]]), (parent, item) => {
        if (frames.has(item.id)) return frames.get(item.id)
        const element = document.createElement('section')
        element.className = 'linked-frame'
        element.dataset.variant = item.id
        element.innerHTML = '<header class="frame-caption"><h2>Direction</h2></header>'
        parent.append(element)
        frames.set(item.id, { element })
        return frames.get(item.id)
      })
      screen.syncFrames(frames)
    }
    window.addDirection('one', 'a', 'Left')
    window.addDirection('two', 'a', 'Right')
    window.addDirection('other', 'b', 'Left')
    window.syncDirections()
    window.syncDirections()
  })
  const card = id => page.locator('#membership-test .linked-frame[data-variant="' + id + '"]')
  await card('one').locator('[data-mark-id="pin"]').first().waitFor({ state: 'attached' })
  await card('two').getByLabel('1 page comment').waitFor({ state: 'attached' })
  assert.equal(await card('one').evaluate(el => el.parentNode.dataset.sectionKey), 'section:["a","Review","Left"]')
  assert.equal(await card('other').locator('[data-mark-id],.vr-page-comment-badge').count(), 0)
  assert.deepEqual(requests.toSorted(), [key('a'), key('b')])
  rows.get(key('a')).push({ id: 'new-step', comments: [{ id: 'followup', body: 'New feedback' }] })
  await page.evaluate(() => {
    window.addDirection('new-step', 'a', 'Right')
    window.syncDirections()
    window.syncDirections()
  })
  await card('new-step').getByLabel('1 page comment').waitFor({ state: 'attached' })
  assert.deepEqual(requests.toSorted(), [key('a'), key('a'), key('b')])
})
