const CHECK_CIRCLE_SVG = '<svg viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="5.5"/><path d="M4.6 7.1 6.3 8.8 9.6 5.3"/></svg>'
const CHECK_SVG = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M2.8 7.2 5.6 10 11.2 4.2"/></svg>'
const WORKING_SVG = '<svg viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="5.2" stroke-dasharray="2.4 2.2"/></svg>'
const RESTORE_SVG = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3.2 5.5A4.4 4.4 0 1 1 3 8.8M3.2 2.8v2.7h2.7"/></svg>'

function formatAge(timestamp) {
  if (!timestamp) return ''
  const ms = Date.now() - (typeof timestamp === 'number' ? timestamp : Date.parse(timestamp))
  if (!Number.isFinite(ms) || ms < 45_000) return 'just now'
  const mins = Math.floor(ms / 60_000)
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

function latestTimestamp(section, meta, activity) {
  let latest = 0
  if (meta?.updated) { const t = Date.parse(meta.updated); if (Number.isFinite(t)) latest = Math.max(latest, t) }
  for (const item of section.entries) {
    const act = activity.get(item.id)
    for (const candidate of [act?.created, item.created, act?.respondedAt]) {
      const t = typeof candidate === 'number' ? candidate : candidate ? Date.parse(candidate) : 0
      if (Number.isFinite(t)) latest = Math.max(latest, t)
    }
  }
  return latest
}

export function createAttentionQueue(ui, navigation, { editable, onSelect, onSettle }) {
  let settledOpen = false
  let workingOpen = true
  let lastState = null

  function buildRow(item, { activeKey, settled = false, isDone = false }) {
    const row = ui.element('div', settled ? 'vq-row is-settled' : 'vq-row')
    const button = ui.element('button', 'variant-review-section')
    button.type = 'button'
    button.dataset.reviewSection = item.key
    button.setAttribute('aria-label', item.name)
    if (activeKey === item.key) button.setAttribute('aria-current', 'true')
    button.append(ui.element('span', 'vq-title', item.name))

    const meta = ui.element('span', isDone ? 'vq-meta is-done' : 'vq-meta')
    if (isDone) {
      meta.innerHTML = CHECK_CIRCLE_SVG
      meta.append(ui.element('span', '', 'Done'))
    } else {
      meta.textContent = formatAge(settled ? item.settledAt : item.updatedAt)
    }
    button.append(meta)
    button.onclick = () => onSelect(item.key)
    row.append(button)

    if (editable) {
      const action = ui.element('button', 'vq-settle-btn')
      action.type = 'button'
      action.setAttribute('aria-label', `${settled ? 'Restore' : 'Settle'} ${item.name}`)
      action.title = settled ? 'Restore to active' : 'Settle'
      action.innerHTML = settled ? RESTORE_SVG : CHECK_SVG
      action.append(ui.element('span', '', settled ? 'Restore' : 'Settle'))
      action.onclick = event => {
        event.stopPropagation()
        void onSettle(item.key, item.name, !settled)
      }
      row.append(action)
    }
    return { row, button }
  }

  function buildDisclosure(label, count, open, onToggle) {
    const btn = ui.element('button', 'vq-group-toggle')
    btn.type = 'button'
    btn.setAttribute('aria-expanded', String(open))
    btn.append(ui.element('span', 'vq-group-label', label), ui.element('span', 'vq-group-count', String(count)), ui.icon('chevronRight'))
    btn.onclick = onToggle
    return btn
  }

  function render(state = lastState) {
    if (!state) return
    lastState = state
    const { sections, activeKey, store, activity, working = [] } = state
    const navFocus = navigation.getRootNode().activeElement?.dataset.reviewSection
    const buttons = new Map()

    const activeItems = []
    const settledItems = []
    for (const [key, section] of sections) {
      if (!section.entries.length) continue
      const meta = store.section(section.name)
      const updatedAt = latestTimestamp(section, meta, activity)
      const isDone = section.entries.some(e => {
        if (activity.get(e.id)?.respondedAt) return true
        const v = store.variant(e.id)
        return Boolean(v?.comments?.some(c => c.author?.role === 'agent'))
      })
      const settledAt = store.settledAt ? store.settledAt(key, section.name) : (meta?.settledAt ?? null)
      const entry = { key, name: section.name, entries: section.entries, updatedAt, settledAt, isDone }
      if (entry.settledAt) settledItems.push(entry)
      else activeItems.push(entry)
    }
    activeItems.sort((a, b) => b.updatedAt - a.updatedAt)
    settledItems.sort((a, b) => Date.parse(b.settledAt) - Date.parse(a.settledAt))

    const nodes = []
    if (activeItems.length) {
      const list = ui.element('div', 'vq-list')
      for (const item of activeItems) {
        const { row, button } = buildRow(item, { activeKey, settled: false, isDone: item.isDone })
        buttons.set(item.key, button)
        list.append(row)
      }
      nodes.push(list)
    }

    const footer = ui.element('div', 'vq-footer')
    if (working.length) {
      const wrap = ui.element('div', 'vq-group')
      wrap.append(buildDisclosure('Working', working.length, workingOpen, () => { workingOpen = !workingOpen; render() }))
      if (workingOpen) {
        const list = ui.element('div', 'vq-list')
        for (const job of working) {
          const item = ui.element('div', 'vq-working-row')
          const badge = ui.element('span', 'vq-meta is-working')
          badge.innerHTML = WORKING_SVG
          badge.append(ui.element('span', '', job.label || 'Working'))
          item.append(ui.element('span', 'vq-title', job.name || 'Applying edit'), badge)
          list.append(item)
        }
        wrap.append(list)
      }
      footer.append(wrap)
    }

    if (settledItems.length) {
      const wrap = ui.element('div', 'vq-group')
      wrap.append(buildDisclosure('Settled', settledItems.length, settledOpen, () => { settledOpen = !settledOpen; render() }))
      if (settledOpen) {
        const list = ui.element('div', 'vq-list')
        for (const item of settledItems) {
          const { row, button } = buildRow(item, { activeKey, settled: true })
          buttons.set(item.key, button)
          list.append(row)
        }
        wrap.append(list)
      }
      footer.append(wrap)
    }

    if (footer.childElementCount) nodes.push(footer)

    if (!nodes.length) nodes.push(ui.element('p', 'vq-empty', 'No explorations yet.'))
    navigation.replaceChildren(...nodes)
    if (navFocus !== undefined && buttons.has(navFocus)) buttons.get(navFocus).focus({ preventScroll: true })
  }

  return { render }
}
