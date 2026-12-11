// The Design System Sheet's spatial model: boards → sub-sections → frames. The canvas and the
// Layers tree both read it. Families come from sheet.families before any client filter, so a
// search for CardTitle still shows the Card family rather than a new one-part family.
export const categoryOrder = ['Actions', 'Inputs & Forms', 'Overlays & Containers', 'Navigation & Layout', 'Feedback & Display', 'Uncategorized']
const foundations = [['color', 'Colors'], ['typography', 'Typography'], ['spacing', 'Spacing']]
const localKit = /(^|\/)ui$/

export const boardId = source => 'board:' + source
const subId = (source, key) => 'sub:' + source + '\n' + key

function groupBy(list, keyOf) {
  const groups = new Map()
  for (const entry of list) {
    const key = keyOf(entry)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(entry)
  }
  return groups
}

// Shared files first, then folders alphabetically: "layout/", "data-table/".
function folderSections(source, frames) {
  const groups = groupBy(frames, frame => frame.family.folderGroup ?? 'Shared')
  return [...groups].sort(([a], [b]) => Number(b === 'Shared') - Number(a === 'Shared') || a.localeCompare(b))
    .map(([folder, list]) => ({ id: subId(source, folder), label: folder === 'Shared' ? 'Shared' : folder + '/', kind: 'families', frames: list }))
}

function categorySections(source, frames) {
  const regular = frames.filter(frame => !frame.family.isUtility)
  const utilities = frames.filter(frame => frame.family.isUtility)
  const groups = groupBy(regular, frame => categoryOrder.includes(frame.family.category) ? frame.family.category : 'Uncategorized')
  const sections = categoryOrder.filter(category => groups.has(category))
    .map(category => ({ id: subId(source, category), label: category, kind: 'families', frames: groups.get(category) }))
  if (utilities.length) {
    sections.push({ id: subId(source, 'Utilities'), label: 'Utilities', kind: 'families',
      collapsed: sections.length > 0, frames: utilities })
  }
  return sections
}

const looseLabel = item => item.type !== 'hand-built' ? item.name : item.kind === 'clickable' ? item.name + ' (clickable)' : '<' + item.name + '>'

// A frame for one family: members hidden by folding stay out; mixed primitives count direct uses only.
function familyFrame(family, items, shownIds) {
  const members = family.memberIds.map(id => items.get(id)).filter(item => item && !item.folded)
  if (!members.some(item => shownIds.has(item.id))) return null
  const primary = members.find(item => item.id === family.primaryItemId) ?? members[0]
  const direct = members.some(item => item.directUses !== undefined)
    ? members.reduce((sum, item) => sum + (item.directUses ?? item.uses ?? 0), 0) : null
  return { id: family.id, kind: 'family', label: family.label, family, primary, members: [primary, ...members.filter(item => item !== primary)],
    direct, rank: direct ?? family.uses }
}

export function boardModel(sheet, sections, visible) {
  const items = new Map(sections.flatMap(section => section.items.map(item => [item.id, item])))
  const families = groupBy(sheet.families ?? [], family => family.sourceGroup)
  const libraries = groupBy(sheet.iconLibraries ?? [], library => library.sourceGroup)
  const boards = []
  for (const section of sections) {
    const source = section.sourceGroup
    const shown = section.items.filter(item => visible(item))
    if (!shown.length) continue
    const shownIds = new Set(shown.map(item => item.id))
    const covered = new Set()
    const subsections = []
    for (const [category, label] of foundations) {
      const tokens = shown.filter(item => item.type === 'token' && item.category === category)
      if (tokens.length) subsections.push({ id: subId(source, label), label, kind: 'tokens', category, tokens })
    }
    const frames = (families.get(source) ?? []).map(family => familyFrame(family, items, shownIds)).filter(Boolean)
      .sort((a, b) => b.rank - a.rank || a.label.localeCompare(b.label))
    for (const family of families.get(source) ?? []) for (const id of family.memberIds) covered.add(id)
    const byFolder = frames.length && frames.every(frame => frame.family.folderGroup) && !localKit.test(source)
    subsections.push(...(byFolder ? folderSections(source, frames) : categorySections(source, frames)))
    const icons = (libraries.get(source) ?? []).map(library => {
      for (const id of library.itemIds) covered.add(id)
      return { id: library.id, kind: 'icons', label: library.label, library, icons: library.itemIds.filter(id => shownIds.has(id)).map(id => items.get(id)) }
    }).filter(frame => frame.icons.length)
    if (icons.length) subsections.push({ id: subId(source, 'Libraries'), label: 'Libraries', kind: 'icons', frames: icons })
    const loose = shown.filter(item => item.type !== 'token' && !covered.has(item.id) && !item.folded)
    if (loose.length) {
      const label = loose[0].type === 'hand-built' ? 'Candidates' : 'Components'
      subsections.push({ id: subId(source, label), label, kind: 'items', frames: loose.map(item => ({ id: item.id, kind: 'item', label: looseLabel(item), item })) })
    }
    if (!subsections.length) continue
    boards.push({ id: boardId(source), label: source, section, shown, subsections,
      wrapped: section.items.filter(item => item.folded).length })
  }
  return boards
}

// The Layers tree: boards → sub-sections → frames, each with the id the canvas reveals.
export function layerTree(boards) {
  return boards.map(board => ({ id: board.id, label: board.label, kind: 'board', children: board.subsections.map(sub => ({
    id: sub.id, label: sub.label, kind: 'section',
    children: (sub.frames ?? []).map(frame => ({ id: frame.id, label: frame.label, kind: frame.kind })),
  })) }))
}
