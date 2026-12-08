// Threaded design-system feedback, shown in the Inspector's Feedback tab while the sheet is open.
import { bucketLabels } from './design-system-cards.mjs'

const ui = window.LocalhostInspector

function relativeTime(iso) {
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms) || ms < 45_000) return 'just now'
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return minutes + 'm'
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? hours + 'h' : Math.floor(hours / 24) + 'd'
}

function message(comment) {
  const row = ui.element('div', 'ds-fb-msg')
  const role = comment.author?.role === 'agent' ? 'agent' : 'human'
  const name = comment.author?.name ?? (role === 'agent' ? 'Agent' : 'Human')
  row.append(ui.element('span', 'ds-fb-avatar is-' + role, role === 'agent' ? 'AI' : name.slice(0, 2).toUpperCase()))
  const content = ui.element('div', 'ds-fb-content')
  const meta = ui.element('div', 'ds-fb-meta')
  meta.append(ui.element('span', 'ds-fb-name', name), ui.element('span', 'ds-fb-time', relativeTime(comment.createdAt)))
  content.append(meta, ui.element('p', 'ds-fb-body', comment.text))
  if (comment.verdictBadge) {
    content.append(ui.element('span', 'ds-chip ds-bucket-' + comment.verdictBadge, bucketLabels[comment.verdictBadge] ?? comment.verdictBadge))
  }
  row.append(content)
  return row
}

export function createSheetFeedback(dock, styles) {
  const element = ui.element('aside', 'ds-feedback')
  element.slot = 'workspace-feedback'
  element.hidden = true
  element.setAttribute('aria-label', 'Design system feedback')
  const root = element.attachShadow({ mode: 'open' })
  const body = ui.element('div', 'ds-fb')
  root.append(...styles(), body)
  let draft = ''

  // Only an open sheet joins the Feedback slot, beside the hidden variant rail.
  function attach() {
    if (element.hidden) return null
    const host = dock.firstElementChild
    if (host && element.parentNode !== host) host.append(element)
    return host
  }
  new MutationObserver(attach).observe(dock, { childList: true })

  function composer(target, onPost) {
    const form = ui.element('form', 'ds-fb-compose')
    const field = ui.element('textarea')
    field.rows = 3
    field.placeholder = 'Add feedback'
    field.setAttribute('aria-label', 'Feedback for ' + target.label)
    field.value = draft
    const send = ui.element('button', 'ds-fb-send', 'Send')
    send.type = 'submit'
    send.disabled = !draft.trim()
    const status = ui.element('p', 'ds-fb-status')
    status.setAttribute('role', 'status')
    field.oninput = () => { draft = field.value; send.disabled = !draft.trim() }
    field.onkeydown = event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) form.requestSubmit() }
    form.onsubmit = async event => {
      event.preventDefault()
      if (!draft.trim()) return
      send.disabled = field.disabled = true
      status.textContent = ''
      const text = draft
      draft = ''
      try {
        await onPost(text)
      } catch (error) {
        draft = text
        field.disabled = false
        send.disabled = false
        status.textContent = 'Not sent: ' + error.message
      }
    }
    form.append(field, send, status)
    return form
  }

  // `target` is null when nothing is selected; the panel then lists every thread.
  function render({ target, threads, labelFor, verdict, onSelect, onPost }) {
    const focused = root.activeElement?.tagName === 'TEXTAREA'
    body.replaceChildren()
    if (!target) {
      body.append(ui.element('h2', 'ds-fb-title', 'Design system feedback'))
      const entries = Object.entries(threads).filter(([id, thread]) => thread.length && labelFor(id))
      if (!entries.length) body.append(ui.element('p', 'ds-fb-empty', 'Select a section or card to see and leave feedback.'))
      for (const [id, thread] of entries) {
        const group = ui.element('section', 'ds-fb-group')
        const heading = ui.element('button', 'ds-fb-target', labelFor(id))
        heading.type = 'button'
        heading.onclick = () => onSelect(id)
        group.append(heading, ...thread.slice(-2).map(message))
        body.append(group)
      }
      return
    }
    const head = ui.element('header', 'ds-fb-head')
    head.append(ui.element('h2', 'ds-fb-target-title', target.label), verdict)
    body.append(head)
    const thread = threads[target.id] ?? []
    const list = ui.element('div', 'ds-fb-thread')
    list.setAttribute('role', 'log')
    list.setAttribute('aria-label', 'Feedback on ' + target.label)
    if (!thread.length) list.append(ui.element('p', 'ds-fb-empty', 'No feedback yet.'))
    list.append(...thread.map(message))
    body.append(list, composer(target, onPost))
    if (focused) root.querySelector('textarea')?.focus({ preventScroll: true })
  }

  return {
    element,
    render,
    show() {
      element.hidden = false
      attach()?.dispatchEvent(new CustomEvent('select-workspace-tab', { detail: { tab: 'feedback' } }))
    },
    setVisible(visible) {
      element.hidden = !visible
      if (visible) attach()
      else element.remove()
    },
    clearDraft() { draft = '' },
  }
}
