import { positionOnCanvas } from './render-frames.mjs'

// `2h`, `3d`: the age of an exploration in the popover. Missing or future times show nothing.
export function relativeTime(created, now = Date.now()) {
  if (!Number.isFinite(created) || created <= 0 || created > now + 60_000) return ''
  const minutes = Math.floor((now - created) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return minutes + 'm'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + 'h'
  const days = Math.floor(hours / 24)
  if (days < 30) return days + 'd'
  return days < 365 ? Math.floor(days / 30) + 'mo' : Math.floor(days / 365) + 'y'
}

const filterIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5h11L9.25 8.6v3.9l-2.5 1.2V8.6z"/></svg>'
// Below this zoom a counter-scaled pill would cover the tiny cards it labels.
const minimumScale = .1
const closeDelay = 160

// A quiet `N versions` pill over each official screen that has explorations in its lane, and a
// minimal hover popover listing them. Pills live in one layer on #map beside the cards (a
// .flow-frame is a <button>, so nothing interactive nests inside it), and only screens with
// explorations get a node. The popover lives in <body> so it never scales with the canvas.
// Guardrail: see docs/decisions/filter-camera-and-popover.md
export function createScreenExplorations({ map, place, onFilter, onOpen }) {
  const ui = window.LocalhostInspector
  const layer = ui.element('div', 'screen-explorations')
  const pills = new Map()
  let byScreen = new Map()
  let scale = 1
  let open = null
  let closeTimer
  let returningFocus = false

  const popover = ui.element('div', 'exploration-popover')
  popover.hidden = true
  popover.setAttribute('role', 'dialog')
  // Block browser page-zoom pinches over the popover.
  popover.addEventListener('wheel', event => { if (event.ctrlKey) event.preventDefault() }, { passive: false })
  const head = ui.element('div', 'ep-head')
  const heading = ui.element('span', 'ep-label', 'Variants')
  const filter = ui.element('button', 'ep-filter')
  filter.type = 'button'
  filter.setAttribute('aria-label', 'Filter in place')
  filter.title = 'Filter in place'
  filter.innerHTML = filterIcon
  head.append(heading, filter)
  const list = ui.element('div', 'ep-list')
  popover.append(head, list)
  document.body.append(popover)

  filter.addEventListener('click', () => {
    const frameId = open?.frameId
    close(false)
    if (frameId) onFilter(frameId)
  })
  popover.addEventListener('pointerenter', () => clearTimeout(closeTimer))
  popover.addEventListener('pointerleave', () => scheduleClose())
  popover.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const items = [filter, ...list.children]
    const index = items.indexOf(document.activeElement)
    const next = event.key === 'ArrowDown' ? Math.min(items.length - 1, index + 1) : Math.max(0, index - 1)
    items[next].focus()
    items[next].scrollIntoView?.({ block: 'nearest' })
  })
  popover.addEventListener('focusout', event => {
    if (!popover.contains(event.relatedTarget) && event.relatedTarget !== open?.pill) scheduleClose()
  })
  document.addEventListener('pointerdown', event => {
    if (open && !popover.contains(event.target) && !open.pill.contains(event.target)) close(false)
  }, true)

  function makePill(frameId) {
    const anchor = ui.element('div', 'se-anchor')
    anchor.dataset.explorationsFrame = frameId
    const pill = ui.element('button', 'se-pill')
    pill.type = 'button'
    pill.setAttribute('aria-haspopup', 'dialog')
    pill.setAttribute('aria-expanded', 'false')
    // Drawing tools and canvas panning must not start on the pill.
    pill.addEventListener('pointerdown', event => event.stopPropagation())
    pill.addEventListener('click', event => {
      event.stopPropagation()
      close(false)
      onFilter(frameId)
    })
    pill.addEventListener('pointerenter', () => show(frameId))
    pill.addEventListener('pointerleave', () => scheduleClose())
    pill.addEventListener('focus', () => { if (!returningFocus && pill.matches(':focus-visible')) show(frameId) })
    pill.addEventListener('blur', event => { if (!popover.contains(event.relatedTarget)) scheduleClose() })
    pill.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowDown') {
        event.preventDefault()
        show(frameId)
        ;(event.key === 'ArrowDown' ? list.firstElementChild ?? filter : filter).focus()
      } else if (event.key === 'Escape' && open) {
        event.preventDefault()
        event.stopPropagation()
        close(true)
      }
    })
    anchor.append(pill)
    return { anchor, pill }
  }

  function show(frameId) {
    clearTimeout(closeTimer)
    const entry = pills.get(frameId)
    const items = byScreen.get(frameId)
    if (!entry || !items?.length) return
    if (open?.frameId !== frameId) {
      open?.pill.setAttribute('aria-expanded', 'false')
      open = { frameId, pill: entry.pill }
      popover.setAttribute('aria-label', 'Variants of ' + entry.label)
      const now = Date.now()
      list.replaceChildren(...items.map(item => {
        const row = ui.element('button', 'ep-row')
        row.type = 'button'
        row.append(ui.element('span', 'ep-name', item.label))
        const age = relativeTime(item.created, now)
        if (age) row.append(ui.element('span', 'ep-time', age))
        row.addEventListener('click', () => {
          close(false)
          onOpen(item.id)
        })
        return row
      }))
      list.scrollTop = 0
    }
    entry.pill.setAttribute('aria-expanded', 'true')
    popover.hidden = false
    follow()
  }

  function scheduleClose() {
    clearTimeout(closeTimer)
    // A short bridge lets the pointer travel from the pill to the popover.
    closeTimer = setTimeout(() => {
      if (!open || open.pill.matches(':hover') || popover.matches(':hover') || popover.contains(document.activeElement)) return
      close(false)
    }, closeDelay)
  }

  function close(returnFocus) {
    clearTimeout(closeTimer)
    if (!open) return
    const { pill } = open
    open = null
    pill.setAttribute('aria-expanded', 'false')
    popover.hidden = true
    if (!returnFocus) return
    // Focus comes back to the pill without reopening the popover it just closed.
    returningFocus = true
    pill.focus()
    returningFocus = false
  }

  // Below the pill by default; flips above and slides sideways to stay inside the window.
  function follow() {
    if (!open) return
    const box = open.pill.getBoundingClientRect()
    if (!box.width || !open.pill.checkVisibility?.()) { close(false); return }
    const width = popover.offsetWidth
    const height = popover.offsetHeight
    const gap = 6
    const room = { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight }
    let top = box.bottom + gap
    if (top + height > room.height - 8 && box.top - gap - height >= 8) top = box.top - gap - height
    top = Math.max(8, Math.min(top, room.height - height - 8))
    const left = Math.max(8, Math.min(box.right - width, room.width - width - 8))
    popover.style.left = left + 'px'
    popover.style.top = top + 'px'
  }

  function placePill(frameId, entry) {
    const box = place(frameId)
    entry.anchor.hidden = !box
    if (box) positionOnCanvas(entry.anchor, box.x + box.width, box.y)
  }

  return {
    // `next` maps a screen ID to { label, items: [{ id, label, created }] } for screens with explorations.
    update(next) {
      byScreen = new Map([...next].map(([frameId, { items }]) => [frameId, items]))
      for (const [frameId, entry] of pills) {
        if (next.has(frameId)) continue
        if (open?.frameId === frameId) close(false)
        entry.anchor.remove()
        pills.delete(frameId)
      }
      for (const [frameId, { label, items }] of next) {
        let entry = pills.get(frameId)
        if (!entry) {
          entry = makePill(frameId)
          pills.set(frameId, entry)
          layer.append(entry.anchor)
        }
        entry.label = label
        const text = items.length === 1 ? '1 version' : items.length + ' versions'
        if (entry.pill.textContent !== text) entry.pill.textContent = text
        entry.pill.setAttribute('aria-label', text + ' of ' + label)
        placePill(frameId, entry)
      }
      if (open?.frameId && byScreen.has(open.frameId)) {
        const frameId = open.frameId
        const activeBtn = popover.contains(document.activeElement) ? document.activeElement : null
        const activeVariant = activeBtn?.dataset?.variantId ?? null
        const wasFilter = activeBtn === filter
        open.frameId = null
        show(frameId)
        if (activeBtn) {
          const restored = wasFilter ? filter : (activeVariant && popover.querySelector(`[data-variant-id="${CSS.escape(activeVariant)}"]`)) || popover.querySelector('button')
          restored?.focus({ preventScroll: true })
        }
      }
      if (pills.size && !layer.isConnected) map.append(layer)
      else if (!pills.size) layer.remove()
    },
    // Follows a relayout: each pill takes its card's new place.
    syncPlaces() { for (const [frameId, entry] of pills) placePill(frameId, entry) },
    setScale(next) {
      if (!(next > 0) || next === scale) return
      scale = next
      layer.style.setProperty('--map-scale', String(scale))
      layer.toggleAttribute('data-tiny', scale < minimumScale)
    },
    follow,
    close: () => close(false),
    get open() { return open?.frameId ?? null },
  }
}
