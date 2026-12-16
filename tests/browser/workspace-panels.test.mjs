import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

test('filter sections on one canvas, toggle Grid lens with adjustable columns, and clear filter cleanly', async () => {
  const variants = Array.from({ length: 24 }, (_, index) => ({
    id: 'draft-' + index, label: 'Draft ' + index, route: '/', anchor: 'first',
    section: index < 4 ? 'Reports' : 'Inbox drafts',
  }))
  const h = await createHarness({ canvas: true, dock: true, flowVariants: variants,
    flowActivity: variants.map((item, index) => ({ id: item.id, created: index, respondedAt: index === 3 ? 12 : null })) })
  try {
    const { page } = h
    await page.setViewportSize({ width: 1500, height: 900 })
    await h.open()
    const grid = page.getByRole('region', { name: 'Variants', exact: true })
    const sections = page.getByRole('navigation', { name: 'Variant sections' })
    const inbox = sections.getByRole('button', { name: 'Inbox drafts', exact: true })
    const reports = sections.getByRole('button', { name: 'Reports', exact: true })
    await page.getByRole('button', { name: 'Expand flow' }).click()
    await inbox.press('Enter')
    await page.locator('body[data-variant-focus]').waitFor()
    assert.equal(await inbox.getAttribute('aria-current'), 'true')
    assert.equal(await page.getByRole('tree', { name: 'Layers' }).isVisible(), true)
    assert.deepEqual(await sections.locator('.vq-title').allTextContents(), ['Inbox drafts', 'Reports'])

    // Flip icon-only Canvas | Grid toggle to Grid lens.
    await page.getByRole('button', { name: 'Grid view', exact: true }).click()
    await grid.waitFor()
    assert.equal(await grid.locator('.variant-review-card').count(), 20)
    assert.equal(await grid.locator('iframe').count(), 0)
    const columns = page.getByRole('slider', { name: 'Grid columns' })
    await page.getByRole('button', { name: '3 columns' }).click()
    const count = () => grid.locator('.variant-review-grid').first().evaluate(node =>
      getComputedStyle(node).gridTemplateColumns.split(' ').length)
    assert.equal(await count(), 3)
    const pinned = await columns.boundingBox()
    await grid.hover()
    await grid.evaluate(node => node.addEventListener('scrollend', () => { node.dataset.testScrolled = '' }, { once: true }))
    await page.mouse.wheel(0, 350)
    await page.locator('#variant-review[data-test-scrolled]').waitFor()
    assert.ok(await grid.evaluate(node => node.scrollTop) > 0)
    assert.equal((await columns.boundingBox()).y, pinned.y)

    // Switch filter directly to Reports -> defaults to Canvas, then Grid shows Reports' 4 cards with persisted 3 columns.
    await reports.click()
    assert.equal(await reports.getAttribute('aria-current'), 'true')
    await page.getByRole('button', { name: 'Grid view', exact: true }).click()
    await grid.waitFor()
    assert.equal(await count(), 3)
    const cards = grid.locator('.variant-review-card')
    assert.deepEqual(await cards.locator('.variant-review-label').allTextContents(),
      ['Draft 3', 'Draft 2', 'Draft 1', 'Draft 0'])
    await cards.filter({ hasText: 'Draft 2' }).locator('.variant-review-preview').click()
    assert.equal(await grid.isVisible(), true)

    await page.setViewportSize({ width: 850, height: 650 })
    const reviewWidth = (await grid.boundingBox()).width
    const dock = page.locator('#localhost-inspector-dock')
    await page.getByRole('button', { name: 'Collapse Inspector' }).click()
    await sections.waitFor({ state: 'hidden' })
    assert.equal(await dock.getAttribute('data-inspector-open'), null)
    const bounds = await grid.boundingBox()
    assert.equal(bounds.width, 850)
    assert.ok(bounds.width > reviewWidth)
    const columnBounds = await columns.boundingBox()
    assert.ok(columnBounds.x + columnBounds.width <= (await page.locator('#workspace-toolbar').boundingBox()).x)
    await page.getByRole('button', { name: 'Open Inspector' }).click()
    await sections.waitFor()
    assert.equal((await grid.boundingBox()).width, reviewWidth)
    assert.equal(await reports.getAttribute('aria-current'), 'true')
    assert.equal(await cards.count(), 4)
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await grid.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => !document.body.hasAttribute('data-variant-focus'))
  } finally { await h.close() }
})

test('the variant column slider adjusts 1-3 columns and persists across canvas navigation', async () => {
  const h = await createHarness({ canvas: true, dock: true, flowVariants: [{ id: 'draft', label: 'Draft', route: '/', anchor: 'first', section: 'Drafts' }] })
  try {
    const { page } = h
    await page.setViewportSize({ width: 1500, height: 900 })
    await h.open()
    const sectionBtn = page.getByRole('navigation', { name: 'Variant sections' }).getByRole('button', { name: 'Drafts', exact: true })
    const grid = page.getByRole('region', { name: 'Variants', exact: true })
    const columns = page.getByRole('slider', { name: 'Grid columns' })
    await sectionBtn.click()
    await page.getByRole('button', { name: 'Grid view', exact: true }).click()
    await grid.waitFor()
    const layoutColumns = () => grid.locator('.variant-review-grid').evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length)
    assert.equal(await layoutColumns(), 1)
    await page.getByRole('button', { name: '3 columns' }).click()
    assert.equal(await columns.inputValue(), '3')
    assert.equal(await layoutColumns(), 3)
    await columns.focus()
    await page.keyboard.press('ArrowLeft')
    assert.equal(await columns.inputValue(), '2')
    assert.equal(await layoutColumns(), 2)
    await page.getByRole('button', { name: 'Back to localhost' }).press('Enter')
    await sectionBtn.click()
    await page.getByRole('button', { name: 'Grid view', exact: true }).click()
    assert.equal(await columns.inputValue(), '2')
    assert.equal(await layoutColumns(), 2)
    await page.getByRole('button', { name: 'Canvas view', exact: true }).click()
    await grid.waitFor({ state: 'hidden' })
    await page.locator('#map [data-focus-root] [data-variant="draft"]').waitFor()
    await page.getByRole('complementary', { name: 'Feedback' }).waitFor()
  } finally { await h.close() }
})

test('filtering defaults to Canvas, scopes Layers in both lenses, and pinches out from Grid to Canvas', async () => {
  const flowVariants = [
    ...Array.from({ length: 4 }, (_, index) => ({ id: 'ticket-' + index, label: 'Ticket ' + index,
      section: 'Swap a Linear ticket', route: '/', anchor: 'first' })),
    { id: 'report', label: 'Report draft', section: 'Reports', route: '/', anchor: 'first' },
  ]
  const h = await createHarness({ canvas: true, dock: true, flowVariants })
  try {
    const { page } = h
    await page.setViewportSize({ width: 1500, height: 900 })
    await h.open()
    const sections = page.getByRole('navigation', { name: 'Variant sections' })
    const layers = page.getByRole('tree', { name: 'Layers' })
    const split = page.getByRole('separator', { name: 'Resize Variants and Layers' })
    const open = sections.getByRole('button', { name: 'Swap a Linear ticket', exact: true })
    await split.waitFor()
    const initialHeight = Number(await split.getAttribute('aria-valuenow'))
    assert.ok(initialHeight > 0)
    const box = await split.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2, box.y + 32, { steps: 4 })
    await page.mouse.up()
    assert.equal(Number(await split.getAttribute('aria-valuenow')), initialHeight + 32)
    await split.press('ArrowUp')
    assert.equal(Number(await split.getAttribute('aria-valuenow')), initialHeight + 24)

    // Clicking section filters straight into Canvas lens with scoped Layers.
    await open.click()
    await page.locator('body[data-variant-focus]').waitFor()
    const map = page.locator('#map')
    const ticket = map.locator('.variant-section[aria-label="Swap a Linear ticket"]')
    const other = map.locator('.variant-section[aria-label="Reports"] > .variant-section-surface')
    assert.equal(await ticket.locator('[data-variant]:visible').count(), 4)
    assert.equal(await other.isVisible(), false)
    // The live screen is this filter's source screen, so the live app stays over it.
    assert.equal(await map.locator('.flow-frame[data-frame="first"]').isVisible(), true)
    const live = await page.locator('#app-preview').boundingBox()
    const source = await map.locator('.flow-frame[data-frame="first"] img').boundingBox()
    assert.ok(live && Math.abs(live.x - source.x) < 2 && Math.abs(live.y - source.y) < 2, 'the live app stays aligned over its source screen')
    assert.equal(await layers.getByRole('treeitem', { name: 'Reports', exact: true }).count(), 0)

    // Switch to Grid lens -> Layers stays scoped, pinch-out smoothly flips back to Canvas lens!
    const review = page.getByRole('region', { name: 'Variants', exact: true })
    await page.getByRole('button', { name: 'Grid view', exact: true }).click()
    await review.waitFor()
    assert.equal(await layers.getByRole('treeitem', { name: 'Reports', exact: true }).count(), 0)
    await review.dispatchEvent('wheel', { ctrlKey: true, deltaY: 4, cancelable: true })
    assert.equal(await review.isVisible(), true)
    await review.dispatchEvent('wheel', { ctrlKey: true, deltaY: 8, cancelable: true })
    await review.waitFor({ state: 'hidden' })
    assert.equal(await page.getByRole('button', { name: 'Canvas view', exact: true }).getAttribute('aria-pressed'), 'true')
    assert.equal(await ticket.locator('[data-variant]:visible').count(), 4)
    assert.equal(await other.isVisible(), false)

    // Clear filter (×) restores unfiltered whole-app canvas and full Layers.
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await page.waitForFunction(() => !document.body.hasAttribute('data-variant-focus'))
    assert.equal(await other.isVisible(), true)
  } finally { await h.close() }
})

test('the workspace Inspector action brings both panels to the advertised state', async () => {
  const h = await createHarness({ canvas: true, dock: true })
  try {
    const toggle = h.page.locator('#inspector-toggle')
    const sidebar = h.page.locator('#workspace-sidebar')
    const dock = h.page.locator('#localhost-inspector-dock')
    async function panels(left, right) {
      await sidebar.waitFor({ state: left ? 'visible' : 'hidden' })
      assert.equal(await dock.evaluate(node => node.hasAttribute('data-inspector-open')), right)
      assert.equal(await toggle.getAttribute('aria-expanded'), String(right))
      assert.equal(await toggle.getAttribute('aria-label'), right ? 'Collapse Inspector' : 'Open Inspector')
    }

    await panels(false, false)
    await toggle.click()
    await panels(true, true)
    await toggle.click()
    await panels(false, false)

    await h.app.locator('#target').click({ modifiers: ['Meta'], position: { x: 120, y: 70 } })
    await h.host.locator('#inspector-panel').waitFor()
    assert.equal(await sidebar.isVisible(), false)
    assert.equal(await dock.getAttribute('data-inspector-floating'), '')
    assert.equal(await dock.getAttribute('data-inspector-open'), null)
    assert.equal(await toggle.getAttribute('aria-label'), 'Dock Inspector')
    await toggle.click()
    await panels(true, true)
    await toggle.click()
    await panels(false, false)
    await toggle.click()
    await panels(true, true)

    // The Inspector's own close action also collapses the workspace panel.
    await dock.evaluate(node => node.firstElementChild.dispatchEvent(new Event('hide-workspace-inspector')))
    await panels(false, false)
  } finally { await h.close() }
})

test('canvas Command-click reserves tab buttons and links even before Inspector attaches', async () => {
  const h = await createHarness({ canvas: true, dock: true })
  try {
    for (const attached of [true, false]) {
      if (!attached) {
        await h.page.goto(new URL('/__inspector-flow/', h.page.url()).href)
        await h.page.getByRole('button', { name: 'Connect Inspector' }).click()
        await h.page.getByText(/click the Localhost Inspector extension to connect both panels/).waitFor()
        assert.equal(await h.page.locator('#workspace-sidebar').isVisible(), false)
        assert.equal(await h.page.locator('#localhost-inspector-dock[data-inspector-open]').count(), 0)
      }
      const app = h.page.frameLocator('#app-preview')
      await app.locator('#target').waitFor()
      await app.locator('body').evaluate(body => {
        const nav = document.createElement('nav')
        nav.style.cssText = 'position:fixed;top:0;left:0;z-index:10;background:white'
        nav.innerHTML = '<a href="/tasks" target="_blank">Tasks link</a> <button role="tab">Analytics tab</button>'
        for (const type of ['mousedown', 'click']) {
          nav.addEventListener(type, () => { body.dataset.appHandled = 'yes' })
        }
        body.prepend(nav)
      })
      await h.page.locator('#flow-toggle').click()
      for (const target of [app.getByRole('link', { name: 'Tasks link' }), app.getByRole('tab', { name: 'Analytics tab' })]) {
        await target.click({ modifiers: ['Meta'] })
        assert.equal(await app.locator('body').getAttribute('data-app-handled'), null, 'Inspector attached: ' + attached)
        assert.equal(h.page.context().pages().length, 1)
        if (attached) await h.page.locator('#localhost-inspector-dock[data-inspector-floating]').locator('#inspector-panel')
          .waitFor({ timeout: 5000 })
      }
    }
  } finally { await h.close() }
})

test('both panel controls stay reachable after the browser magnifies the canvas', async () => {
  const h = await createHarness({ canvas: true, dock: true, hasTouch: true })
  try {
    await h.page.locator('#flow-toggle').click()
    await h.page.locator('#inspector-toggle').click()
    const client = await h.page.context().newCDPSession(h.page)
    const physicalWidth = locator => locator.evaluate(node => node.getBoundingClientRect().width * visualViewport.scale)
    const controls = ['workspace-sidebar', 'localhost-inspector-dock', 'flow-toggle', 'inspector-toggle']
    const before = await Promise.all(controls.map(id => physicalWidth(h.page.locator('#' + id))))
    // Exercise native page magnification regardless of the runner's gesture settings.
    await client.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.6 })
    await h.page.waitForFunction(() => visualViewport.scale > 1.4 &&
      Math.abs(parseFloat(document.documentElement.style.getPropertyValue('--chrome-scale')) * visualViewport.scale - 1) < 0.001,
    null, { timeout: 3000 })
    const withinView = async locator => locator.evaluate(node => {
      const r = node.getBoundingClientRect(), v = visualViewport
      return v.scale > 1.4 && r.left >= v.offsetLeft - 1 && r.right <= v.offsetLeft + v.width + 1 &&
        r.top >= v.offsetTop - 1 && r.bottom <= v.offsetTop + v.height + 1
    })
    for (const [index, id] of controls.entries()) {
      const control = h.page.locator('#' + id)
      assert.ok(await withinView(control), id + ' outside magnified viewport: ' + JSON.stringify(await control.evaluate(node => ({
        bounds: node.getBoundingClientRect().toJSON(), viewport: [visualViewport.offsetLeft, visualViewport.offsetTop, visualViewport.width, visualViewport.height],
      }))))
      assert.ok(Math.abs(await physicalWidth(control) - before[index]) < 1, id + ' keeps its screen size')
    }
    await h.page.locator('#inspector-toggle').click()
    assert.ok(await withinView(h.page.locator('#inspector-toggle')))
    await h.page.locator('#inspector-toggle').click()
    await h.page.locator('#workspace-sidebar').waitFor()
  } finally { await h.close() }
})
