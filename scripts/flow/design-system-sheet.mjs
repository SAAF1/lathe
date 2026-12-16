// The Design System Sheet: live boards from /api/design-system, filters, verdicts and feedback.
import { renderBoard } from './design-system-boards.mjs'
import { categories, categoryOf, itemLabel, itemVerdict, locationsBoard, replacement, sectionLabel, verdictButton, bucketLabels } from './design-system-cards.mjs'
import { createSheetFeedback } from './design-system-feedback.mjs'
import { inspectSpecimenAt, placePreviews, resetEmptyPreviews, restoreAppInspector } from './design-system-frames.mjs'
import { createSheetCanvas } from './design-system-canvas.mjs'
import { activeFilters, filterChip, matchesFilters, openFilterPopover } from './design-system-filter.mjs'
import { createDesignSystemLayers } from './design-system-layers.mjs'
import { createLivePhoto } from './design-system-live-photo.mjs'
import { boardModel, layerTree } from './design-system-model.mjs'
import { createShelves } from './design-system-shelves.mjs'
import { createSourceList } from './design-system-sources.mjs'
import { createLensPill } from './lens-pill.mjs'

const ui = window.LocalhostInspector
const handBuilt = 'Possible hand-built'
// Roll-up boards (design-system-groups.mjs) follow the app's own kits and folders.
const catchAll = new Set(['Icons', 'Feature-specific', 'Third-party'])
const modeKey = 'inspectorDesignSystemMode'

function shadowStyles(...sheets) {
  const base = ui.element('style')
  base.textContent = ui.tokens + ui.styles
  return [base, ...sheets.map(href => Object.assign(ui.element('link'), { rel: 'stylesheet', href }))]
}

async function request(path, body) {
  const response = await fetch('./api/design-system' + path, body && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !result?.ok) throw Error(result?.error ?? 'The design system service did not respond.')
  return result.value
}

export function createDesignSystemSheet({ viewport, dock, onClose, onOpenFrame, frames = [], appViewport = null, livePhotoInspect = false, replayPolicy = {} }) {
  const host = ui.element('section', 'ds-sheet-host')
  host.id = 'design-system-sheet'
  host.hidden = true
  host.setAttribute('aria-label', 'Design system sheet')
  const root = host.attachShadow({ mode: 'open' })
  const toolbar = ui.element('div', 'ds-toolbar')
  const filters = ui.element('div', 'ds-filters')
  const filterButton = ui.element('button', 'ds-filter-button')
  filterButton.type = 'button'
  filterButton.setAttribute('aria-haspopup', 'dialog')
  filterButton.setAttribute('aria-expanded', 'false')
  filterButton.append(ui.icon('launcherSliders'), ui.element('span', '', 'Filter'))
  const chips = ui.element('div', 'ds-chip-row')
  filters.append(filterButton, chips)
  const status = ui.element('p', 'ds-status')
  status.setAttribute('role', 'status')
  const stage = ui.element('div', 'ds-stage')
  const boards = ui.element('div', 'ds-boards')
  stage.append(boards)
  // The same [Canvas | Grid] pill and column slider as the workspace, with the sheet's own column setting.
  const lens = createLensPill(ui, boards, { onChooseLens: mode => setMode(mode), columns: { defaultColumns: 2, storageKey: 'inspectorDesignSystemColumns' } })
  lens.setVisible(true)
  const camera = createSheetCanvas({
    stage, plane: boards, zoomSelect: document.querySelector('#zoom-preset'),
    onPanStart: () => { closeFilter?.(); ui.closeMenu() },
  })
  const controls = ui.element('div', 'ds-view-controls')
  controls.append(lens.pill)
  // The app's whole component sheet (componentsUrl or the generated kitchen sink), opened live in a new tab.
  const sheetLink = Object.assign(ui.element('a', 'ds-sheet-link', 'Component sheet'), { target: '_blank', rel: 'noopener', hidden: true })
  toolbar.append(filters, status, sheetLink, controls)
  root.append(...shadowStyles('./lens-pill.css', './design-system-sheet.css', './design-system-foundations.css'), toolbar, stage)
  // The workspace canvas pans on wheel; the sheet owns its own scrolling and zoom.
  host.addEventListener('wheel', event => event.stopPropagation())
  ui.bindTooltips(root)
  viewport.append(host)

  // Command-click on a live Vite specimen or component sheet frame opens that element in the normal right-hand Design panel.
  // On an in-app photo it turns that card into the live component in place (one card at a time).
  stage.addEventListener('click', event => {
    if (!(event.metaKey || event.ctrlKey)) return
    if (livePhoto.handleClick(event)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const slot = event.target?.closest?.('.ds-preview-frame')
    const frame = slot?.querySelector?.('.ds-preview-iframe')
    if (!frame || !inspectSpecimenAt(frame, event.clientX, event.clientY, dock)) return
    event.preventDefault()
    event.stopPropagation()
  }, true)

  const feedback = createSheetFeedback(dock, () => shadowStyles('./design-system-sheet.css', './design-system-panels.css'))
  const sources = createSourceList()
  const layers = createDesignSystemLayers({ onReveal: id => revealFrame(id) })
  const shelves = createShelves()
  const livePhoto = createLivePhoto({ dock, frames, viewport: appViewport, enabled: livePhotoInspect, replayPolicy, layers, findItem: id => findItem(id) })
  const state = { sheet: null, error: null, loading: null, query: '', categories: new Set(), verdict: 'all',
    showAppComponents: false, source: null, drill: null, selected: null, mode: 'canvas' }
  try { state.mode = ['grid', 'column'].includes(sessionStorage.getItem(modeKey)) ? 'grid' : 'canvas' } catch {}
  let closeFilter = null

  const sections = () => state.sheet?.sections ?? []
  const uiKitSection = section => section.items.some(item => item.type === 'component') &&
    section.sourceGroup !== handBuilt && !catchAll.has(section.sourceGroup) &&
    (/(?:^|\/)(?:ui|primitives)$/i.test(section.sourceGroup) || section.sourceGroup.startsWith('@') || !section.sourceGroup.includes('/'))
  const appComponentSection = section => {
    if (!section.items.some(item => item.type === 'component')) return false
    if (section.sourceGroup === 'Feature-specific') return true
    if (section.sourceGroup === handBuilt || catchAll.has(section.sourceGroup) || uiKitSection(section)) return false
    return sections().some(uiKitSection)
  }
  const activeSections = () => state.showAppComponents ? sections() : sections().filter(section => !appComponentSection(section))
  const appComponentCount = () => sections().filter(appComponentSection).reduce((sum, section) => sum + section.items.length, 0)
  const allItems = () => activeSections().flatMap(section => section.items)
  const findItem = id => sections().flatMap(section => section.items).find(item => item.id === id)
  const inSource = (item, key) => !key || item.sourceGroup === key
  const visible = (item, filtersOnly = false) => matchesFilters(item, state, categoryOf, itemLabel) &&
    (filtersOnly || ((!state.drill || item.id === state.drill) && inSource(item, state.source)))

  function orderedSections() {
    const uses = section => section.items.reduce((sum, item) => sum + (item.uses ?? 0), 0)
    const rank = section => section.sourceGroup === handBuilt ? 3 : catchAll.has(section.sourceGroup) ? 2
      : section.items.some(item => item.type === 'component') ? 0 : 1
    return [...activeSections()].sort((a, b) => rank(a) - rank(b) || uses(b) - uses(a))
  }

  function labelFor(id) {
    if (sections().some(section => section.sourceGroup === id)) return id + ' · section'
    const item = findItem(id)
    return item && itemLabel(item) + ' · ' + item.sourceGroup
  }

  function replacements(item) {
    const sameKind = other => other.type === item.type && (item.type !== 'token' || other.category === item.category)
    const names = allItems().filter(other => sameKind(other) && other.id !== item.id &&
      (other.name === item.name || other.bucket === 'use')).map(other => other.sourceGroup + ' ' + itemLabel(other))
    return [...new Set(names)].slice(0, 24)
  }

  async function setVerdict(target, bucket, replaceWith) {
    const own = target.type === 'item' && findItem(target.id)
    const keep = bucket === 'phase-out' && replaceWith === undefined && own?.verdictSource === 'item' ? own.replaceWith : null
    status.textContent = ''
    try {
      state.sheet = await request('/verdict', { targetType: target.type, targetId: target.id, bucket,
        replaceWith: bucket === 'phase-out' ? replaceWith ?? keep : null })
    } catch (error) { status.textContent = 'Verdict not saved: ' + error.message }
    render()
  }

  async function postComment(text) {
    // The selection can change while the comment is in flight; the thread belongs to its own target.
    const targetId = state.selected.id
    const thread = await request('/comment', { targetId, author: { role: 'human', name: 'Human' }, text })
    state.sheet.threads[targetId] = thread
    renderFeedback()
  }

  function select(target) {
    if (state.selected?.id !== target?.id) feedback.clearDraft()
    state.selected = target
    render()
    feedback.show()
  }

  function setMode(mode) {
    state.mode = mode
    try { sessionStorage.setItem(modeKey, mode) } catch {}
    render()
  }

  function change(next) {
    Object.assign(state, next)
    render()
  }

  filterButton.onclick = () => {
    if (closeFilter && filterButton.getAttribute('aria-expanded') === 'true') { closeFilter(); return }
    const counts = {
      ...Object.fromEntries([['all', allItems().length], ...categories.map(([key]) =>
        [key, allItems().filter(item => categoryOf(item) === key).length])]),
      appComponents: appComponentCount(),
    }
    closeFilter = openFilterPopover(filterButton, state, counts, change)
  }

  function renderChips() {
    const drilled = state.drill && findItem(state.drill)
    const list = activeFilters(state, drilled && itemLabel(drilled), change)
    chips.replaceChildren(...list.map(([label, remove]) => filterChip(label, () => { remove(); filterButton.focus() })))
  }

  function renderSources() {
    if (state.error) return sources.render({ error: state.error })
    const item = state.drill && findItem(state.drill)
    if (item) return sources.render({ item, onBack: () => change({ drill: null }) })
    const count = key => allItems().filter(entry => inSource(entry, key) && visible(entry, true)).length
    const rows = [{ key: null, label: 'All', meta: String(count(null)) }]
    for (const section of orderedSections()) {
      const matching = count(section.sourceGroup)
      // A filter such as Colors leaves only the sources that have matches (and the chosen one).
      if (!matching && section.sourceGroup !== state.source) continue
      const fresh = section.items.filter(entry => entry.isNew).length
      const meta = section.reviewedAt ? bucketLabels[section.bucket] : (fresh ? fresh + ' new · ' : '') + matching
      rows.push({ key: section.sourceGroup, label: section.sourceGroup, meta, tone: section.reviewedAt && section.bucket,
        muted: catchAll.has(section.sourceGroup) })
    }
    sources.render({ rows, current: state.source, onChoose: key => change({ source: key, drill: null }) })
  }

  function selectedTarget() {
    const id = state.selected?.id
    const section = state.selected?.type === 'section' && sections().find(row => row.sourceGroup === id)
    const item = state.selected?.type === 'item' && findItem(id)
    if (!section && !item) return null
    const target = { id, label: labelFor(id) }
    const verdict = section
      ? verdictButton({ label: id }, { section: true, decided: Boolean(section.reviewedAt), bucket: section.bucket,
        label: sectionLabel(section), onChoose: value => setVerdict(state.selected, value) })
      : itemVerdict(item, value => setVerdict(state.selected, value))
    // A phase-out replacement is chosen here, beside the verdict, so canvas frames keep one fixed size.
    const replace = item && replacement(item, { replacements, onVerdict: setVerdict })
    if (!replace) return { target, verdict }
    const group = document.createDocumentFragment()
    group.append(verdict, replace)
    return { target, verdict: group }
  }

  function renderFeedback() {
    if (!state.sheet) return
    const chosen = selectedTarget()
    feedback.render({ target: chosen?.target ?? null, verdict: chosen?.verdict, threads: state.sheet.threads, labelFor,
      onPost: postComment, onSelect: id => select({ type: sections().some(row => row.sourceGroup === id) ? 'section' : 'item', id }) })
  }

  // Rebuilt boards keep keyboard focus on the same control of the same card or board.
  function focusKey() {
    const node = root.activeElement
    const owner = node?.closest('[data-item-id], [data-source]')
    return owner && [owner.dataset.itemId ?? owner.dataset.source, node.className]
  }

  const openedSubsections = new Set()
  function render() {
    const focused = focusKey()
    lens.setLens(state.mode)
    stage.dataset.mode = boards.dataset.mode = state.mode
    camera.setEnabled(state.mode === 'canvas')
    renderChips()
    filterButton.toggleAttribute('data-active', Boolean(chips.childElementCount))
    renderSources()
    renderFeedback()
    if (!state.sheet) {
      livePhoto.close()
      boards.replaceChildren(ui.element('p', 'ds-empty', state.error ?? 'Reading the design system…'))
      return
    }
    const ctx = { onOpenFrame, selectedId: state.selected?.id, onSelect: select, onVerdict: setVerdict,
      hasQuery: Boolean(state.query?.trim()), openedSubsections,
      modes: state.sheet.foundations?.modes ?? [], allRamps: state.sheet.foundations?.ramps ?? [],
      onUses: item => {
        if (state.selected?.id !== item.id) feedback.clearDraft()
        change({ drill: item.id, selected: { type: 'item', id: item.id } })
      } }
    const model = boardModel(state.sheet, orderedSections(), item => visible(item))
    const next = model.map(board => renderBoard(board, ctx))
    const drilled = state.drill && findItem(state.drill)
    if (drilled?.locations?.length) next.push(locationsBoard(drilled))
    if (!next.length) next.push(ui.element('p', 'ds-empty', 'Nothing matches these filters.'))
    // New boards go in before the old ones leave, so live previews move without reloading.
    const old = [...boards.children]
    boards.append(...next)
    placePreviews(boards, dock, { scrollRoot: stage })
    livePhoto.reattach(next)
    for (const node of old) node.remove()
    // Shelf widths change only with the visible frames, never with a verdict or a selection.
    const signature = JSON.stringify(model.map(board => [board.id, board.subsections.map(sub => [sub.id, (sub.frames ?? sub.tokens).map(entry => entry.id)])]))
    shelves.apply(boards, signature + (drilled ? '\n' + drilled.id : ''), { canvas: state.mode === 'canvas', viewportWidth: stage.clientWidth })
    layers.render(layerTree(model))
    if (focused) {
      const owner = [...boards.querySelectorAll('[data-item-id], [data-source]')]
        .find(node => (node.dataset.itemId ?? node.dataset.source) === focused[0])
      const match = owner?.matches('.' + focused[1].split(' ')[0]) ? owner : owner?.querySelector('.' + focused[1].split(' ')[0])
      match?.focus({ preventScroll: true })
    }
  }

  async function load() {
    resetEmptyPreviews()
    state.loading ??= request('').then(sheet => {
      state.sheet = sheet
      state.error = null
      if (state.drill && !findItem(state.drill)) state.drill = null
      const page = sheet.previewSources?.components
      sheetLink.hidden = !page
      if (page) sheetLink.href = page.url
      const storybook = sheet.previewSources?.storybook
      if (storybook?.error) status.textContent = 'Storybook previews unavailable: ' + storybook.error
    })
      .catch(error => { state.error = 'Design system unavailable: ' + error.message })
      .finally(() => { state.loading = null; if (!host.hidden) render() })
    return state.loading
  }

  // Pans the canvas (or scrolls Grid mode) to a board, sub-section or frame; focus stays where it is.
  function revealFrame(id) {
    const target = boards.querySelector('[data-frame-id="' + CSS.escape(id) + '"]')
    if (!target) return false
    const container = target.closest('details.ds-sub-collapsible')
    if (container && !container.open) {
      container.open = true
      openedSubsections.add(container.dataset.frameId)
    }
    const box = target.getBoundingClientRect()
    if (state.mode === 'canvas') {
      const scale = camera.camera.scale, origin = boards.getBoundingClientRect()
      camera.reveal({ x: (box.left - origin.left) / scale, y: (box.top - origin.top) / scale, width: box.width / scale, height: box.height / scale })
    } else stage.scrollTo({ top: stage.scrollTop + box.top - stage.getBoundingClientRect().top - 12, behavior: 'smooth' })
    target.toggleAttribute('data-revealed', true)
    setTimeout(() => target.removeAttribute('data-revealed'), 1200)
    return true
  }

  return {
    sourceList: sources.element,
    layersPanel: layers.element,
    revealFrame,
    get active() { return !host.hidden },
    open() {
      if (!host.hidden) return
      host.hidden = false
      document.body.toggleAttribute('data-design-system-sheet', true)
      camera.setActive(true)
      feedback.setVisible(true)
      render()
      void load()
    },
    close() {
      if (host.hidden) return
      closeFilter?.()
      ui.closeMenu()
      host.hidden = true
      camera.setActive(false)
      document.body.removeAttribute('data-design-system-sheet')
      feedback.setVisible(false)
      livePhoto.close()
      restoreAppInspector(dock)
      onClose?.()
    },
  }
}
