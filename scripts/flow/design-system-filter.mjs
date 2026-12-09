// The one compact Filter control of the Design System Sheet and its dismissible chips.
import { bucketLabels, categories } from './design-system-cards.mjs'

const ui = window.LocalhostInspector
export const verdictFilters = [['all', 'All'], ...Object.entries(bucketLabels)]

function choice(type, name, value, label, checked, count, onChange) {
  const row = ui.element('label', 'ds-filter-choice')
  const input = ui.element('input')
  input.type = type
  input.name = name
  input.value = value
  input.checked = checked
  input.onchange = () => onChange(input)
  row.append(input, ui.element('span', '', label))
  if (count !== undefined) row.append(ui.element('span', 'ds-filter-count', String(count)))
  return row
}

// Opens a small dialog under the Filter button. Every change applies immediately.
export function openFilterPopover(anchor, filters, counts, onChange) {
  const popup = ui.element('div', 'ds-filter-pop')
  popup.setAttribute('role', 'dialog')
  popup.setAttribute('aria-label', 'Filter design system')
  const search = ui.element('label', 'ds-filter-search')
  const input = ui.element('input')
  input.type = 'search'
  input.placeholder = 'Search by name'
  input.setAttribute('aria-label', 'Search by name')
  input.value = filters.query
  input.oninput = () => onChange({ query: input.value })
  search.append(ui.icon('search'), input)
  const columns = ui.element('div', 'ds-filter-columns')
  const category = ui.element('fieldset', 'ds-filter-group')
  category.append(ui.element('legend', '', 'Category'))
  const categoryInputs = []
  function chooseCategory(target) {
    let next = new Set(filters.categories)
    if (target.value === 'all') next.clear()
    else if (target.checked) next.add(target.value)
    else next.delete(target.value)
    if (next.size === categories.length) next = new Set()
    for (const box of categoryInputs) box.checked = box.value === 'all' ? !next.size : next.has(box.value)
    onChange({ categories: next })
  }
  for (const [value, label] of [['all', 'All'], ...categories]) {
    const row = choice('checkbox', 'category', value, label,
      value === 'all' ? !filters.categories.size : filters.categories.has(value), counts[value], chooseCategory)
    categoryInputs.push(row.querySelector('input'))
    category.append(row)
  }
  const verdict = ui.element('fieldset', 'ds-filter-group')
  verdict.append(ui.element('legend', '', 'Verdict'))
  for (const [value, label] of verdictFilters) {
    verdict.append(choice('radio', 'verdict', value, label, filters.verdict === value, undefined,
      target => onChange({ verdict: target.value })))
  }
  columns.append(category, verdict)
  popup.append(search, columns)
  if (counts.appComponents > 0) {
    const scope = ui.element('fieldset', 'ds-filter-group')
    scope.append(ui.element('legend', '', 'Scope'))
    scope.append(choice('checkbox', 'showAppComponents', 'app', 'Show app components', Boolean(filters.showAppComponents), counts.appComponents,
      target => onChange({ showAppComponents: target.checked })))
    popup.append(scope)
  }
  const close = ui.mountPopup(anchor, popup, rect => [rect.left, rect.bottom + 6], { below: true })
  popup.addEventListener('keydown', event => {
    if (event.key === 'Escape' || (event.key === 'Enter' && event.target === input)) {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  })
  input.focus({ preventScroll: true })
  return close
}

export function filterChip(label, onRemove) {
  const chip = ui.element('span', 'ds-filter-chip')
  const remove = ui.element('button', 'ds-filter-chip-remove')
  remove.type = 'button'
  remove.setAttribute('aria-label', 'Remove filter ' + label)
  remove.append(ui.icon('close'))
  remove.onclick = onRemove
  chip.append(ui.element('span', '', label), remove)
  return chip
}

// Every active filter as [chip label, remove], in the order the chips show.
export function activeFilters(state, drillLabel, change) {
  const list = []
  if (state.drill) list.push([drillLabel, () => change({ drill: null })])
  if (state.source) list.push([state.source, () => change({ source: null })])
  if (state.query.trim()) list.push([state.query.trim(), () => change({ query: '' })])
  for (const key of state.categories) {
    list.push([categories.find(([value]) => value === key)[1], () => {
      const next = new Set(state.categories)
      next.delete(key)
      change({ categories: next })
    }])
  }
  if (state.verdict !== 'all') list.push([verdictFilters.find(([value]) => value === state.verdict)[1], () => change({ verdict: 'all' })])
  if (state.showAppComponents) list.push(['App components', () => change({ showAppComponents: false, source: null })])
  return list
}

export function matchesFilters(item, filters, categoryOf, name) {
  if (filters.query.trim() && !name(item).toLowerCase().includes(filters.query.trim().toLowerCase())) return false
  if (filters.categories.size && !filters.categories.has(categoryOf(item))) return false
  return filters.verdict === 'all' || item.bucket === filters.verdict
}
