import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

// A Radix/Base UI-style select: a transparent full-viewport shield, a listbox that
// closes on window blur, focus loss, outside press, or Escape, and fresh options on each open.
const selectMenu = `<p id="whitespace" style="margin-top:24px">Hide whitespace changes</p>
<button id="trigger">Diff view</button>
<script>
  let parts = []
  function close() {
    const closing = parts
    parts = []
    for (const part of closing) part.remove()
    window.removeEventListener('blur', close)
    document.removeEventListener('keydown', escape)
  }
  function escape(event) { if (event.key === 'Escape') close() }
  document.querySelector('#trigger').addEventListener('click', () => {
    const shield = document.createElement('div')
    shield.id = 'shield'
    shield.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0)'
    shield.addEventListener('pointerdown', close)
    const list = document.createElement('div')
    list.id = 'menu'
    list.tabIndex = -1
    list.setAttribute('role', 'listbox')
    list.style.cssText = 'position:fixed;top:400px;left:40px;width:160px;padding:6px;background:#fff;border:1px solid #888'
    for (const name of ['Unified', 'Split']) {
      const option = document.createElement('div')
      option.setAttribute('role', 'option')
      option.textContent = name
      option.style.padding = '4px 8px'
      list.append(option)
    }
    list.addEventListener('focusout', event => { if (!event.relatedTarget) close() })
    parts = [shield, list]
    document.body.append(shield, list)
    list.focus()
    window.addEventListener('blur', close)
    document.addEventListener('keydown', escape)
  })
</script>`

const commandClick = async (h, selector, inset = 6) => {
  const box = await h.app.locator(selector).boundingBox()
  await h.page.keyboard.down('Meta')
  await h.page.mouse.click(box.x + inset, box.y + inset)
  await h.page.keyboard.up('Meta')
}

test('Canvas edits an open select option, keeps the menu open, and looks through its click shield', async () => {
  const h = await createHarness({ canvas: true, dock: true, flowPages: { '/': { body: selectMenu } } })
  try {
    const menu = h.app.locator('#menu')
    const option = '#menu [role=option]:first-child'
    const outline = h.app.locator('#localhost-inspector-outlines #outline')
    const unavailable = h.host.getByText('Editing inside an open overlay is unavailable.')
    await h.open()
    await h.app.locator('#trigger').click()
    await menu.waitFor()

    await commandClick(h, option)
    assert.deepEqual(await outline.boundingBox(), await h.app.locator(option).boundingBox())
    assert.equal(await unavailable.count(), 0)

    // Typing in the separate panel blurs the app frame without closing the menu.
    await h.enter('Corner radius', 6); await h.settled()
    assert.equal(await menu.count(), 1)
    assert.equal(await h.css('border-top-left-radius', option), '6px')
    assert.equal((await h.operations()).length, 1)
    await h.previewAction('Undo last preview'); await h.settled()
    assert.equal(await menu.count(), 1)
    assert.equal(await h.css('border-top-left-radius', option), '0px')
    assert.equal((await h.operations()).length, 0)

    // Unkeyed options remount fresh after close+reopen; Undo still cleanly clears the saved entry.
    await h.enter('Corner radius', 6); await h.settled()
    assert.equal((await h.operations()).length, 1)
    await h.app.locator('#menu').focus()
    await h.page.keyboard.press('Escape')
    assert.equal(await menu.count(), 0)
    await h.previewAction('Undo last preview'); await h.settled()
    assert.equal((await h.operations()).length, 0)
    await h.app.locator('#trigger').click()
    await menu.waitFor()
    await commandClick(h, option)

    // Command-clicking a menu container still selects it, not whatever is behind it.
    await commandClick(h, '#menu', 3)
    assert.deepEqual(await outline.boundingBox(), await menu.boundingBox())

    // The shield sits above the label; Command-click selects the label, not the full-viewport shield.
    await commandClick(h, '#whitespace')
    assert.deepEqual(await outline.boundingBox(), await h.app.locator('#whitespace').boundingBox())

    // Escape and an ordinary outside press still dismiss the menu, including while an option is selected.
    await h.app.locator('#menu').focus()
    await h.page.keyboard.press('Escape')
    assert.equal(await menu.count(), 0)
    await h.app.locator('#trigger').click()
    await menu.waitFor()
    await commandClick(h, option)
    const label = await h.app.locator('#whitespace').boundingBox()
    await h.page.mouse.click(label.x + 6, label.y + 6)
    assert.equal(await menu.count(), 0)
  } finally { await h.close() }
})

test('the standalone extension still refuses edits inside an open listbox', async () => {
  const h = await createHarness({ flowPages: { '/': { body: selectMenu } } })
  try {
    await h.open()
    await h.app.locator('#trigger').click()
    await h.select('#menu [role=option]:first-child')
    await h.host.getByText('Editing inside an open overlay is unavailable.').waitFor()
  } finally { await h.close() }
})


test('focus-only menus still close on an ordinary app click, and transparent layout wrappers stay selectable', async () => {
  const body = `<div id="wrapper" style="position:fixed;inset:0;background:transparent">
    <p id="blank" style="margin:24px">Outside area</p>
    <button id="open-focus-menu">Open</button>
  </div>
  <script>
    document.querySelector('#open-focus-menu').addEventListener('click', () => {
      const list = document.createElement('div')
      list.id = 'focus-menu'
      list.tabIndex = -1
      list.setAttribute('role', 'listbox')
      list.style.cssText = 'position:fixed;top:300px;left:40px;width:140px;padding:6px;background:#fff;border:1px solid #888'
      const opt = document.createElement('div')
      opt.setAttribute('role', 'option')
      opt.textContent = 'Compact'
      list.append(opt)
      list.addEventListener('focusout', event => { if (!event.relatedTarget) list.remove() })
      document.body.append(list)
      list.focus()
    })
  </script>`
  const h = await createHarness({ canvas: true, dock: true, flowPages: { '/': { body } } })
  try {
    await h.open()
    // Transparent full-viewport wrapper with children is NOT treated as an empty click shield.
    const wrapperBox = await h.app.locator('#wrapper').boundingBox()
    await h.page.keyboard.down('Meta')
    await h.page.mouse.click(wrapperBox.x + wrapperBox.width - 20, wrapperBox.y + wrapperBox.height - 20)
    await h.page.keyboard.up('Meta')
    assert.deepEqual(await h.app.locator('#localhost-inspector-outlines #outline').boundingBox(), wrapperBox)

    // A focus-only menu (no click shield) still closes on an ordinary app click while an option is selected.
    await h.app.locator('#open-focus-menu').click()
    const menu = h.app.locator('#focus-menu')
    await menu.waitFor()
    await commandClick(h, '#focus-menu [role=option]')
    const blank = await h.app.locator('#blank').boundingBox()
    await h.page.mouse.click(blank.x + 6, blank.y + 6)
    assert.equal(await menu.count(), 0)
  } finally { await h.close() }
})
