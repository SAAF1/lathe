// Build the text index once per opening so typing never queries canvas DOM.
export function createCanvasFind({ container = document.body, getItems, focusItem, isEditorFocused }) {
  const doc = container.ownerDocument
  const view = doc.defaultView
  const bar = doc.createElement('div')
  bar.setAttribute('role', 'search')
  bar.setAttribute('aria-label', 'Canvas')
  Object.assign(bar.style, {
    position: 'fixed', top: '12px', left: '50%', transform: 'translateX(-50%)',
    zIndex: '20', padding: '6px', borderRadius: '8px', background: 'var(--li-surface, Canvas)',
    color: 'var(--li-text, CanvasText)', boxShadow: '0 2px 8px #0003',
  })
  const input = doc.createElement('input')
  input.type = 'search'
  input.setAttribute('aria-label', 'Find in canvas')
  input.placeholder = 'Find in canvas'
  const status = doc.createElement('span')
  status.setAttribute('role', 'status')
  status.setAttribute('aria-live', 'polite')
  const button = (label, glyph, action) => {
    const node = doc.createElement('button')
    node.type = 'button'
    node.textContent = glyph
    node.setAttribute('aria-label', label)
    node.onclick = action
    return node
  }
  const previous = button('Previous match', '↑', () => move(-1))
  const next = button('Next match', '↓', () => move(1))
  bar.append(input, status, previous, next, button('Close find', '×', close))
  let index = [], matches = [], position = 0, priorFocus

  function display() {
    status.textContent = matches.length ? (position + 1) + ' of ' + matches.length : '0 matches'
    previous.disabled = next.disabled = !matches.length
    if (matches.length) {
      const typing = doc.activeElement === input
      focusItem(matches[position].item)
      if (typing) input.focus({ preventScroll: true })
    }
  }

  function search() {
    const query = input.value.trim().toLowerCase()
    matches = query ? index.filter(entry => entry.text.includes(query)) : []
    position = 0
    display()
  }

  function move(direction) {
    if (!matches.length) return
    position = (position + direction + matches.length) % matches.length
    display()
  }

  function open() {
    if (!bar.isConnected) {
      priorFocus = doc.activeElement
      while (priorFocus?.shadowRoot?.activeElement) priorFocus = priorFocus.shadowRoot.activeElement
      index = Array.from(getItems(), item => ({
        item, text: [item.label, item.id, item.section, item.route, item.note, item.text].filter(Boolean).join(' ').toLowerCase(),
      }))
      container.append(bar)
      search()
    }
    input.focus()
    input.select()
  }

  function close() {
    if (!bar.isConnected) return
    bar.remove()
    index = matches = []
    priorFocus?.focus({ preventScroll: true })
    priorFocus = null
  }

  function keydown(event) {
    if (event.isComposing || event.altKey) return
    const command = event.metaKey || event.ctrlKey
    const key = event.key.toLowerCase()
    if (!bar.contains(doc.activeElement) && isEditorFocused?.()) return
    if (command && key === 'f') open()
    else if (!bar.isConnected) return
    else if (key === 'escape') close()
    else if ((command && key === 'g') || (key === 'enter' && event.target === input)) move(event.shiftKey ? -1 : 1)
    else return
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  input.addEventListener('input', search)
  view.addEventListener('keydown', keydown, true)
  return { open, close, destroy() { close(); view.removeEventListener('keydown', keydown, true) } }
}
