import { positionOnCanvas } from './render-frames.mjs'
import { showText } from './sketch-text.mjs'

const ink = '#23252D'
const fill = '#D6DAE2'
export const maxSize = 8192
export const isSegment = kind => kind === 'line' || kind === 'arrow'
export const isRegion = kind => kind === 'frame' || kind === 'section'
export const kindLabel = kind => kind === 'stack' ? 'Auto layout' : kind[0].toUpperCase() + kind.slice(1)
export const sketchLabel = record => record.name || (record.kind === 'text' && record.text.trim().split('\n')[0].slice(0, 90)) || kindLabel(record.kind)
export const namedSketch = kind => isRegion(kind) || kind === 'stack'
const svgNode = name => document.createElementNS('http://www.w3.org/2000/svg', name)

export function objectOrigin({ x, y, dx = 0, dy = 0 }) {
  return { x: x + Math.min(0, dx), y: y + Math.min(0, dy) }
}

export function objectBounds(record, node) {
  const origin = objectOrigin(record)
  if (isSegment(record.kind)) {
    return { ...origin, width: Math.max(1, Math.abs(record.dx)), height: Math.max(1, Math.abs(record.dy)) }
  }
  return { ...origin, width: record.width ?? node.offsetWidth, height: record.height ?? node.offsetHeight }
}

export function renderPaint(node, kind, color) {
  node.style[kind === 'text' || kind === 'triangle' || isSegment(kind) ? 'color' : 'backgroundColor'] = color
}

function segmentNode() {
  const svg = svgNode('svg')
  svg.setAttribute('class', 'sketch-segment')
  svg.setAttribute('aria-hidden', 'true')
  const stroke = svgNode('path')
  const hit = svgNode('path')
  stroke.setAttribute('stroke', 'currentColor')
  hit.setAttribute('stroke', 'transparent')
  hit.setAttribute('class', 'sketch-segment-hit')
  for (const path of [stroke, hit]) {
    path.setAttribute('fill', 'none')
    path.setAttribute('stroke-linecap', 'round')
    path.setAttribute('stroke-linejoin', 'round')
  }
  svg.append(stroke, hit)
  return svg
}

function drawSegment(record, node) {
  const { dx, dy, weight } = record
  const startX = dx === 0 ? 0.5 : Math.max(0, -dx)
  const startY = dy === 0 ? 0.5 : Math.max(0, -dy)
  const endX = startX + dx
  const endY = startY + dy
  const length = Math.hypot(dx, dy)
  let path = `M${startX} ${startY} L${endX} ${endY}`
  if (record.kind === 'arrow' && length) {
    const head = Math.min(0.65 * length, Math.max(12, 4 * weight))
    const ux = dx / length
    const uy = dy / length
    const baseX = endX - head * ux
    const baseY = endY - head * uy
    const wingX = head * uy * 0.5
    const wingY = head * ux * 0.5
    path += ` M${baseX + wingX} ${baseY - wingY} L${endX} ${endY} L${baseX - wingX} ${baseY + wingY}`
  }
  const [stroke, hit] = node.firstElementChild.children
  stroke.setAttribute('stroke-width', weight)
  node.style.setProperty('--sketch-segment-weight', weight + 'px')
  for (const line of [stroke, hit]) line.setAttribute('d', path)
}

function triangleNode() {
  const svg = svgNode('svg')
  svg.setAttribute('class', 'sketch-triangle-geometry')
  svg.setAttribute('aria-hidden', 'true')
  const polygon = svgNode('polygon')
  polygon.setAttribute('fill', 'currentColor')
  polygon.setAttribute('stroke-linejoin', 'round')
  svg.append(polygon)
  return svg
}

function drawTriangle(record, node) {
  const { width, height, weight, stroke } = record
  const [triangle] = node.firstElementChild.children
  // The three points sit on the same ellipse as the polygon construction bounds.
  triangle.setAttribute('points', `${width / 2},0 ${width * (0.5 + Math.sqrt(3) / 4)},${height * 0.75} ${width * (0.5 - Math.sqrt(3) / 4)},${height * 0.75}`)
  triangle.setAttribute('stroke', stroke)
  triangle.setAttribute('stroke-width', weight)
  node.style.setProperty('--sketch-triangle-weight', weight + 'px')
}

export function draw(record, node) {
  const { x, y } = objectOrigin(record)
  positionOnCanvas(node, x, y)
  const { color, opacity, visible } = record.paint
  renderPaint(node, record.kind, visible ? 'color-mix(in srgb, ' + color + ' ' + opacity + '%, transparent)' : 'transparent')
  if (namedSketch(record.kind)) {
    const label = sketchLabel(record)
    node.firstElementChild.textContent = label
    node.firstElementChild.title = label
    node.setAttribute('aria-label', label)
  }
  if (record.kind === 'stack') {
    const { padding } = record
    const insets = typeof padding === 'number' ? padding + 'px' :
      [padding.top, padding.right, padding.bottom, padding.left].map(value => value + 'px').join(' ')
    Object.assign(node.style, { flexDirection: record.axis, gap: record.gap + 'px', padding: insets,
      alignItems: { start: 'flex-start', center: 'center', end: 'flex-end' }[record.align] })
  } else if (record.kind === 'text') {
    showText(node, record)
  } else {
    const { width, height } = objectBounds(record, node)
    Object.assign(node.style, { width: width + 'px', height: height + 'px' })
    if (isSegment(record.kind)) drawSegment(record, node)
    else if (record.kind === 'triangle') drawTriangle(record, node)
    else {
      node.style.borderColor = record.stroke
      node.style.borderWidth = record.weight + 'px'
      node.style.setProperty('--sketch-stroke', record.weight + 'px')
      if (record.kind === 'rectangle' || record.kind === 'image') node.style.borderRadius = record.radius + 'px'
    }
  }
}

export function syncSketchImageMedia(node, record, { visible, onScreenMaxPx, keepLoaded = false, localSrc = record._localSrc }) {
  if (record.kind !== 'image') return
  const media = node.firstElementChild
  if (media.dataset.asset !== record.asset && record.asset) media.dataset.asset = record.asset
  if (!visible) {
    if (!keepLoaded && media.hasAttribute('src')) media.removeAttribute('src')
    return
  }
  const src = localSrc || './sketch-assets/' + record.asset + (onScreenMaxPx <= 640 ? '?mip=512' : '')
  if (media.getAttribute('src') !== src) media.src = src
}

export function createRecord(kind, x, y) {
  const record = { id: crypto.randomUUID(), kind, x, y, parentId: null, paint: { color: fill, opacity: 100, visible: true } }
  if (kind === 'text') return { ...record, text: '', fontSize: 16, fontWeight: 400, paint: { ...record.paint, color: ink } }
  if (isSegment(kind)) return { ...record, dx: 180, dy: 0, weight: 1, paint: { ...record.paint, color: ink } }
  if (isRegion(kind)) return { ...record, width: 320, height: 220, weight: kind === 'section' ? 1 : 0, stroke: '#C8C5BF',
    paint: { ...record.paint, color: kind === 'frame' ? '#FFFFFF' : '#ECEAE5' } }
  return { ...record, width: 100, height: 100, stroke: ink, weight: 0, ...(kind === 'rectangle' ? { radius: 0 } : {}) }
}

export function createSketchNode(record) {
  const node = document.createElement('div')
  node.dataset.sketchId = record.id
  node.className = 'sketch-object sketch-' + record.kind
  node.tabIndex = 0
  node.setAttribute('aria-label', 'Canvas ' + record.kind)
  if (record.kind === 'text') {
    const copy = document.createElement('span')
    copy.className = 'sketch-text-copy'
    node.append(copy)
  }
  if (record.kind === 'image') {
    const media = document.createElement('img')
    media.className = 'sketch-image-media'
    media.alt = ''
    media.draggable = false
    media.dataset.asset = record.asset ?? ''
    media.decoding = 'async'
    media.loading = 'lazy'
    node.append(media)
  }
  if (isSegment(record.kind)) node.append(segmentNode())
  if (record.kind === 'triangle') node.append(triangleNode())
  if (namedSketch(record.kind)) {
    const label = document.createElement('span')
    label.className = 'sketch-region-label'
    label.textContent = sketchLabel(record)
    node.append(label)
  }
  return node
}
