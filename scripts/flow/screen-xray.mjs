// Screen X-Ray: outlines the live screen for one audit lens at a time. The overlay
// is inspect-only. It never receives pointer events, so app clicks and
// Command-click selection keep working underneath it.
export const xrayHostId = 'localhost-inspector-xray'
const limit = 200
const gap = 3
const statusLabels = { official: 'Official', detached: 'Detached', unofficial: 'Unofficial', unknown: 'Unknown', 'not-set-up': 'Not set up' }
const statusTones = { official: 'canon', detached: 'warn', unofficial: 'bad' }
const verdictStatus = { use: ['Official', 'canon'], 'phase-out': ['Phase out', 'warn'], ignore: ['Ignored', 'neutral'], 'decide-later': ['Undecided', 'neutral'] }
const toneRank = { bad: 3, warn: 2, neutral: 1, canon: 0 }
const styles = `
  .box { position: absolute; box-sizing: border-box; border: 1.5px solid var(--tone); border-radius: 4px; }
  .tag { position: absolute; left: -1.5px; bottom: calc(100% + 3px); max-width: 240px; overflow: hidden; text-overflow: ellipsis;
    white-space: nowrap; padding: 0 5px; border-radius: 3px; color: #fff; background: var(--tone);
    font: 600 10px/15px system-ui, -apple-system, sans-serif; letter-spacing: 0; }
  .box.inside .tag { bottom: auto; top: 2px; left: 2px; }
  .more { position: absolute; right: 8px; bottom: 8px; padding: 2px 6px; border-radius: 4px; color: #fff;
    background: #1e293bE6; font: 500 11px/16px system-ui, -apple-system, sans-serif; }
  .canon { --tone: #15803d; } .warn { --tone: #b45309; } .bad { --tone: #c81e1e; } .neutral { --tone: #64748b; }`

// Sheet component verdicts by name, so a live component can show its decided status.
function componentVerdicts(sheet) {
  const byName = new Map()
  for (const section of sheet?.sections ?? []) {
    for (const item of section.items) {
      if (item.type !== 'component') continue
      const list = byName.get(item.name) ?? []
      list.push(item)
      byName.set(item.name, list)
    }
  }
  return byName
}

function hex(value) {
  const channels = window.LocalhostInspector?.colorChannels?.(value)
  if (!channels) return value
  const [red, green, blue, alpha] = channels
  const code = '#' + [red, green, blue].map(part => Math.round(part).toString(16).padStart(2, '0')).join('').toUpperCase()
  return alpha < 255 ? code + ' · ' + Math.round(alpha / 2.55) + '%' : code
}

function valueLabel(entry) {
  if (entry.category === 'color') return hex(entry.value)
  if (entry.category === 'typography') return entry.value.fontSize + '/' + entry.value.lineHeight
  return String(entry.value)
}

function componentStatus(entry, verdicts) {
  const matches = verdicts?.get(entry.name) ?? []
  const item = matches.find(match => match.source === entry.source) ?? (matches.length === 1 ? matches[0] : null)
  if (!item) return ['Unknown', 'neutral']
  return item.verdictSource ? verdictStatus[item.bucket] ?? ['Unknown', 'neutral'] : ['Undecided', 'neutral']
}

function describe(entry, verdicts) {
  if (entry.category === 'component') {
    const [status, tone] = componentStatus(entry, verdicts)
    return { text: entry.name + ' · ' + status, tone, status }
  }
  const status = statusLabels[entry.status] ?? 'Unknown'
  return { text: (entry.name || valueLabel(entry)) + ' · ' + status, tone: statusTones[entry.status] ?? 'neutral', status }
}

// One box per element; an element with several findings shows its weakest one.
function collect(doc, lens, entries, verdicts) {
  const nodes = new Map()
  for (const entry of entries) {
    if (entry.category !== lens) continue
    const finding = describe(entry, verdicts)
    for (const hit of entry.occurrences) {
      const node = hit.node
      if (!node?.isConnected || node.ownerDocument !== doc) continue
      const list = nodes.get(node) ?? []
      if (!list.some(item => item.text === finding.text)) list.push(finding)
      nodes.set(node, list)
    }
  }
  return [...nodes].map(([node, findings]) => {
    const worst = findings.reduce((a, b) => toneRank[b.tone] > toneRank[a.tone] ? b : a)
    return { node, worst, extra: findings.length - 1 }
  })
}

// Draw `lens` findings into `doc` and keep them aligned on scroll and resize.
// Returns a cleanup function that removes every box.
export function drawScreenXRay(doc, lens, entries, verdicts) {
  const win = doc?.defaultView
  if (!win || !doc.documentElement) return null
  const boxes = collect(doc, lens, entries, verdicts)
  const host = doc.createElement('div')
  host.id = xrayHostId
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText = 'all:initial;position:fixed;inset:0;overflow:hidden;pointer-events:none;z-index:2147483646'
  const root = host.attachShadow({ mode: 'open' })
  const style = doc.createElement('style')
  style.textContent = styles
  const layer = doc.createElement('div')
  layer.className = 'layer'
  layer.dataset.lens = lens
  root.append(style, layer)
  doc.documentElement.append(host)

  let frame = null
  function paint() {
    frame = null
    const fragment = doc.createDocumentFragment()
    const width = win.innerWidth
    const height = win.innerHeight
    let onScreen = 0
    for (const { node, worst, extra } of boxes) {
      if (!node.isConnected) continue
      const rect = node.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0 || rect.right < 0 || rect.bottom < 0 || rect.left > width || rect.top > height) continue
      if (++onScreen > limit) continue
      const box = doc.createElement('div')
      box.className = 'box ' + worst.tone + (rect.top < 22 ? ' inside' : '')
      box.dataset.category = lens
      box.dataset.status = worst.status
      // A small gap keeps the outline off the element's own border, as in the approved frame.
      box.style.cssText = 'left:' + (rect.left - gap) + 'px;top:' + (rect.top - gap) + 'px;width:' +
        (rect.width + 2 * gap) + 'px;height:' + (rect.height + 2 * gap) + 'px'
      const tag = doc.createElement('span')
      tag.className = 'tag'
      tag.textContent = worst.text + (extra ? ' +' + extra : '')
      box.append(tag)
      fragment.append(box)
    }
    if (onScreen > limit) {
      const more = doc.createElement('div')
      more.className = 'more'
      more.textContent = 'Showing ' + limit + ' of ' + onScreen + ' on screen'
      fragment.append(more)
    }
    layer.replaceChildren(fragment)
  }
  const schedule = () => { if (frame == null) frame = win.requestAnimationFrame(paint) }
  const resizes = new win.ResizeObserver(schedule)
  resizes.observe(doc.documentElement)
  for (const { node } of boxes.slice(0, limit)) resizes.observe(node)
  paint()
  win.addEventListener('scroll', schedule, true)
  win.addEventListener('resize', schedule)
  return () => {
    if (frame != null) win.cancelAnimationFrame(frame)
    resizes.disconnect()
    win.removeEventListener('scroll', schedule, true)
    win.removeEventListener('resize', schedule)
    host.remove()
  }
}

// Keeps one lens drawn over the current screen. `currentEntries` returns the
// latest live scan for the visible screen, or null when X-Ray should be hidden.
export function createScreenXRay({ getDocument, currentEntries, verdictService }) {
  let lens = null
  let stop = null
  let verdicts = null
  function refresh() {
    stop?.()
    stop = null
    const entries = lens && currentEntries()
    const doc = getDocument()
    if (entries && doc?.body) stop = drawScreenXRay(doc, lens, entries, verdicts)
  }
  function loadVerdicts() {
    fetch('./api/design-system').then(response => response.json()).then(result => {
      if (!result?.ok) return
      verdicts = componentVerdicts(result.value)
      if (lens === 'component') refresh()
    }).catch(() => {}) // Without a reachable verdict service, components show Unknown.
  }
  return {
    get drawn() { return Boolean(stop) },
    refresh,
    setLens(next) {
      lens = next
      refresh()
      if (next === 'component' && verdictService) loadVerdicts()
    },
  }
}
