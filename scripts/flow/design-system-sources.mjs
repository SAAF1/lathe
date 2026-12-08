// The sidebar of the Design System view: the source list, or one component's Uses.
import { itemLabel } from './design-system-cards.mjs'

const ui = window.LocalhostInspector

export function createSourceList() {
  const element = ui.element('div', 'ds-sources')
  element.hidden = true
  const styles = ui.element('link')
  styles.rel = 'stylesheet'
  styles.href = './design-system-panels.css'
  const content = ui.element('div', 'ds-sources-content')
  element.append(styles, content)

  function sourceRows({ rows, current, onChoose }) {
    content.append(ui.element('h2', 'ds-sources-title', 'Design system'))
    const list = ui.element('ul', 'ds-source-list')
    list.setAttribute('aria-label', 'Design system sources')
    for (const row of rows) {
      const item = ui.element('li')
      const button = ui.element('button', 'ds-source-row')
      button.type = 'button'
      if (row.muted) button.dataset.muted = ''
      if (row.key === current) button.setAttribute('aria-current', 'true')
      const meta = ui.element('span', 'ds-source-meta', row.meta)
      if (row.tone) meta.dataset.tone = row.tone
      button.append(ui.element('span', 'ds-source-label', row.label), meta)
      button.onclick = () => onChoose(row.key)
      item.append(button)
      list.append(item)
    }
    content.append(list)
  }

  // Reuses the Variables detail pattern: Back, a heading, then the list of uses.
  function uses({ item, onBack }, entering) {
    const nav = ui.element('div', 'ds-uses-nav')
    const back = ui.action('Back', 'chevronRight', onBack)
    back.classList.add('li-var-back', 'ds-back')
    nav.append(back, ui.element('span', 'ds-crumb', 'Design system › ' + item.sourceGroup))
    const header = ui.element('div', 'ds-uses-head')
    header.append(ui.element('h2', 'ds-uses-name', itemLabel(item)))
    if (item.source && item.source !== item.sourceGroup) header.append(ui.element('code', 'ds-uses-source', item.source))
    const heading = ui.element('div', 'ds-uses-heading')
    heading.append(ui.element('h3', '', 'Uses'), ui.element('span', 'ds-source-meta',
      item.uses + ' · ' + item.files + (item.files === 1 ? ' file' : ' files')))
    const list = ui.element('ul', 'ds-uses-list')
    list.setAttribute('aria-label', 'Uses of ' + itemLabel(item))
    for (const location of item.locations ?? []) list.append(ui.element('li', 'ds-use-row', location))
    content.append(nav, header, heading, list)
    if ((item.locations?.length ?? 0) < item.files) {
      content.append(ui.element('p', 'ds-uses-note', 'The source scan records the first ' + item.locations.length + ' locations.'))
    }
    if (entering) back.focus({ preventScroll: true })
  }
  let showingUses = false

  return {
    element,
    render(model) {
      const refocus = element.getRootNode().activeElement?.closest?.('.ds-source-row')?.textContent
      content.replaceChildren()
      if (model.error) content.append(ui.element('h2', 'ds-sources-title', 'Design system'), ui.element('p', 'ds-uses-note', model.error))
      else if (model.item) uses(model, !showingUses)
      else sourceRows(model)
      showingUses = Boolean(model.item && !model.error)
      if (refocus && !model.item) [...content.querySelectorAll('.ds-source-row')].find(row => row.textContent === refocus)?.focus({ preventScroll: true })
    },
  }
}
