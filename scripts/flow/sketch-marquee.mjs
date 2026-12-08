import { positionOnCanvas } from './render-frames.mjs'
import { objectBounds } from './sketch-objects.mjs'

export function createMarquee(viewport, candidates) {
  const box = document.createElement('div')
  box.className = 'sketch-marquee'
  box.setAttribute('aria-hidden', 'true')
  let entries, origin
  let hits = new Set()

  function update(startX, startY, x, y, extend) {
    if (!entries) {
      origin = viewport.getBoundingClientRect()
      entries = candidates().map(item => [item, item.node.getBoundingClientRect()])
      box.toggleAttribute('data-extend', extend)
      viewport.append(box)
    }
    const left = Math.min(startX, x), right = Math.max(startX, x)
    const top = Math.min(startY, y), bottom = Math.max(startY, y)
    Object.assign(box.style, { left: left - origin.left + 'px', top: top - origin.top + 'px',
      width: right - left + 'px', height: bottom - top + 'px' })
    const next = new Set()
    for (const [item, bounds] of entries) {
      if (bounds.left < left || bounds.right > right || bounds.top < top || bounds.bottom > bottom) continue
      next.add(item)
      if (!hits.has(item)) item.node.setAttribute('data-marquee-hit', '')
    }
    for (const item of hits) if (!next.has(item)) item.node.removeAttribute('data-marquee-hit')
    hits = next
  }

  function finish() {
    box.remove()
    entries = null
    const selected = hits
    for (const item of selected) item.node.removeAttribute('data-marquee-hit')
    hits = new Set()
    return selected
  }

  return { update, finish }
}

export function showSelectionBounds(box, layer, items) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  for (const { record, node } of items) {
    const { x, y, width, height } = objectBounds(record, node)
    left = Math.min(left, x)
    top = Math.min(top, y)
    right = Math.max(right, x + width)
    bottom = Math.max(bottom, y + height)
  }
  positionOnCanvas(box, left, top)
  box.style.width = right - left + 'px'
  box.style.height = bottom - top + 'px'
  layer.append(box)
}
