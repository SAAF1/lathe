import { positionOnCanvas } from './render-frames.mjs'
import { objectOrigin } from './sketch-objects.mjs'
import { regionContents } from './sketch-regions.mjs'

function snapshot(item, position = item.record) {
  const { x, y } = position
  const origin = objectOrigin({ ...item.record, x, y })
  return { item, x, y, origin }
}

function place(items, dx, dy) {
  for (const { item, origin } of items) positionOnCanvas(item.node, origin.x + dx, origin.y + dy)
}

export function createSketchMove(roots, { regionHierarchy, layout, objects, add, getNextCallsign }) {
  const members = new Set([...roots, ...regionContents(roots, regionHierarchy)])
  // A directly selected Auto layout child has stored coordinates from before grouping.
  const attached = [...members].find(item => layout.parent(item))
  const attachedPosition = attached && layout.readCanvasPosition()(attached)
  const originals = [...members].map(item => snapshot(item, item === attached ? attachedPosition : item.record))
  const movable = originals.filter(({ item }) => item !== attached)
  let targets = movable
  let copies, copySelection
  let dx = 0, dy = 0

  function duplicate() {
    place(movable, 0, 0)
    const sources = new Set(members)
    for (const item of members) for (const id of item.record.children ?? []) sources.add(objects.get(id))
    const ids = new Map([...sources].map(item => [item.record.id, crypto.randomUUID()]))
    const bySource = new Map()
    for (const item of sources) {
      const record = structuredClone(item.record)
      record.id = ids.get(record.id)
      if (record.callsign) {
        const fresh = getNextCallsign?.()
        if (fresh) record.callsign = fresh
        else delete record.callsign
      }
      if (record.children) record.children = record.children.map(id => ids.get(id))
      if (ids.has(record.parentId)) record.parentId = ids.get(record.parentId)
      if (item === attached) Object.assign(record, attachedPosition)
      const copy = add(record, true)
      copy.node.inert = true
      copy.node.setAttribute('data-copy-ghost', '')
      copy.node.style.setProperty('--sketch-object-order', item.node.style.getPropertyValue('--sketch-object-order'))
      bySource.set(item, copy)
    }
    copies = [...bySource.values()]
    for (const item of copies) if (item.record.kind === 'stack') layout.mount(item)
    copySelection = new Set([...roots].map(item => bySource.get(item)))
    for (const item of copySelection) item.node.setAttribute('data-copy-preview', '')
    targets = originals.map(({ item }) => snapshot(bySource.get(item)))
  }

  return {
    update(x, y, copy) {
      if (copy && !copies) duplicate()
      dx = x
      dy = y
      place(targets, x, y)
      return Boolean(copies)
    },
    cancel() {
      place(movable, 0, 0)
      return copies ?? []
    },
    commit() {
      for (const { item, x, y } of targets) Object.assign(item.record, { x: x + dx, y: y + dy })
      for (const item of copies ?? []) {
        item.pending = false
        item.node.inert = false
        item.node.removeAttribute('data-draft')
        item.node.removeAttribute('data-copy-preview')
        item.node.removeAttribute('data-copy-ghost')
      }
      return copySelection
    },
  }
}
