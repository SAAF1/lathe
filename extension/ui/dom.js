(() => {
  const ui = window.LocalhostInspector ||= {}
  // Chrome isolates extension and page JavaScript. Event targets preserve node
  // identity across that boundary, including for identical text on one page.
  ui.dispatchNodeList = (target, type, nodes) => {
    const doc = target.ownerDocument ?? target
    const send = () => {
      for (const node of nodes) node.dispatchEvent(new Event(type + '-node', { bubbles: true, composed: true }))
    }
    doc.addEventListener(type + '-read', send)
    try { return !target.dispatchEvent(new Event(type, { bubbles: true, composed: true, cancelable: true })) }
    finally { doc.removeEventListener(type + '-read', send) }
  }
  ui.readNodeList = event => {
    const doc = event.currentTarget
    const nodes = new Set()
    const collect = item => {
      const node = item.composedPath()[0]
      if (node?.nodeType === 1 && node.ownerDocument === doc && node.isConnected) nodes.add(node)
    }
    doc.addEventListener(event.type + '-node', collect, true)
    try { doc.dispatchEvent(new Event(event.type + '-read')) }
    finally { doc.removeEventListener(event.type + '-node', collect, true) }
    return [...nodes]
  }

  ui.element = (tag, className = '', text) => {
    const element = document.createElement(tag)
    element.className = className
    if (text !== undefined) element.textContent = text
    return element
  }
  ui.selectTrigger = label => {
    const trigger = ui.element('button', 'li-select')
    trigger.type = 'button'
    trigger.setAttribute('aria-label', label)
    trigger.append(ui.element('span'), ui.icon('chevronDown'))
    return trigger
  }
  ui.inspectorTabs = (id, label, entries) => {
    const element = ui.element('div', 'li-inspector-tabs')
    element.id = id
    element.setAttribute('role', 'tablist')
    element.setAttribute('aria-label', label)
    const buttons = entries.map(([id, label, target]) => {
      const tab = ui.element('button', '', label)
      tab.id = id
      tab.type = 'button'
      tab.setAttribute('role', 'tab')
      tab.setAttribute('aria-controls', typeof target === 'string' ? target : target.id)
      if (typeof target !== 'string' && 'ariaControlsElements' in tab) tab.ariaControlsElements = [target]
      element.append(tab)
      return tab
    })
    element.addEventListener('keydown', event => {
      const visible = buttons.filter(tab => !tab.hidden)
      const index = visible.indexOf(event.target)
      if (index === -1 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? visible.length - 1 :
        (index + (event.key === 'ArrowLeft' ? -1 : 1) + visible.length) % visible.length
      visible[next].click()
      visible[next].focus()
    })
    return { element, buttons }
  }
  ui.isHtmlElement = (node, doc = document) => Boolean(
    node && node.nodeType === 1 && node.ownerDocument === doc && node.namespaceURI === 'http://www.w3.org/1999/xhtml',
  )
  ui.isSvgElement = (node, doc = document) => Boolean(
    node && node.nodeType === 1 && node.ownerDocument === doc && node.namespaceURI === 'http://www.w3.org/2000/svg',
  )
  // Open menus often add an empty transparent full-viewport shield to catch outside presses.
  // Command-click looks through only that bare shield while an overlay is open, never a layout wrapper or dialog.
  const overlaySelector = 'dialog[open], [role=dialog], [role=alertdialog], [role=menu], [role=listbox], :popover-open'
  const transparent = color => /^transparent$|^rgba\(.*,\s*0\)$|\/\s*0\)$/.test(color)
  ui.isClickCatcher = (node, doc = document) => {
    if (!ui.isHtmlElement(node, doc) || node === doc.body || node === doc.documentElement) return false
    if (node.childElementCount > 0 || node.matches('dialog, [role=dialog], [role=alertdialog], [role=menu], [role=listbox]')) return false
    if (!doc.querySelector(overlaySelector)) return false
    const view = doc.defaultView
    const box = node.getBoundingClientRect()
    if (box.width < view.innerWidth * .8 || box.height < view.innerHeight * .8) return false
    const style = view.getComputedStyle(node)
    if (style.position !== 'fixed' && style.position !== 'absolute') return false
    if (!transparent(style.backgroundColor) || style.backgroundImage !== 'none' || style.boxShadow !== 'none') return false
    if (['Top', 'Right', 'Bottom', 'Left'].some(side => parseFloat(style['border' + side + 'Width']) > 0 &&
      style['border' + side + 'Style'] !== 'none' && !transparent(style['border' + side + 'Color']))) return false
    return style.opacity === '0' || ![...node.childNodes].some(child => child.nodeType === 3 && child.data.trim())
  }
  ui.pointedElement = (doc, { x, y }, host) => {
    let node = doc.elementsFromPoint(x, y).find(candidate => candidate === host || !ui.isClickCatcher(candidate, doc)) ?? null
    if (node === host) return null
    while (node?.shadowRoot) {
      const inner = node.shadowRoot.elementFromPoint(x, y)
      if (!inner || inner === node) break
      node = inner
    }
    if (ui.isSvgElement(node, doc)) {
      while (node.ownerSVGElement) node = node.ownerSVGElement
      return node
    }
    if (!ui.isHtmlElement(node, doc)) return null
    // Decorative icons often pass pointer events through to their control.
    const icons = node.querySelectorAll(node.matches('button,a,label,[role="button"]') ? 'svg' : ':scope > svg')
    for (let i = icons.length - 1; i >= 0; i--) {
      const icon = icons[i]
      if (icon.ownerSVGElement) continue
      const box = icon.getBoundingClientRect()
      if (x < box.left || x >= box.right || y < box.top || y >= box.bottom) continue
      const style = doc.defaultView.getComputedStyle(icon)
      if (style.pointerEvents === 'none' && style.visibility === 'visible') return icon
    }
    return node
  }
  ui.inspectedLabel = node => node?.getAttribute('aria-label') ||
    (node?.matches('a, button, label, h1, h2, h3, h4, h5, h6') ? (node.innerText ?? node.textContent).trim() : '')
  ui.sidebarDisclosure = (label, className, open = false) => {
    const group = ui.element('details', 'li-sidebar-disclosure ' + className)
    group.open = open
    const summary = ui.element('summary', '', label)
    summary.prepend(ui.icon('chevronRight'))
    group.append(summary)
    return group
  }
  ui.caption = (text, small = false) => ui.element('span', small ? 'li-caption li-bound-caption' : 'li-caption', text)
  ui.row = (...children) => {
    const row = ui.element('div', 'li-row')
    row.append(...children.filter(Boolean))
    return row
  }
  ui.stack = (caption, control, small = false) => {
    const stack = ui.element('div', 'li-stack')
    stack.append(ui.caption(caption, small), control)
    return stack
  }
  ui.section = (title, ...children) => {
    const section = ui.element('section', 'li-section')
    section.dataset.inspectorSection = title
    const heading = ui.element('h2', '', title)
    const body = ui.element('div', 'li-body')
    body.append(...children.filter(Boolean))
    section.append(heading, body)
    return section
  }
  ui.action = (label, iconName, handler, disabled = false) => {
    const button = ui.element('button', 'li-icon-button')
    button.type = 'button'
    ui.setTooltip(button, label)
    button.setAttribute('aria-label', label)
    button.disabled = disabled
    button.append(ui.icon(iconName))
    if (handler) button.onclick = handler
    return button
  }
  ui.visibilityAction = (subject, visible, onChange) => {
    const button = ui.action('Show ' + subject, visible ? 'eye' : 'eyeClosed', () => onChange(!visible))
    button.classList.add('li-visibility-action')
    button.setAttribute('aria-pressed', String(visible))
    ui.setTooltip(button, (visible ? 'Hide ' : 'Show ') + subject)
    return button
  }
  // A translucent color shows its solid RGB on the left half and the color over a checkerboard on the right.
  ui.colorSwatch = value => {
    const swatch = ui.element('span', 'li-swatch')
    swatch.style.backgroundColor = value ?? ''
    swatch.setAttribute('aria-hidden', 'true')
    if (value && ui.colorAlpha?.(value) < 1) {
      swatch.classList.add('li-swatch-alpha')
      swatch.style.setProperty('--li-swatch-paint', value)
      swatch.style.setProperty('--li-swatch-solid', ui.opaqueColor(value))
    }
    return swatch
  }
  ui.colorSwatchTrigger = (label, value, onOpen, disabled = false) => {
    const button = ui.element('button', 'li-color-swatch-trigger')
    button.type = 'button'
    button.disabled = disabled
    button.setAttribute('aria-label', label)
    button.setAttribute('aria-haspopup', 'dialog')
    button.setAttribute('aria-expanded', 'false')
    button.append(ui.colorSwatch(value))
    button.onclick = onOpen
    return button
  }
  ui.popupHeader = (title, ...actions) => {
    const header = ui.element('header', 'li-popup-header')
    const controls = ui.element('div', 'li-popup-actions')
    controls.append(...actions)
    header.append(ui.element('span', '', title), controls)
    return header
  }
})()
