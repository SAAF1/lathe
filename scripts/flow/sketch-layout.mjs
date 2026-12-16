import { isRegion, objectBounds } from './sketch-objects.mjs'

export const canStack = item => !item.pending && item.record.kind !== 'stack' && !isRegion(item.record.kind)

export function stackRecord(items, axis) {
  const bounds = items.map(item => ({ id: item.record.id, ...objectBounds(item.record, item.node) }))
  const primary = axis === 'row' ? 'x' : 'y'
  const secondary = axis === 'row' ? 'y' : 'x'
  bounds.sort((a, b) => a[primary] - b[primary] || a[secondary] - b[secondary])
  return {
    id: crypto.randomUUID(), kind: 'stack', x: Math.min(...bounds.map(b => b.x)), y: Math.min(...bounds.map(b => b.y)),
    paint: { color: '#FFFFFF', opacity: 0, visible: false }, axis, gap: 12, padding: 12, align: 'start',
    children: bounds.map(b => b.id),
  }
}

const sides = ['top', 'right', 'bottom', 'left']
const pairedSides = { horizontal: ['left', 'right'], vertical: ['top', 'bottom'] }

export function applyStackLayout(record, changes) {
  let changed = false
  const put = (key, value) => {
    if (record[key] === value) return
    record[key] = value
    changed = true
  }
  const direction = changes['flex-direction']
  if (['row', 'column', 'row-reverse', 'column-reverse'].includes(direction)) put('axis', direction)
  const align = changes['align-items']
  if (['start', 'center', 'end'].includes(align)) put('align', align)
  const parseLength = value => typeof value === 'string' && /^\d+(?:\.\d+)?px$/.test(value) && parseFloat(value) <= 1000
    ? parseFloat(value) : null
  const gap = parseLength(changes.gap)
  if (gap !== null) put('gap', gap)
  const padding = typeof record.padding === 'number'
    ? Object.fromEntries(sides.map(side => [side, record.padding])) : { ...record.padding }
  let paddingChanged = false
  for (const [key, value] of Object.entries(changes)) {
    if (!key.startsWith('padding-')) continue
    const side = key.slice(8)
    const length = parseLength(value)
    if (length === null || (!sides.includes(side) && !Object.hasOwn(pairedSides, side))) continue
    for (const name of pairedSides[side] ?? [side]) {
      if (padding[name] === length) continue
      padding[name] = length
      paddingChanged = true
    }
  }
  if (paddingChanged) put('padding', sides.every(side => padding[side] === padding.top) ? padding.top : padding)
  return changed
}

export function connectSketchLayout(layer, objects, getCamera) {
  const parents = new Map()
  const parent = item => parents.get(item.record.id)
  function mount(stack) {
    for (const id of stack.record.children) {
      const child = objects.get(id)
      parents.set(id, stack)
      stack.node.append(child.node)
    }
  }
  function readCanvasPosition() {
    const view = getCamera()
    const layerBox = layer.getBoundingClientRect()
    const originX = Number(layer.style.getPropertyValue('--canvas-origin-x'))
    const originY = Number(layer.style.getPropertyValue('--canvas-origin-y'))
    return child => {
      const box = child.node.getBoundingClientRect()
      return {
        x: Math.round((box.left - layerBox.left) / view.scale + originX - Math.min(0, child.record.dx ?? 0)),
        y: Math.round((box.top - layerBox.top) / view.scale + originY - Math.min(0, child.record.dy ?? 0)),
      }
    }
  }
  function release(stack, originals) {
    const readPosition = readCanvasPosition()
    // Read every position before moving any child out of the flex container.
    const children = stack.record.children.map(id => {
      const child = objects.get(id)
      return [child, originals?.get(id) ?? readPosition(child)]
    })
    for (const [child, start] of children) {
      parents.delete(child.record.id)
      Object.assign(child.record, start)
      layer.append(child.node)
    }
    return children.map(([child]) => child)
  }
  function reorder(child, amount) {
    const stack = parent(child)
    if (!stack) return false
    const items = stack.record.children
    const from = items.indexOf(child.record.id)
    const to = from + amount
    if (to < 0 || to >= items.length) return false
    const previous = items[to]
    items[to] = items[from]
    items[from] = previous
    mount(stack)
    return true
  }
  function unlink(item) {
    const stack = parent(item)
    if (stack) {
      parents.delete(item.record.id)
      const children = stack.record.children
      const index = children.indexOf(item.record.id)
      if (index !== -1) children.splice(index, 1)
    }
    return stack
  }
  function actions(item) {
    const stack = parent(item)
    if (!stack) return null
    const children = stack.record.children
    const index = children.indexOf(item.record.id)
    return { earlier: index > 0, later: index < children.length - 1 }
  }
  // Session Undo rebuilds every saved object, so it drops all memberships before mounting again.
  const reset = () => parents.clear()
  return { parent, mount, release, reorder, unlink, actions, readCanvasPosition, reset }
}
