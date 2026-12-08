import { isRegion, objectBounds } from './sketch-objects.mjs'

function contains(parent, child) {
  return parent.x <= child.x && parent.y <= child.y &&
    parent.x + parent.width >= child.x + child.width &&
    parent.y + parent.height >= child.y + child.height
}

const boundsOf = item => objectBounds(item.record, item.node)
const area = bounds => bounds.width * bounds.height
const sameScope = (a, b) => (a.record.sectionKey ?? null) === (b.record.sectionKey ?? null)

export function regionContents(items, regionHierarchy) {
  const members = new Set()
  if ([...items].some(item => isRegion(item.record.kind))) {
    const { children } = regionHierarchy()
    for (const item of items) for (const child of children.get(item) ?? []) members.add(child)
    for (const item of members) for (const child of children.get(item) ?? []) members.add(child)
  }
  return members
}

export function sketchRegions(items) {
  const children = new Map()
  const parents = new Map()
  const byId = new Map(items.filter(item => item.record.id).map(item => [item.record.id, item]))
  const regions = items.filter(item => isRegion(item.record.kind))
  let bySize
  function rankedRegions() {
    return bySize ??= regions.map(item => ({ item, bounds: boundsOf(item) }))
      .sort((a, b) => area(a.bounds) - area(b.bounds))
  }

  function containerFor(item, excluded = new Set()) {
    if (!regions.length) return undefined
    const bounds = boundsOf(item)
    return rankedRegions().find(candidate => {
      if (candidate.item === item || excluded.has(candidate.item) || !sameScope(candidate.item, item)) return false
      if (isRegion(item.record.kind) && area(candidate.bounds) <= area(bounds)) return false
      return contains(candidate.bounds, bounds)
    })?.item
  }

  for (const item of items) {
    const parent = byId.get(item.record.parentId)
    if (parent && isRegion(parent.record.kind) && sameScope(parent, item)) parents.set(item, parent)
  }
  for (const item of items) {
    if (item.record.parentId !== undefined) continue
    // Explicit parent links take precedence when a document contains legacy records.
    const parent = containerFor(item)
    if (parent && !childUnder(parent, item, parents)) parents.set(item, parent)
  }

  const roots = []
  for (const item of items) {
    const parent = parents.get(item)
    if (!parent) {
      roots.push(item)
      continue
    }
    if (!children.has(parent)) children.set(parent, [])
    children.get(parent).push(item)
  }

  function containedSiblings(item) {
    const bounds = boundsOf(item)
    const parent = parents.get(item)
    const siblings = parent ? children.get(parent) : roots
    return siblings.filter(sibling => {
      if (sibling === item || !sameScope(sibling, item)) return false
      const other = boundsOf(sibling)
      return (!isRegion(sibling.record.kind) || area(other) < area(bounds)) && contains(bounds, other)
    })
  }

  function regionAt(x, y, sectionKey) {
    return rankedRegions().find(region =>
      (sectionKey === undefined || (region.item.record.sectionKey ?? null) === (sectionKey ?? null)) &&
      contains(region.bounds, { x, y, width: 0, height: 0 }),
    )?.item
  }
  return { roots, children, parents, containerFor, containedSiblings, regionAt }
}


// Sections organize the canvas without adding a step to normal frame selection.
export function frameSelection(item, focused, parents) {
  if (!item || item === focused) return item
  let scope = parents.get(focused)
  while (scope && scope.record.kind !== 'frame') scope = parents.get(scope)
  let target = item
  for (let parent = parents.get(item); parent && parent !== scope; parent = parents.get(parent)) {
    if (parent.record.kind === 'frame') target = parent
  }
  return target
}

export function childUnder(item, ancestor, parents) {
  for (let parent = parents.get(item); parent; parent = parents.get(parent)) {
    if (parent === ancestor) return item
    item = parent
  }
}
