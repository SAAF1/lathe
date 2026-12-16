// The slim 2-row box beside a comment mark. Row 1: callsign, one-click reactions and a
// cancel/delete button. Row 2: one comment field (1,000 characters) whose send arrow
// appears once there is text. The box owns no storage: callers decide when to save.
// Guardrail: see docs/decisions/comment-vs-design-tools.md
export const REACTION_GLYPHS = { up: '👍', down: '👎', heart: '❤️' }
export const REACTION_LABELS = { up: 'Thumbs up', down: 'Thumbs down', heart: 'Love' }
export const CORE_REACTIONS = ['up', 'down', 'heart']
export const COMMENT_MAX = 1000

const CLOSE_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7m0-7-7 7"/></svg>'
const SEND_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3.5M3.75 7.5 8 3.25l4.25 4.25"/></svg>'

export function createCommentBox(ui, { onReact, onSubmit, onClose, onCancel, onInput }) {
  const box = ui.element('div', 'vr-comment-box')
  box.setAttribute('role', 'group')
  const head = ui.element('div', 'vr-cb-row')
  const callsign = ui.element('span', 'vr-cb-callsign')
  head.append(callsign, ui.element('span', 'vr-cb-spacer'))
  const reactionButtons = new Map()
  for (const key of CORE_REACTIONS) {
    const button = ui.element('button', 'vr-react-emoji-btn')
    button.type = 'button'
    button.setAttribute('aria-label', REACTION_LABELS[key])
    button.append(ui.element('span', 'vr-emoji', REACTION_GLYPHS[key]))
    button.addEventListener('click', event => { event.stopPropagation(); onReact(key) })
    reactionButtons.set(key, button)
    head.append(button)
  }
  const close = ui.element('button', 'vr-react-del-btn vr-cb-close')
  close.type = 'button'
  close.innerHTML = CLOSE_SVG
  close.addEventListener('click', event => { event.stopPropagation(); onClose() })
  head.append(close)

  const compose = ui.element('form', 'vr-cb-row vr-cb-compose')
  const input = ui.element('input', 'vr-cb-input')
  input.type = 'text'
  input.placeholder = 'Add a comment…'
  input.maxLength = COMMENT_MAX
  input.setAttribute('aria-label', 'Add a comment')
  input.autocomplete = 'off'
  const send = ui.element('button', 'vr-cb-send')
  send.type = 'submit'
  send.setAttribute('aria-label', 'Send comment')
  send.title = 'Send (Enter)'
  send.innerHTML = SEND_SVG
  send.hidden = true
  compose.append(input, send)
  const syncSend = () => { send.hidden = !input.value.trim() }
  input.addEventListener('input', () => { syncSend(); onInput?.(input.value) })
  input.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return
    event.preventDefault()
    event.stopPropagation()
    onCancel()
  })
  compose.addEventListener('submit', event => {
    event.preventDefault()
    const text = input.value.trim()
    if (text) onSubmit(text)
  })
  box.append(head, compose)
  // Canvas and Grid pointer handlers must not start a new mark from inside the box.
  box.addEventListener('pointerdown', event => event.stopPropagation())

  return {
    element: box,
    input,
    get text() { return input.value.trim() },
    setText(value) { input.value = value ?? ''; syncSend() },
    update({ name, reaction, saved, spokenRef }) {
      callsign.textContent = name || ''
      callsign.title = spokenRef || name || ''
      box.setAttribute('aria-label', name ? `Comment on ${name}` : 'New comment')
      for (const [key, button] of reactionButtons) button.setAttribute('aria-pressed', String(reaction === key))
      const label = saved ? 'Delete mark' : 'Cancel comment'
      close.setAttribute('aria-label', label)
      close.title = label
    },
    // Below the mark when there is room, above it near the bottom; centered and kept inside.
    place([x, y, w, h], pointLike) {
      const anchorBottom = pointLike ? y : y + h
      box.style.left = `${Math.min(Math.max((pointLike ? x : x + w / 2) * 100, 14), 86).toFixed(1)}%`
      box.style.top = box.style.bottom = ''
      box.toggleAttribute('data-above', anchorBottom > 0.74)
      if (anchorBottom > 0.74) box.style.bottom = `${((1 - y) * 100 + (pointLike ? 4 : 2)).toFixed(1)}%`
      else box.style.top = `${(anchorBottom * 100 + (pointLike ? 1.5 : 2)).toFixed(1)}%`
    },
    focus() { input.focus({ preventScroll: true }) },
  }
}
