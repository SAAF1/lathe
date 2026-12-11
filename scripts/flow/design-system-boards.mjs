// Outer source boards and their nested sub-sections on the Design System canvas.
import { categoryCard, chip, sectionLabel, sectionMeta, verdictButton } from './design-system-cards.mjs'
import { colorCards } from './design-system-colors.mjs'
import { familyFrame, iconGrid, itemFrame } from './design-system-families.mjs'
import { spacingPanel, typographyPanels } from './design-system-typography.mjs'

const ui = window.LocalhostInspector

function tokenCards(sub, ctx) {
  if (sub.category === 'color') return colorCards(sub.tokens, ctx, ctx.modes)
  if (sub.category === 'spacing') return [spacingPanel(sub.tokens, ctx)]
  const typography = typographyPanels(sub.tokens, ctx)
  return [...typography.panels, ...(typography.rest.length ? [categoryCard('Type tokens', typography.rest, ctx)] : [])]
}

function frameFor(frame, ctx) {
  if (frame.kind === 'family') return familyFrame(frame, ctx)
  if (frame.kind === 'icons') return iconGrid(frame, ctx)
  return itemFrame(frame, ctx)
}

function subsection(sub, ctx) {
  const count = sub.kind === 'tokens' ? sub.tokens.length : sub.frames.length
  const cards = ui.element('div', 'ds-cards')
  cards.dataset.shelf = sub.id
  cards.append(...(sub.kind === 'tokens' ? tokenCards(sub, ctx) : sub.frames.map(frame => frameFor(frame, ctx))))
  if (sub.collapsed) {
    const details = ui.element('details', 'ds-sub ds-sub-collapsible')
    details.dataset.frameId = sub.id
    details.dataset.kind = sub.kind
    details.setAttribute('aria-label', sub.label)
    if (ctx.hasQuery || ctx.openedSubsections?.has(sub.id) ||
        sub.frames.some(frame => frame.id === ctx.selectedId || frame.primary?.id === ctx.selectedId)) details.open = true
    const summary = ui.element('summary', 'ds-sub-title ds-sub-toggle', sub.label)
    summary.append(ui.element('span', 'ds-sub-count', String(count)))
    summary.addEventListener('click', () => {
      if (details.open) ctx.openedSubsections?.delete(sub.id)
      else ctx.openedSubsections?.add(sub.id)
    })
    details.append(summary, cards)
    return details
  }
  const element = ui.element('section', 'ds-sub')
  element.dataset.frameId = sub.id
  element.dataset.kind = sub.kind
  element.setAttribute('aria-label', sub.label)
  const head = ui.element('h3', 'ds-sub-title', sub.label)
  head.append(ui.element('span', 'ds-sub-count', String(count)))
  element.append(head, cards)
  return element
}

export function renderBoard(board, ctx) {
  const { section, shown } = board
  const element = ui.element('section', 'ds-board')
  element.dataset.source = section.sourceGroup
  element.dataset.frameId = board.id
  element.setAttribute('aria-label', section.sourceGroup)
  if (ctx.selectedId === section.sourceGroup) element.dataset.selected = ''
  const header = ui.element('header', 'ds-board-head')
  const titles = ui.element('div', 'ds-board-titles')
  const title = ui.element('button', 'ds-board-title', section.sourceGroup)
  title.type = 'button'
  title.setAttribute('aria-label', 'Open feedback for section ' + section.sourceGroup)
  title.onclick = () => ctx.onSelect({ type: 'section', id: section.sourceGroup })
  const heading = ui.element('h2')
  heading.append(title)
  titles.append(heading, ui.element('p', 'ds-board-meta', sectionMeta(section, shown)))
  // Primitives wrapped entirely by a local kit leave the canvas; a quiet note keeps them accounted for.
  if (board.wrapped) titles.append(ui.element('p', 'ds-board-note', board.wrapped + (board.wrapped === 1 ? ' primitive' : ' primitives') + ' built on by local components'))
  header.append(titles)
  const fresh = section.items.filter(item => item.isNew).length
  if (fresh) header.append(chip(fresh + ' new', 'ds-new'))
  header.append(verdictButton({ label: section.sourceGroup }, {
    section: true, decided: Boolean(section.reviewedAt), bucket: section.bucket, label: sectionLabel(section),
    onChoose: value => ctx.onVerdict({ type: 'section', id: section.sourceGroup }, value),
  }))
  const subsections = ui.element('div', 'ds-subs')
  subsections.dataset.shelf = board.id
  subsections.append(...board.subsections.map(sub => subsection(sub, ctx)))
  element.append(header, subsections)
  return element
}
