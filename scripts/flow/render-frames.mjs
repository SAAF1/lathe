// biome-ignore-all lint/style/noExcessiveLinesPerFile: Frame and wire windowing share the same layout, spatial index and mount lifecycle.
import { splitFlowRows } from './flow-rows.mjs'
import { restoreStandardPreview } from './sharp-previews.mjs'

const frameLabelHeight = 45

export const flowHeadingSpace = 80
export const frameGap = 240
// Room between a row and its exploration lane, for section titles and summaries.
export const laneGap = 200
const rowGap = 320

// Keep CSS lengths small near the camera. Browsers clamp absolute layout
// positions near 33 million pixels, even when the final screen position is 0.
export function positionOnCanvas(element, x, y) {
  element.style.left = 'calc((' + x + ' - var(--canvas-origin-x, 0)) * 1px)'
  element.style.top = 'calc((' + y + ' - var(--canvas-origin-y, 0)) * 1px)'
}

// Only render-frames positions screen cards and row headings. A relayout writes positions for
// mounted ones that moved; a windowed card or heading takes its place when it mounts.
const placedAt = new WeakMap()
function placeOnce(element, x, y) {
  const at = placedAt.get(element)
  if (at?.x === x && at.y === y) return
  placedAt.set(element, { x, y })
  positionOnCanvas(element, x, y)
}

export function canvasCamera(map) {
  const origin = { x: 0, y: 0 }
  const step = 2 ** 18
  // Only section focus buttons read --canvas-zoom. Writing it on #map would restyle
  // every card on each zoom frame; a few buttons are cheap, and new ones are seeded.
  const focusButtons = map.getElementsByClassName('variant-section-focus')
  return (view, syncZoomVar = true) => {
    for (const axis of ['x', 'y']) {
      const world = -view[axis] / view.scale
      if (Math.abs(world - origin[axis]) > step) {
        origin[axis] = Math.round(world / step) * step
        map.style.setProperty('--canvas-origin-' + axis, String(origin[axis]))
      }
    }
    const x = view.x + origin.x * view.scale
    const y = view.y + origin.y * view.scale
    if (syncZoomVar && focusButtons.length) {
      const zoom = String(view.scale)
      for (const button of focusButtons) {
        if (button.style.getPropertyValue('--canvas-zoom') !== zoom) button.style.setProperty('--canvas-zoom', zoom)
      }
    }
    map.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + view.scale + ')'
  }
}

export function groupFlowFrames(frames, connections = [], options) {
  // Keep hash-router pages distinct and put query variants under their base screen.
  const paths = new Set(frames.map(frame => flowPath(frame.route)))
  function flowPath(route) {
    const url = new URL(route, 'http://localhost')
    return url.pathname + url.hash.split('?')[0]
  }
  const groups = new Map()
  for (const frame of frames) {
    const path = flowPath(frame.route)
    let key = path
    for (let i = 1; i < path.length; i++) {
      if (path[i] === '/' && path[i - 1] !== '#' && paths.has(path.slice(0, i))) {
        key = path.slice(0, i)
        break
      }
    }
    if (!groups.has(key)) groups.set(key, { key, frames: [] })
    groups.get(key).frames.push(frame)
  }
  const labels = new Map()
  for (const group of groups.values()) {
    const base = group.frames.find(frame => frame.route === group.key && !frame.steps.length) ?? group.frames[0]
    group.baseId = base.id
    group.label = base.label || group.key
    labels.set(group.label, (labels.get(group.label) || 0) + 1)
  }
  for (const group of groups.values()) {
    if (labels.get(group.label) > 1) group.label += ' · ' + group.key
  }
  return splitFlowRows([...groups.values()], connections, options)
}

// A split row links back to the screen it continues from: wires only join screens in one row.
function originLink(group, onOrigin) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'flow-origin'
  button.dataset.originFrame = group.origin.id
  button.textContent = 'From ' + group.origin.label
  button.setAttribute('aria-label', 'Go to ' + group.origin.label + ', where ' + group.label + ' starts')
  button.addEventListener('click', event => {
    event.stopPropagation()
    onOrigin?.(group.origin.id)
  })
  return button
}

export function renderFrames(map, data, groups, activate, viewOf, previews, switchToDesktop,
  { gap = frameGap, ordered = false, windowing = false, onOrigin } = {}) {
  const cards = new Map()
  const headings = new Map()
  const useWindowing = windowing && data.frames.length >= 40
  const missingPreview = previews ? 'Couldn’t load preview' : 'Open live preview'
  const frameById = new Map(data.frames.map(frame => [frame.id, frame]))
  for (const frame of data.frames) {
    const button = document.createElement('button')
    button.className = 'flow-frame'
    button.type = 'button'
    button.dataset.frame = frame.id
    if (frame.recorded) {
      button.dataset.recordedFrame = ''
      button.setAttribute('aria-description', 'Recorded checkpoint')
    } else if (frame.alsoOn?.length) {
      // The mapper kept one copy of a screen that repeats on other pages.
      button.setAttribute('aria-description', 'Also on ' + frame.alsoOn.length + (frame.alsoOn.length === 1 ? ' other page' : ' other pages'))
    }
    button.setAttribute('aria-pressed', 'false')
    const text = document.createElement('span')
    text.textContent = frame.label
    const image = new Image(data.viewport.width, data.viewport.height)
    image.alt = ''
    image.loading = 'lazy'
    const unavailable = document.createElement('div')
    unavailable.className = 'flow-preview-unavailable'
    unavailable.textContent = missingPreview
    function updatePreviewState() {
      // A streamed map lists screens before their first picture lands.
      const capturing = card.status === 'pending'
      button.toggleAttribute('data-capturing', capturing)
      if (capturing || card.status === 'gap') {
        button.removeAttribute('data-preview-pending')
        image.hidden = true
        unavailable.hidden = false
        unavailable.textContent = capturing ? 'Capturing…' : 'Couldn’t capture this screen'
        return
      }
      const hasFile = image.hasAttribute('src')
      const pending = hasFile && !image.complete
      const failed = hasFile && image.complete && !image.naturalWidth
      button.toggleAttribute('data-preview-pending', pending && !card.sharpImage)
      image.hidden = !hasFile || failed
      unavailable.hidden = Boolean(card.sharpImage || (hasFile && !pending && !failed))
      if (!card.hiddenControl) unavailable.textContent = pending ? 'Loading preview…' : missingPreview
    }
    image.addEventListener('load', updatePreviewState)
    image.addEventListener('error', updatePreviewState)
    button.append(text, image, unavailable)
    button.addEventListener('click', event => {
      if (card.hiddenControl) void switchToDesktop(frame.id)
      else void activate(frame, undefined, false, event)
    })
    const card = { id: frame.id, button, image, unavailable, updatePreviewState, hiddenControl: false, title: text,
      labelHeight: frameLabelHeight, desktop: frame.image, thumb: frame.thumb, file: null, recorded: frame.recorded,
      status: frame.status ?? 'captured' }
    cards.set(frame.id, card)
    if (!useWindowing) map.append(button)
  }
  function titleRows() {
    for (const group of groups) {
      const first = cards.get(group.frames[0].id)
      // A one-screen row titles its card; a linked row keeps a heading for its origin link.
      if (group.frames.length === 1 && !group.origin) {
        first.labelHeight = 0
        first.button.classList.add('single-screen')
        const title = first.button.firstElementChild
        title.textContent = group.label
        title.className = 'flow-heading'
        title.style.top = -flowHeadingSpace + 'px'
        continue
      }
      const heading = document.createElement('h2')
      heading.className = 'flow-heading'
      heading.dataset.outlineFlow = 'flow:' + group.key
      heading.textContent = group.label
      if (group.origin) heading.append(originLink(group, onOrigin))
      if (group.recorded) heading.dataset.recordedFlow = ''
      headings.set(group, heading)
      if (!useWindowing) first.button.before(heading)
    }
  }
  titleRows()
  const wireLayer = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  wireLayer.classList.add('connections')
  const wirePath = document.createElementNS(wireLayer.namespaceURI, 'path')
  wirePath.setAttribute('fill', 'none')
  wirePath.setAttribute('stroke', '#88928c')
  wirePath.setAttribute('stroke-width', '4')
  wireLayer.append(wirePath)
  map.prepend(wireLayer)
  const wires = data.connections.flatMap(edge => {
    const from = cards.get(edge.from)
    const to = cards.get(edge.to)
    return edge.observed && from && to ? [{ from, to, isOrdered: ordered || Boolean(from.recorded && to.recorded) }] : []
  })
  const cellSize = 2048
  const cells = new Map()
  const mountedCards = new Set(!useWindowing ? cards.values() : [])
  const mountedHeadings = new Set(!useWindowing ? headings.values() : [])
  const headingRects = new Map()
  let lastView = null

  function cellsIn(left, top, right, bottom, visit) {
    for (let x = Math.floor(left / cellSize); x <= Math.floor(right / cellSize); x++) {
      for (let y = Math.floor(top / cellSize); y <= Math.floor(bottom / cellSize); y++) visit(x + ',' + y)
    }
  }

  function applyCardSrc(card) {
    const desired = card.file ? './' + card.file + (card.rev ? '?v=' + card.rev : '') : null
    if (desired && card.image.getAttribute('src') !== desired) card.image.src = desired
    else if (!desired) card.image.removeAttribute('src')
    card.updatePreviewState()
  }

  function mountCard(card) {
    if (mountedCards.has(card)) return
    mountedCards.add(card)
    applyCardSrc(card)
    if (card.view) placeOnce(card.button, card.x, card.y)
    map.append(card.button)
  }

  function mountHeading(heading) {
    mountedHeadings.add(heading)
    const rect = headingRects.get(heading)
    if (rect) placeOnce(heading, 0, rect.y)
    map.append(heading)
  }

  function releaseCard(card) {
    if (!mountedCards.has(card)) return
    // A filter's source screen stays mounted while the filter keeps it visible.
    if (card.button.classList.contains('active') || card.button.hasAttribute('data-focus-root') || card.button.getAttribute('aria-busy') === 'true' ||
        card.button.getAttribute('aria-pressed') === 'true' || card.button.contains(document.activeElement)) return
    mountedCards.delete(card)
    restoreStandardPreview(card)
    card.image.removeAttribute('src')
    card.button.remove()
  }

  let lastWireKey = ''
  let allMounted = false
  let boardArea = 0

  function drawWires(bounds) {
    let minX = Infinity, minY = Infinity
    const visible = []
    for (const edge of wires) {
      if (edge.from.y !== edge.to.y) continue
      const x1 = edge.isOrdered ? edge.from.x + edge.from.width + 12 : edge.from.x + edge.from.width / 2
      const x2 = edge.isOrdered ? edge.to.x - 12 : edge.to.x + edge.to.width / 2
      const y = edge.isOrdered ? edge.from.y + edge.from.labelHeight + 36 : edge.from.y - 52
      const lo = Math.min(x1, x2), hi = Math.max(x1, x2)
      const top = edge.isOrdered ? y - 12 : y - 16
      const bottom = edge.isOrdered ? y + 12 : y + 52
      if (bounds && (hi + 16 < bounds.left || lo - 16 > bounds.right || bottom < bounds.top || top > bounds.bottom)) continue
      visible.push({ x1, x2, y, isOrdered: edge.isOrdered })
      if (lo < minX) minX = lo
      if (y < minY) minY = y
    }
    if (!visible.length) {
      if (lastWireKey !== 'none') {
        lastWireKey = 'none'
        wirePath.removeAttribute('d')
        wireLayer.style.display = 'none'
      }
      return
    }
    const d = visible.map(({ x1, x2, y, isOrdered }) => {
      const sx = x1 - minX, sy = y - minY, dist = x2 - x1
      if (isOrdered) return `M ${sx} ${sy} H ${sx + dist} m -9 -8 9 8 -9 8`
      return `M ${sx} ${sy + 48} V ${sy} H ${sx + dist} V ${sy + 46} m -13 -13 13 13 13 -13`
    }).join(' ')
    const key = `${minX},${minY}|${d}`
    if (key === lastWireKey) return
    lastWireKey = key
    wireLayer.style.display = ''
    positionOnCanvas(wireLayer, minX, minY)
    wirePath.setAttribute('d', d)
  }

  function updateVisible(expanded, view, width, height) {
    lastView = expanded && view && width && height ? { view: { ...view }, width, height } : null
    if (!expanded && useWindowing) return
    const activeWindowing = useWindowing && expanded && lastView
    if (!activeWindowing) {
      if (allMounted) return
      for (const heading of headings.values()) if (!mountedHeadings.has(heading)) mountHeading(heading)
      for (const card of cards.values()) mountCard(card)
      drawWires(null)
      allMounted = true
      return
    }
    allMounted = false
    const { scale, x: vx, y: vy } = view
    const marginX = Math.min(1800, width / scale)
    const marginY = Math.min(1200, height / scale)
    const bounds = {
      left: -vx / scale - marginX, top: -vy / scale - marginY,
      right: (width - vx) / scale + marginX, bottom: (height - vy) / scale + marginY,
    }
    const wanted = new Set()
    cellsIn(bounds.left, bounds.top, bounds.right, bounds.bottom, key => {
      for (const card of cells.get(key) ?? []) {
        if (card.x <= bounds.right && card.x + card.width >= bounds.left &&
            card.y <= bounds.bottom && card.y + card.height + card.labelHeight >= bounds.top) wanted.add(card)
      }
    })
    for (const card of [...mountedCards]) if (!wanted.has(card)) releaseCard(card)
    for (const card of wanted) mountCard(card)
    for (const [heading, rect] of headingRects) {
      const show = rect.y + 80 >= bounds.top && rect.y <= bounds.bottom && rect.right >= bounds.left && rect.left <= bounds.right
      if (show && !mountedHeadings.has(heading)) mountHeading(heading)
      else if (!show && mountedHeadings.has(heading)) { mountedHeadings.delete(heading); heading.remove() }
    }
    drawWires(bounds)
  }

  // Picture tiers for a card at its current size. A streamed 2x tier becomes the
  // sharp file; sharp-previews decodes it before swapping, so 1x stays visible.
  function assignFiles(card, frame) {
    const { width, height, preset, mode, fixedHeight } = card.view
    const saved = previews?.[card.id]?.[preset]
    const screenshotOnly = frame.reopenable === false || Boolean(frame.theme && frame.theme !== 'light') || Boolean(frame.edgeState)
    const fittingHug = !screenshotOnly && mode === 'hug' && saved?.height === height
    const useDesktopThumb = preset === 'desktop' && !fittingHug && Boolean(card.thumb)
    const file = screenshotOnly
      ? (preset === 'desktop' && (card.thumb || card.desktop))
      : (fittingHug && saved.hug) || (useDesktopThumb ? card.thumb : saved?.fixed || (preset === 'desktop' && card.desktop))
    const midFile = screenshotOnly
      ? (preset === 'desktop' && card.thumb ? card.desktop : undefined)
      : (useDesktopThumb ? (saved?.fixed || card.desktop) : undefined)
    const imageFile = screenshotOnly
      ? undefined
      : (fittingHug && saved.hug ? saved.hugSharp : saved?.sharp)
    // A first 2x tier keeps the decoded 1x picture on screen until the 2x one decodes.
    if (card.midFile !== midFile || (card.sharpFile && card.sharpFile !== imageFile)) restoreStandardPreview(card)
    card.midFile = midFile || undefined
    card.sharpFile = imageFile || undefined
    card.file = file || null
    if (mountedCards.has(card)) applyCardSrc(card)
    const imgHeight = fittingHug || mode === 'fixed' ? height : fixedHeight
    card.imageWidth = width
    card.imageHeight = imgHeight
    card.image.width = width
    card.image.height = imgHeight
  }

  // Apply streamed frame and preview changes to existing cards without rebuilding
  // the board. Returns unknown frame IDs and whether a card's size changed.
  function updateFrames({ frames: changed = [], removed = [], previews: views = {} } = {}) {
    const touched = new Set()
    const unknown = []
    let needsLayout = false
    for (const id of removed) {
      const card = cards.get(id)
      if (!card || card.recorded) continue
      restoreStandardPreview(card)
      card.image.removeAttribute('src')
      card.button.remove()
      mountedCards.delete(card)
      cards.delete(id)
      frameById.delete(id)
      for (let i = groups.length - 1; i >= 0; i--) {
        const idx = groups[i].frames.findIndex(frame => frame.id === id)
        if (idx === -1) continue
        groups[i].frames.splice(idx, 1)
        if (!groups[i].frames.length) {
          const heading = headings.get(groups[i])
          heading?.remove()
          mountedHeadings.delete(heading)
          headings.delete(groups[i])
          groups.splice(i, 1)
        }
      }
      needsLayout = true
    }
    for (const next of changed) {
      const frame = frameById.get(next.id)
      const card = cards.get(next.id)
      if (!frame || !card || card.recorded) { unknown.push(next.id); continue }
      const previousLabel = frame.label
      Object.assign(frame, next)
      Object.assign(card, { desktop: frame.image, thumb: frame.thumb, status: frame.status ?? 'captured' })
      if (frame.label !== previousLabel) {
        if (card.title.textContent === previousLabel) card.title.textContent = frame.label
        for (const [group, heading] of headings) {
          if (group.baseId === frame.id && heading.textContent === previousLabel) heading.textContent = frame.label
        }
      }
      touched.add(card)
    }
    for (const [id, entry] of Object.entries(views)) {
      const card = cards.get(id)
      if (!card || !previews || !entry || typeof entry !== 'object') continue
      const preset = card.view?.preset
      const hidden = views => views?.[preset]?.unavailable === 'hidden-control'
      if (hidden(previews[id]) !== hidden(entry)) needsLayout = true
      previews[id] = entry
      touched.add(card)
    }
    if (!needsLayout) {
      for (const card of touched) {
        if (card.view) assignFiles(card, frameById.get(card.id))
        card.updatePreviewState()
      }
    }
    return { unknown, needsLayout, updated: touched.size }
  }

  function ensureMounted(frameId) {
    const card = cards.get(frameId)
    if (card) mountCard(card)
  }

  // Where each screen sits in the clean reference layout (one URL row, nothing between screens)
  // and where it sat in the legacy pre-split layout (explorations inline beside their screen).
  function placeReference(legacyInline) {
    let y = 0
    let ly = 0
    for (const source of new Set(groups.map(group => group.source ?? group))) {
      y += flowHeadingSpace
      ly += flowHeadingSpace
      let x = 0
      let lx = 0
      let rowHeight = 0
      let legacyRowHeight = 0
      const labelHeight = source.frames.length === 1 ? 0 : frameLabelHeight
      for (const frame of source.frames) {
        const card = cards.get(frame.id)
        if (!card?.view) continue
        // Fixed desktop sizes, so a device switch or a hugged screen never changes saved positions.
        const view = card.recorded ? card : viewOf(card.id, 'desktop')
        const width = view.width, height = view.fixedHeight ?? view.height
        card.reference = { x, y, width, height: height + labelHeight }
        card.legacy = { x: lx, y: ly, width, height: height + labelHeight }
        x += width + gap
        rowHeight = Math.max(rowHeight, height + labelHeight)
        const occupied = legacyInline?.(card)
        lx += width + gap + ((occupied?.slotWidth ?? width) + gap) * (occupied?.columns ?? 0)
        legacyRowHeight = Math.max(legacyRowHeight, height + labelHeight + (occupied?.extraHeight ?? 0))
      }
      y += rowHeight + rowGap
      ly += legacyRowHeight + rowGap
    }
  }

  // Three zones, top to bottom: each official row with its exploration lane directly under it,
  // then the cross-screen audits. `inline` places only the paired comparison beside its card;
  // `lane(rowCards, top)` and `bottom(top, width)` return the { right, bottom } they used.
  // Guardrail: see docs/decisions/canvas-three-zone-layout.md
  function layout({ inline, lane, bottom, legacyInline } = {}) {
    cells.clear()
    headingRects.clear()
    allMounted = false
    let y = 0
    let maxRight = 0
    for (const group of groups) {
      const heading = headings.get(group)
      const groupY = y
      if (heading && mountedHeadings.has(heading)) placeOnce(heading, 0, y)
      y += flowHeadingSpace
      let x = 0
      let rowHeight = 0
      const rowCards = []
      for (const frame of group.frames) {
        const card = cards.get(frame.id)
        const recordedWidth = card.recorded && Math.min(data.viewport.width, frame.width)
        const { width, height, preset, mode, fixedHeight } = card.recorded
          ? { width: recordedWidth, height: Math.round(recordedWidth * frame.height / frame.width), preset: 'desktop', mode: 'fixed' }
          : viewOf(card.id)
        const variants = previews?.[card.id]
        const saved = variants?.[preset]
        const hiddenControl = saved?.unavailable === 'hidden-control'
        const cardHeight = hiddenControl ? 176 : height
        Object.assign(card, { x, y, width, height: cardHeight, view: { width, height, preset, mode, fixedHeight } })
        if (card.hiddenControl !== hiddenControl) {
          card.hiddenControl = hiddenControl
          card.unavailable.classList.toggle('compact', hiddenControl)
          if (hiddenControl) {
            const desktopOnly = ['tablet', 'phone'].every(size => variants?.[size]?.unavailable === 'hidden-control')
            const reason = document.createElement('strong')
            reason.textContent = desktopOnly ? 'Desktop only' : 'Hidden at this size'
            const detail = document.createElement('div')
            detail.textContent = 'The app hides this control at smaller sizes.'
            const action = document.createElement('div')
            action.className = 'flow-unavailable-action'
            action.textContent = 'Switch canvas to Desktop'
            card.unavailable.replaceChildren(reason, detail, action)
          } else card.unavailable.textContent = missingPreview
        }
        if (mountedCards.has(card)) placeOnce(card.button, x, y)
        card.button.style.width = width + 'px'
        assignFiles(card, frame)
        card.unavailable.style.height = cardHeight + 'px'
        card.button.style.minHeight = cardHeight + card.labelHeight + 'px'
        cellsIn(x, y, x + width, y + cardHeight + card.labelHeight, key => {
          let bucket = cells.get(key)
          if (!bucket) cells.set(key, bucket = [])
          bucket.push(card)
        })
        rowCards.push(card)
        const occupied = inline?.(card)
        x += width + gap + ((occupied?.slotWidth ?? width) + gap) * (occupied?.columns ?? 0)
        if (x > maxRight) maxRight = x
        rowHeight = Math.max(rowHeight, cardHeight + card.labelHeight + (occupied?.extraHeight ?? 0))
      }
      if (heading) headingRects.set(heading, { left: 0, right: Math.max(x, 1200), y: groupY })
      y += rowHeight
      const explored = lane?.(rowCards, y + laneGap)
      if (explored) {
        y = Math.max(y, explored.bottom)
        maxRight = Math.max(maxRight, explored.right)
      }
      y += rowGap
    }
    const audits = bottom?.(y + laneGap, Math.max(maxRight, 1200))
    if (audits) {
      y = Math.max(y, audits.bottom + rowGap)
      maxRight = Math.max(maxRight, audits.right)
    }
    placeReference(legacyInline)
    boardArea = maxRight * y
    if (lastView) updateVisible(true, lastView.view, lastView.width, lastView.height)
    else drawWires(null)
  }
  layout()
  // Capture settled: swap in the split rows once. The caller lays the board out again.
  function regroup(next) {
    for (const heading of headings.values()) heading.remove()
    headings.clear()
    mountedHeadings.clear()
    headingRects.clear()
    for (const group of groups) {
      const card = group.frames.length === 1 ? cards.get(group.frames[0].id) : null
      if (!card?.button.classList.contains('single-screen')) continue
      card.labelHeight = frameLabelHeight
      card.button.classList.remove('single-screen')
      Object.assign(card.title, { textContent: frameById.get(card.id)?.label ?? '', className: '' })
      card.title.style.top = ''
    }
    groups.splice(0, groups.length, ...next)
    titleRows()
    if (!useWindowing) for (const heading of headings.values()) mountedHeadings.add(heading)
    allMounted = false
  }
  return { cards, headings, layout, updateVisible, ensureMounted, updateFrames, regroup, boardArea: () => boardArea }
}
