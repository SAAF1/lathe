// Read-only projections over the full inventory. Member IDs remain the verdict targets.
import { posix as path } from 'node:path'
import { iconsGroup } from './design-system-groups.mjs'
import { isLayoutOrUtility } from './layer-component-hint.mjs'

const actions = 'Actions', inputs = 'Inputs & Forms', overlays = 'Overlays & Containers'
const navigation = 'Navigation & Layout', feedback = 'Feedback & Display'
const categories = [
  [actions, ['actions', 'buttons'], ['Button', 'Fab']],
  [inputs, ['inputs', 'forms', 'inputs & forms'], ['Input', 'TextField', 'Select', 'Checkbox', 'Switch', 'Radio', 'RadioGroup', 'Slider', 'Textarea', 'Calendar', 'Form', 'Label', 'Picker', 'DatePicker', 'Combobox', 'Autocomplete', 'Toggle', 'ToggleGroup']],
  [overlays, ['overlays', 'containers', 'overlays & containers'], ['Dialog', 'AlertDialog', 'Sheet', 'Drawer', 'Popover', 'Tooltip', 'Menu', 'DropdownMenu', 'Command', 'Accordion', 'Card']],
  [navigation, ['navigation', 'layout', 'navigation & layout'], ['Pagination', 'ScrollArea', 'Tabs', 'Breadcrumb', 'Breadcrumbs', 'Sidebar', 'Separator', 'Divider']],
  [feedback, ['feedback', 'display', 'feedback & display'], ['Table', 'DataTable', 'Badge', 'Chip', 'Avatar', 'Alert', 'Toast', 'Snackbar', 'Skeleton', 'Progress']],
]
const segments = new Map(categories.flatMap(([category, names]) => names.map(name => [name, category])))
const stems = new Map(categories.flatMap(([category,, names]) => names.map(name => [name, category])))
const compound = /(?:Header|Content|Title|Description|Footer|Actions|Media|Item|Trigger|List|Group|Label|Separator|Icon|Body|Row|Cell)$/
const localFile = /\.[cm]?[jt]sx?$/
const libraryPlumbing = new Set(['Outlet', 'Slide', 'Fade', 'Grow', 'Zoom'])
const squash = s => s.toLowerCase().replace(/[^a-z0-9]/g, '')
const byId = (a, b) => a.id.localeCompare(b.id)
const stemOf = file => path.basename(file).replace(localFile, '').replace(/^index$/, path.basename(path.dirname(file)))
const folders = file => path.dirname(file).split('/')
const nameOf = item => item.definitionName ?? item.name
const sourceOf = item => item.definitionSource ?? item.source

export function storyCategory(stories) {
  const found = new Set()
  for (const story of stories) {
    for (const part of story.title.split('/').slice(0, -1)) {
      const category = segments.get(part.trim().toLowerCase())
      if (category) found.add(category)
    }
  }
  if (found.size === 1) return [...found][0]
}

function stemCategory(name) {
  while (name) {
    if (stems.has(name)) return stems.get(name)
    const prefix = name.replace(compound, '')
    if (prefix === name) break
    name = prefix
  }
  return 'Uncategorized'
}

function compoundRoots(names) {
  const parts = new Map()
  for (const name of names) {
    const prefix = name.replace(compound, '')
    if (prefix && prefix !== name) parts.set(prefix, (parts.get(prefix) ?? 0) + 1)
  }
  function rootOf(name) {
    const prefix = name.replace(compound, '')
    if (prefix && prefix !== name && (names.has(prefix) || parts.get(prefix) > 1)) return rootOf(prefix)
    return name
  }
  return rootOf
}

function familyAxes(def, names) {
  const axes = new Map()
  for (const name of names) for (const [prop, choices] of Object.entries(def?.axes.get(name) ?? {})) {
    if (!axes.has(prop)) axes.set(prop, new Set())
    for (const choice of choices) axes.get(prop).add(choice)
  }
  return Object.fromEntries([...axes].map(([prop, choices]) => [prop, [...choices]]))
}

function folderGroup(file, group) {
  if (!localFile.test(file)) return null
  const dir = path.dirname(file)
  if (dir === group) return 'Shared'
  if (dir.startsWith(group + '/')) return dir.slice(group.length + 1).split('/')[0]
  return path.basename(dir)
}

function totals(items, filesById) {
  return {
    uses: items.reduce((sum, item) => sum + item.uses, 0),
    files: new Set(items.flatMap(item => filesById.get(item.id))).size,
  }
}

export function designSystemLayout(sections, evidence, wrappers) {
  const families = [], libraries = new Map(), bySource = new Map()
  for (const { items, sourceGroup } of sections) for (const item of items) {
    if (item.type !== 'component') continue
    const file = sourceOf(item)
    if (sourceGroup === iconsGroup) {
      const label = localFile.test(file) ? path.dirname(file) : file
      if (!libraries.has(label)) libraries.set(label, [])
      libraries.get(label).push(item)
    } else {
      if (!bySource.has(file)) bySource.set(file, [])
      bySource.get(file).push(item)
    }
  }
  for (const [source, items] of bySource) {
    const local = localFile.test(source), stem = stemOf(source)
    const def = evidence.definitions.get(source)
    const names = new Set([...items.map(nameOf), ...(def?.shapes.keys() ?? [])])
    const rootOf = compoundRoots(names), groups = new Map()
    const namedRoot = [...names].find(name => squash(name) === squash(stem))
    function sharesFileStem(name) {
      // A camel-case word boundary keeps Cardboard independent from Card.
      const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(' ')
      return words.some((_, i) => squash(words.slice(0, i + 1).join('')) === squash(stem))
    }
    function familyKey(name) {
      const root = rootOf(name)
      if (!local) return { id: source + '::' + root, root }
      if (!sharesFileStem(name) && (names.size > 1 || path.basename(source).startsWith('index.'))) {
        return { id: 'file:' + source + '#' + root, root }
      }
      return { id: 'file:' + source, root: namedRoot ?? root }
    }
    for (const item of items) {
      const { id, root } = familyKey(nameOf(item))
      if (!groups.has(id)) groups.set(id, { root, members: [] })
      groups.get(id).members.push(item)
    }
    for (const [id, { root, members }] of groups) {
      members.sort((a, b) => Number(squash(nameOf(b)) === squash(root)) - Number(squash(nameOf(a)) === squash(root)) ||
        Number(b.source === source) - Number(a.source === source) || byId(a, b))
      const primary = members[0], sourceGroup = primary.sourceGroup
      const label = root
      const memberNames = new Set(members.map(nameOf))
      const builtOn = (wrappers.get(source) ?? []).filter(({ owners }) =>
        [...owners].some(name => name ? familyKey(name).id === id : groups.size === 1))
        .map(({ ref }) => ref).sort((a, b) => a.itemId.localeCompare(b.itemId))
      const shape = def?.shapes.get(root)
      const folder = local && folders(source).reverse().map(f => segments.get(f.toLowerCase())).find(Boolean)
      families.push({ id, sourceGroup, label, primaryItemId: primary.id, memberIds: members.map(i => i.id),
        ...totals(members, evidence.files), builtOn, category: folder || shape || stemCategory(label),
        folderGroup: folderGroup(source, sourceGroup),
        isUtility: label.endsWith('Provider') || (!local && (isLayoutOrUtility(label) || libraryPlumbing.has(label))),
        axes: familyAxes(def, new Set([root, ...memberNames])) })
    }
  }
  const iconLibraries = [...libraries].map(([label, items]) => ({
    id: 'icons:' + label, label, sourceGroup: iconsGroup, itemIds: items.map(i => i.id).sort(), ...totals(items, evidence.files),
  }))
  return { families: families.sort(byId), iconLibraries: iconLibraries.sort(byId) }
}
