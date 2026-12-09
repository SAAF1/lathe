// Frames on the Design System canvas: one per component family, loose item or icon library.
// Canvas text stays to a name, use counts, a verdict pill and a provenance chip. Each family
// part keeps its own ID for verdicts and Uses. Previews are Storybook stories or Vite specimens.
import { cardShell, chip, itemLabel, itemVerdict } from './design-system-cards.mjs'
import { previewBlock, provenance } from './design-system-frames.mjs'

const ui = window.LocalhostInspector
const plural = (count, noun) => count + ' ' + noun + (count === 1 ? '' : 's')

function usesButton(item, ctx, text) {
  const uses = ui.element('button', 'ds-uses', text)
  uses.type = 'button'
  uses.setAttribute('aria-label', 'Show uses of ' + itemLabel(item))
  uses.onclick = () => ctx.onUses(item)
  return uses
}

function frameShell(item, ctx, frameId, className = '') {
  const card = cardShell(item, ctx, ('ds-frame ' + className).trim())
  card.dataset.frameId = frameId
  // Verdicts dim a frame in place; the canvas never re-sorts or reflows for them.
  card.dataset.bucket = item.verdictSource ? item.bucket : 'none'
  return card
}

function tags(item, ctx, source) {
  const row = ui.element('div', 'ds-frame-tags')
  row.append(itemVerdict(item, value => ctx.onVerdict({ type: 'item', id: item.id }, value)),
    chip(provenance[source], 'ds-provenance'))
  return row
}

// Tier 4: clickable part pills with their own use counts, for parts that need a parent to render.
function partsList(frame, ctx) {
  const list = ui.element('div', 'ds-parts')
  list.setAttribute('role', 'group')
  list.setAttribute('aria-label', frame.label + ' parts')
  for (const item of frame.members) {
    const part = ui.element('button', 'ds-part')
    part.type = 'button'
    part.dataset.itemId = item.id
    if (ctx.selectedId === item.id) part.dataset.selected = ''
    if (item.verdictSource === 'item') part.dataset.bucket = item.bucket
    part.setAttribute('aria-label', 'Show uses of ' + item.name)
    part.append(ui.element('span', 'ds-part-name', item.name), ui.element('span', 'ds-part-count', String(frame.direct === null ? item.uses : item.directUses ?? item.uses)))
    part.onclick = () => ctx.onUses(item)
    list.append(part)
  }
  return list
}

function builtOnLine(family) {
  const sources = [...new Set((family.builtOn ?? []).map(ref => ref.source))]
  if (!sources.length) return null
  const line = ui.element('p', 'ds-built-on', 'built on ' + sources.slice(0, 2).join(', ') + (sources.length > 2 ? ' +' + (sources.length - 2) : ''))
  line.title = family.builtOn.map(ref => ref.name).join(', ')
  return line
}

export function familyFrame(frame, ctx) {
  const { primary, members, family } = frame
  const card = frameShell(primary, ctx, frame.id, members.length > 1 ? 'ds-family-card' : '')
  if (members.length > 1) {
    card.dataset.family = family.id.replace(/^file:/, '')
    card.querySelector('.ds-card-title').textContent = frame.label
    if (members.some(item => item.isNew) && !primary.isNew) card.querySelector('.ds-card-head').append(chip('New', 'ds-new'))
  }
  const meta = ui.element('p', 'ds-card-meta')
  const files = ' · ' + plural(family.files, 'file')
  if (frame.direct !== null) meta.append(usesButton(primary, ctx, frame.direct + ' direct ' + (frame.direct === 1 ? 'use' : 'uses')), files)
  else if (members.length > 1) meta.textContent = plural(family.uses, 'use') + files + ' · ' + members.length + ' parts'
  else meta.append(usesButton(primary, ctx, plural(family.uses, 'use')), files)
  const live = item => item.preview && item.preview.source !== 'capture'
  const withPreview = (live(primary) && primary) || members.find(live) ||
    (primary.preview && primary) || members.find(item => item.preview)
  const preview = withPreview && previewBlock(withPreview, { family: members.length > 1, onOpenFrame: ctx.onOpenFrame })
  card.dataset.preview = preview ? withPreview.preview.source : 'none'
  card.append(meta, tags(primary, ctx, card.dataset.preview))
  // A package primitive such as Root names its package; local files need no file chip.
  if (!/\.[cm]?[jt]sx?$/.test(primary.source ?? '') && primary.source !== primary.sourceGroup) card.append(ui.element('code', 'ds-source', primary.source))
  const built = builtOnLine(family)
  if (built) card.append(built)
  if (preview) card.append(preview)
  if (members.length > 1) card.append(partsList(frame, ctx))
  return card
}

// Hand-built candidates and anything outside a family keep a plain frame.
export function itemFrame(frame, ctx) {
  const item = frame.item
  const card = frameShell(item, ctx, frame.id, item.type === 'hand-built' ? 'ds-handbuilt' : '')
  const meta = ui.element('p', 'ds-card-meta')
  meta.append(usesButton(item, ctx, plural(item.uses ?? 0, 'use')), ' · ' + plural(item.files ?? 0, 'file'))
  card.dataset.preview = 'none'
  card.append(meta, tags(item, ctx, 'none'))
  const source = item.type === 'hand-built' ? item.locations?.[0] : item.source !== item.sourceGroup && item.source
  if (source) {
    // Files show their name; packages keep their full name, such as @radix-ui/react-dialog.
    const code = ui.element('code', 'ds-source', /\.[cm]?[jt]sx?(:\d+)?$/.test(source) ? source.split('/').at(-1) : source)
    code.title = source
    card.append(code)
  }
  return card
}

const SVG_NS = 'http://www.w3.org/2000/svg'
function iconGlyph(item) {
  const wrap = ui.element('span', 'ds-icon-glyph')
  if (Array.isArray(item.iconSvg) && item.iconSvg.length) {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    svg.setAttribute('width', '18')
    svg.setAttribute('height', '18')
    svg.setAttribute('fill', 'none')
    svg.setAttribute('stroke', 'currentColor')
    svg.setAttribute('stroke-width', '1.75')
    svg.setAttribute('stroke-linecap', 'round')
    svg.setAttribute('stroke-linejoin', 'round')
    svg.setAttribute('aria-hidden', 'true')
    for (const [tag, attrs] of item.iconSvg) {
      const node = document.createElementNS(SVG_NS, tag)
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value))
      svg.append(node)
    }
    wrap.append(svg)
    return wrap
  }
  wrap.textContent = item.name.replace(/Icon$/, '').replace(/[^A-Z0-9]/g, '').slice(0, 2) || item.name.slice(0, 2)
  return wrap
}

// One dense Icon Grid per library. Each tile selects its icon for verdicts, Feedback and Uses.
export function iconGrid(frame, ctx) {
  const { library, icons } = frame
  const card = ui.element('article', 'ds-card ds-frame ds-icon-grid')
  card.dataset.frameId = frame.id
  card.setAttribute('aria-label', library.label + ' icons')
  const head = ui.element('div', 'ds-card-head')
  head.append(ui.element('h3', 'ds-category-title', library.label))
  card.append(head, ui.element('p', 'ds-card-meta', plural(icons.length, 'icon') + ' · ' + plural(library.uses, 'use') + ' · ' + plural(library.files, 'file')))
  const grid = ui.element('div', 'ds-icon-tiles')
  grid.setAttribute('role', 'group')
  grid.setAttribute('aria-label', library.label + ' icons')
  for (const item of icons) {
    const tile = ui.element('button', 'ds-icon-tile')
    tile.type = 'button'
    tile.dataset.itemId = item.id
    tile.dataset.bucket = item.verdictSource ? item.bucket : 'none'
    if (ctx.selectedId === item.id) tile.dataset.selected = ''
    tile.setAttribute('aria-label', 'Open feedback for ' + item.name + ', ' + plural(item.uses, 'use'))
    tile.title = item.name + ' · ' + plural(item.uses, 'use')
    tile.append(iconGlyph(item), ui.element('span', 'ds-icon-name', item.name))
    tile.onclick = () => ctx.onSelect({ type: 'item', id: item.id })
    grid.append(tile)
  }
  card.append(grid)
  // The line is always present so choosing a tile never changes the card's height.
  const chosen = icons.find(item => item.id === ctx.selectedId)
  const line = ui.element('p', 'ds-card-meta ds-icon-chosen')
  if (chosen) line.append(ui.element('strong', '', chosen.name), ' · ', usesButton(chosen, ctx, plural(chosen.uses, 'use')))
  else line.textContent = 'Choose an icon to see its uses'
  card.append(line)
  return card
}
