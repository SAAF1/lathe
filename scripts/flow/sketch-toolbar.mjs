const settings = {
  frame: ['Frame', 'Draw frame', 'F', '<rect x="4" y="5" width="16" height="14" rx="1"/><path d="M4 9h16"/>'],
  section: ['Section', 'Draw section', 'Shift+S', '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h7a2 2 0 0 0 2-2V4"/>'],
  rectangle: ['Rectangle', 'Draw rectangle', 'R', '<rect x="4.5" y="4.5" width="15" height="15" rx="1.5"/>'],
  ellipse: ['Ellipse', 'Draw ellipse', 'O', '<ellipse cx="12" cy="12" rx="8" ry="7"/>'],
  line: ['Line', 'Draw line', 'L', '<path d="m5 19 14-14"/>'],
  arrow: ['Arrow', 'Draw arrow', 'Shift+L', '<path d="m5 19 14-14m-8 0h8v8"/>'],
  triangle: ['Triangle', 'Draw triangle', '', '<path d="m12 4 8 15H4z"/>'],
  text: ['Text', 'Add text', 'T', '<path d="M5 6h14m-7 0v13m-3 0h6"/>'],
}
const groups = [
  ['Region tools', ['frame', 'section']],
  ['Shape tools', ['rectangle', 'ellipse', 'triangle', 'line', 'arrow']],
  ['', ['text']],
]
const icon = path => '<svg viewBox="0 0 24 24" aria-hidden="true">' + path + '</svg>'
const chevron = icon('<path d="m7 10 5 5 5-5"/>')
const keys = new Map(Object.entries(settings).map(([kind, [, , key]]) => [key, kind]))
// Comment (C) attaches feedback to a screen; the shape and text tools draw on the canvas.
// Guardrail: see docs/decisions/comment-vs-design-tools.md
export const COMMENT_ICON = icon('<path d="M12 4.5c4.4 0 7.5 2.9 7.5 6.6s-3.1 6.6-7.5 6.6c-.9 0-1.8-.1-2.6-.4L5.2 19.5l1.1-3.6C5.1 14.7 4.5 13 4.5 11.1 4.5 7.4 7.6 4.5 12 4.5z"/>')
keys.set('C', 'comment')

export function createCommentButton(className) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = className
  button.dataset.tool = 'comment'
  button.innerHTML = COMMENT_ICON
  button.setAttribute('aria-label', 'Comment')
  button.setAttribute('aria-keyshortcuts', 'C')
  button.setAttribute('aria-pressed', 'false')
  button.title = 'Comment (C)'
  return button
}

export function isSketchShortcutExcluded(event) {
  // Outside the Layers shadow root, event.target is the sidebar host.
  return event.composedPath().some(node => node.isContentEditable ||
    node.matches?.('input, textarea, select, [role="textbox"], #localhost-inspector-dock, #variant-properties'))
}

function createToolGroup({
  label, choices, idPrefix = 'sketch-tools-', below = false, overrides = {},
  getActive, onChoose, onOpenMenu, onCloseMenu, isMenuOpen, onSelectPrimary,
}) {
  const group = document.createElement('div')
  group.className = 'sketch-tool-group'
  const primary = document.createElement('button')
  primary.type = 'button'
  primary.className = 'sketch-tool-primary'
  let current
  const rows = []

  function describe(kind) {
    const [baseName, baseAction, key, glyph] = settings[kind]
    const [name = baseName, action = baseAction] = overrides[kind] ?? []
    return [name, action, key, glyph]
  }

  function select(kind) {
    current = kind
    const [, action, key, glyph] = describe(kind)
    primary.innerHTML = icon(glyph)
    primary.setAttribute('aria-label', action)
    if (key) primary.setAttribute('aria-keyshortcuts', key)
    else primary.removeAttribute('aria-keyshortcuts')
    primary.title = key ? action + ' (' + key + ')' : action
    onSelectPrimary(primary, kind)
    primary.setAttribute('aria-pressed', String(getActive() === kind))
    for (const row of rows) row.setAttribute('aria-checked', String(row.dataset.tool === kind))
  }

  primary.onclick = () => {
    onCloseMenu()
    onChoose(current)
  }
  group.append(primary)

  if (label) {
    const toggle = document.createElement('button')
    toggle.type = 'button'
    toggle.className = 'sketch-tool-chevron'
    toggle.innerHTML = chevron
    toggle.setAttribute('aria-label', label)
    toggle.setAttribute('aria-haspopup', 'menu')
    toggle.setAttribute('aria-expanded', 'false')
    toggle.title = label

    const menu = document.createElement('div')
    menu.className = 'sketch-tool-menu'
    if (below) menu.dataset.below = ''
    menu.id = idPrefix + choices[0]
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-label', label)
    toggle.setAttribute('aria-controls', menu.id)
    menu.hidden = true

    for (const kind of choices) {
      const [name, , key, glyph] = describe(kind)
      const row = document.createElement('button')
      row.type = 'button'
      row.tabIndex = -1
      row.dataset.tool = kind
      row.setAttribute('role', 'menuitemradio')
      if (key) row.setAttribute('aria-keyshortcuts', key)
      row.innerHTML = icon(glyph) + '<span>' + name + '</span>' + (key ? '<kbd aria-hidden="true">' + key.replace('Shift+', '⇧') + '</kbd>' : '')
      row.onclick = () => {
        onCloseMenu()
        select(kind)
        primary.focus()
        onChoose(kind)
      }
      rows.push(row)
      menu.append(row)
    }

    function open(last = false) {
      onOpenMenu(menu, toggle)
      const first = last ? rows.at(-1) : rows.find(row => row.dataset.tool === current)
      first?.focus()
    }
    toggle.onclick = () => (isMenuOpen(toggle) ? onCloseMenu(true) : open())
    toggle.onkeydown = event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      event.preventDefault()
      open(event.key === 'ArrowUp')
    }
    menu.onkeydown = event => {
      const index = rows.indexOf(document.activeElement)
      const target = {
        ArrowDown: (index + 1) % rows.length,
        ArrowUp: (index + rows.length - 1) % rows.length,
        Home: 0,
        End: rows.length - 1,
      }[event.key]
      if (target !== undefined) {
        event.preventDefault()
        rows[target].focus()
      }
    }
    group.append(toggle, menu)
  }

  select(choices[0])
  return { group, select, current: () => current }
}

export function createSplitToolControl(host, {
  label = 'Annotation tools',
  choices = ['rectangle', 'arrow', 'line'],
  idPrefix = 'vr-annotate-',
  overrides = { rectangle: ['Box', 'Draw box'] },
  below = true,
  onChoose,
}) {
  let active = null
  let opened = null
  const primaries = new Map()

  function close(restoreFocus = false) {
    if (!opened) return
    const { menu, toggle } = opened
    opened = null
    menu.hidden = true
    toggle.setAttribute('aria-expanded', 'false')
    if (restoreFocus) toggle.focus()
  }

  function setActive(kind) {
    active = kind
    if (kind && choices.includes(kind)) built.select(kind)
    for (const [button, current] of primaries) button.setAttribute('aria-pressed', String(current === active))
  }

  const built = createToolGroup({
    label,
    choices,
    idPrefix,
    below,
    overrides,
    getActive: () => active,
    onChoose: kind => onChoose(active === kind ? null : kind),
    onOpenMenu: (menu, toggle) => {
      close()
      opened = { menu, toggle }
      menu.hidden = false
      toggle.setAttribute('aria-expanded', 'true')
    },
    onCloseMenu: close,
    isMenuOpen: toggle => opened?.toggle === toggle,
    onSelectPrimary: (button, kind) => primaries.set(button, kind),
  })
  host.append(built.group)

  document.addEventListener('pointerdown', event => {
    if (opened && !opened.menu.contains(event.target) && !opened.toggle.contains(event.target)) close()
  }, true)
  document.addEventListener('focusin', event => {
    if (opened && !opened.menu.contains(event.target) && opened.toggle !== event.target) close()
  })
  document.addEventListener('keydown', event => {
    if (!opened) return
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault()
      close(true)
    }
  })

  return {
    close,
    setActive,
    select: kind => built.select(kind),
    get active() { return active },
    get menuOpen() { return Boolean(opened) },
  }
}

export function connectSketchToolbar(toolbar, onChoose, { onToggleAnnotations } = {}) {
  let active
  let opened
  const primaries = new Map()
  const ui = window.LocalhostInspector
  let eyeBtn = null

  function setAnnotationsVisible(visible) {
    if (!eyeBtn) return
    const label = visible ? 'Hide annotations' : 'Show annotations'
    eyeBtn.setAttribute('aria-pressed', String(visible))
    eyeBtn.setAttribute('aria-label', label)
    eyeBtn.title = label
    eyeBtn.replaceChildren(ui.icon(visible ? 'eye' : 'eyeClosed'))
  }

  if (onToggleAnnotations && ui) {
    eyeBtn = ui.element('button', 'vr-dock-icon-btn vr-marks-eye')
    eyeBtn.type = 'button'
    setAnnotationsVisible(true)
    eyeBtn.addEventListener('click', () => onToggleAnnotations())
    toolbar.append(eyeBtn, ui.element('span', 'vr-dock-sep'))
  }
  const commentGroup = document.createElement('div')
  commentGroup.className = 'sketch-tool-group'
  const commentBtn = createCommentButton('sketch-tool-primary sketch-comment-tool')
  commentBtn.addEventListener('click', () => { close(); onChoose('comment') })
  primaries.set(commentBtn, 'comment')
  commentGroup.append(commentBtn)
  toolbar.append(commentGroup)
  if (ui) toolbar.append(ui.element('span', 'vr-dock-sep'))

  function close(restoreFocus = false) {
    if (!opened) return
    const { menu, toggle } = opened
    opened = null
    menu.hidden = true
    toggle.setAttribute('aria-expanded', 'false')
    if (restoreFocus) toggle.focus()
  }
  function setActive(kind) {
    active = kind
    for (const [button, current] of primaries) button.setAttribute('aria-pressed', String(current === active))
  }

  for (const [label, choices] of groups) {
    const built = createToolGroup({
      label,
      choices,
      getActive: () => active,
      onChoose,
      onOpenMenu: (menu, toggle) => {
        close()
        opened = { menu, toggle }
        menu.hidden = false
        toggle.setAttribute('aria-expanded', 'true')
      },
      onCloseMenu: close,
      isMenuOpen: toggle => opened?.toggle === toggle,
      onSelectPrimary: (button, kind) => primaries.set(button, kind),
    })
    toolbar.append(built.group)
  }

  document.addEventListener('pointerdown', event => {
    if (opened && !opened.menu.contains(event.target) && !opened.toggle.contains(event.target)) close()
  }, true)
  document.addEventListener('focusin', event => {
    if (opened && !opened.menu.contains(event.target) && opened.toggle !== event.target) close()
  })
  document.addEventListener('keydown', event => {
    if (isSketchShortcutExcluded(event)) return
    if (opened && (event.key === 'Escape' || event.key === 'Tab')) {
      if (event.key === 'Escape') event.preventDefault()
      close(true)
      return
    }
    if (event.defaultPrevented || opened || toolbar.hidden || !document.body.matches('[data-expanded]:not([data-variant-review])') ||
        event.repeat || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
    const key = (event.shiftKey ? 'Shift+' : '') + event.key.toUpperCase()
    if (key === 'V') {
      event.preventDefault()
      onChoose(null)
      return
    }
    const kind = keys.get(key)
    if (kind) {
      event.preventDefault()
      const row = toolbar.querySelector('.sketch-tool-menu [data-tool="' + kind + '"]')
      if (row) row.click()
      else onChoose(kind)
    }
  })
  return { close, setActive, setAnnotationsVisible, get menuOpen() { return Boolean(opened) }, show() { toolbar.hidden = false } }
}
