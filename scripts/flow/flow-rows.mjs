// Splits one long URL-path row into readable task rows. Only observed arrows count, never passive
// navigation, and only direct children: a screen with 3 or more observed children starts its own
// row. Themed, empty, error and scenario copies follow their base screen and never become hubs.
// Every row then wraps at 8 screens. Keys are built from stable frame IDs.
// Guardrail: see docs/decisions/canvas-three-zone-layout.md

export const rowLimit = 8
const hubChildren = 3

export const isStateCopy = frame => Boolean((frame.theme && frame.theme !== 'light') || frame.edgeState || frame.scenario)

// The plain screen a themed or edge-state copy was taken from.
function baseScreens(frames) {
  const plain = new Map()
  for (const frame of frames) {
    if (isStateCopy(frame)) continue
    const key = frame.route + '\n' + JSON.stringify(frame.steps ?? [])
    if (!plain.has(key)) plain.set(key, frame)
  }
  const base = new Map()
  for (const frame of frames) {
    if (!isStateCopy(frame)) continue
    const match = plain.get(frame.route + '\n' + JSON.stringify(frame.steps ?? []))
    if (match) base.set(frame.id, match.id)
  }
  return base
}

function splitByHubs(group, edges) {
  const ids = new Set(group.frames.map(frame => frame.id))
  const byId = new Map(group.frames.map(frame => [frame.id, frame]))
  const plain = id => ids.has(id) && !isStateCopy(byId.get(id))
  const children = new Map()
  const parents = new Map()
  for (const edge of edges) {
    if (edge.from === edge.to || !plain(edge.from) || !plain(edge.to)) continue
    if (!children.has(edge.from)) children.set(edge.from, new Set())
    children.get(edge.from).add(edge.to)
    if (!parents.has(edge.to)) parents.set(edge.to, [])
    parents.get(edge.to).push(edge.from)
  }
  const hubs = new Set(group.frames.filter(frame => frame.id !== group.baseId && (children.get(frame.id)?.size ?? 0) >= hubChildren)
    .map(frame => frame.id))
  if (!hubs.size) return [{ key: group.key, label: group.label, baseId: group.baseId, frames: group.frames }]
  const rowOf = new Map()
  // A screen joins the row of its nearest hub ancestor, preferring a hub parent.
  function resolve(id, seen = new Set()) {
    if (rowOf.has(id)) return rowOf.get(id)
    if (hubs.has(id) || id === group.baseId) return id
    if (seen.has(id)) return group.baseId
    seen.add(id)
    const from = parents.get(id) ?? []
    const hub = from.find(parent => hubs.has(parent))
    const row = hub ?? (from.length ? resolve(from[0], seen) : group.baseId)
    rowOf.set(id, row)
    return row
  }
  const copies = baseScreens(group.frames)
  const rows = new Map([[group.baseId, []]])
  for (const frame of group.frames) if (hubs.has(frame.id)) rows.set(frame.id, [])
  for (const frame of group.frames) rows.get(resolve(copies.get(frame.id) ?? frame.id)).push(frame)
  return [...rows].filter(([, frames]) => frames.length).map(([hub, frames]) => {
    if (hub === group.baseId) return { key: group.key, label: group.label, baseId: group.baseId, frames }
    const parent = (parents.get(hub) ?? [])[0]
    return { key: group.key + '>' + hub, label: byId.get(hub).label || group.label, baseId: hub, frames,
      ...(parent && { origin: { id: parent, label: byId.get(parent).label || parent } }) }
  })
}

// `group.source` keeps the whole URL group, which sketches use as their stable reference layout.
export function splitFlowRows(groups, connections, { split = true } = {}) {
  const edges = (connections ?? []).filter(edge => edge.observed)
  for (const group of groups) group.source = group
  if (!split || !edges.length) return groups
  const rows = []
  for (const group of groups) {
    const parts = group.frames.length > rowLimit ? splitByHubs(group, edges) : [group]
    for (const part of parts) {
      for (let start = 0, page = 1; start < part.frames.length; start += rowLimit, page++) {
        const frames = part.frames.slice(start, start + rowLimit)
        if (page === 1 && frames.length === part.frames.length) { rows.push({ ...part, source: group }); continue }
        const base = frames.find(frame => frame.id === part.baseId)
        rows.push({ ...part, frames, source: group, key: page === 1 ? part.key : part.key + '~' + page,
          label: page === 1 ? part.label : part.label + ' · part ' + page, baseId: base?.id ?? frames[0].id,
          // A continuation row links back to the screen its first part starts from. `continues` names
          // that first part's key so the sidebar can list the flow once; never parse keys, URLs may hold `~`.
          ...(page > 1 && { continues: part.key, origin: { id: part.baseId, label: part.label } }) })
      }
    }
  }
  return rows
}
