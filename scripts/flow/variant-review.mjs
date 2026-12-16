// biome-ignore-all lint/style/noExcessiveLinesPerFile: The review surface owns the card window, selection and section lifecycle together.
import { rowWindow } from './virtual-list.mjs'
import { isSketchShortcutExcluded } from './sketch-toolbar.mjs'
import { createAttentionQueue } from './variant-queue.mjs'
import { createFeedbackRail } from './variant-review-feedback.mjs'
import { createMarkOverlay } from './variant-review-marks.mjs'
import {
  buildGlassCardHead, buildOrientationNode, buildPreviewSurface, countPageComments,
  createBottomDock, createReviewStore, syncCardBadge,
} from './variant-review-store.mjs'
import { createLensPill } from './lens-pill.mjs'
import { variantSectionName } from './variant-sections.mjs'

const MARK_HIT_SEL = '.vr-reaction-strip, .vr-comment-box, .vr-pin-mark, .variant-review-box, .vr-vector-mark, .vr-vector-tag, .vr-text-mark, .vr-text-input, .vr-page-comment-badge, .vr-bottom-dock, .variant-focus-bar, .vr-lens-pill'
const TOOL_KEYS = { C: 'comment', R: 'rectangle', 'Shift+L': 'arrow', L: 'line', T: 'text' }
// Comments typed in Lathe are the reviewer's own words.
export const REVIEWER = { name: 'Reviewer', role: 'human', initials: 'RV' }

export function createVariantReview(viewport, frames, {
  dock, onSelectSection, onChooseLens, onFocusCanvasVariant, onHoverCanvasVariant,
  onSelectSketch, onHoverSketch, onMarksChange, onAnnotationsChange, onActiveMarkChange, onHoverMarkChange, getSketchCallsigns,
}) {
  const ui = window.LocalhostInspector, editable = document.body.hasAttribute('data-canvas-editor'), store = createReviewStore({ getExtraCallsigns: getSketchCallsigns })
  const navigation = ui.element('nav', 'variant-review-navigation')
  navigation.setAttribute('aria-label', 'Variant sections')
  const element = ui.element('section', 'variant-review')
  element.id = 'variant-review'; element.setAttribute('aria-label', 'Variants'); element.hidden = true

  let activeTool = null, annotationsVisible = true
  const lensPill = createLensPill(ui, element, { onChooseLens: lens => onChooseLens?.(lens) })
  const bottomDock = createBottomDock(ui, {
    editable, onToggleMarks: () => setAnnotationsVisible(!annotationsVisible), onChooseTool: tool => setActiveTool(tool),
  })
  const groups = ui.element('div', 'variant-review-groups')
  element.append(groups, bottomDock.dock)
  viewport.append(element, lensPill.pill)

  const collapsed = new Set(), overlays = new Map()
  const gridWindows = [], locations = new Map(), mountedCards = new Map()
  let windowed = false
  let keyboardOrder
  let sections = new Map(), activity = new Map(), workingJobs = [], canvasSketches = []
  let activeMarkId = null, focusedVariantId = null, lastLoggedFocusId = null
  let lastSelection = null
  let sectionKey = '', activeFilterKey = null, dirty = true, scroll = 0, canvasFocusEntries = null

  const queue = createAttentionQueue(ui, navigation, {
    editable, onSelect: key => onSelectSection?.(key),
    onSettle: async (key, name, settled) => {
      try { await store.mutateMark({ action: 'settleSection', sectionKey: key, section: name, settled }); renderQueue() }
      catch (error) { feedbackRail.setError(error.message) }
    },
  })
  const renderQueue = () => queue.render({ sections, activeKey: activeFilterKey, store, activity, working: workingJobs })
  function visibleVariants() {
    if (canvasFocusEntries) return canvasFocusEntries
    const list = []
    for (const [key, { entries }] of sections) if (!sectionKey || sectionKey === key) for (const entry of entries) list.push(entry)
    return list
  }
  const badgeHandlers = {
    onClick: id => { setActiveMark(null); feedbackRail.openFloating(); focusVariant(id, { scrollRail: true }) },
    onHover: id => setHoverVariant(id),
  }
  // Official screens (`screen:<frameId>`) list first on the whole canvas; a section filter shows
  // only the screen being commented on. Detached or unreadable screens say so in the rail.
  function railScreens() {
    const unfiltered = !canvasFocusEntries && !sectionKey
    return store.screens().filter(item => unfiltered || item.id === focusedVariantId).map(item => ({
      id: item.id, label: item.label, question: null, marks: item.marks ?? [], comments: item.comments ?? [],
      detached: Boolean(item.detached), invalidMarks: Boolean(item.invalidMarks),
    }))
  }
  // A refusal (such as an unreadable screen) stays shown until the next successful save.
  let railError = null
  let deferredRender = false
  let pendingDraft = null
  const hasGridDraft = () => [...overlays.values()].some(overlay => overlay.hasDraft())
  function flushDeferredRender() {
    if (!deferredRender || element.hidden || hasGridDraft()) return
    deferredRender = false
    render()
  }
  function renderIfIdle() {
    if (element.hidden) return
    if (hasGridDraft()) { deferredRender = true; return }
    render()
  }
  function reportError(message) {
    railError = message
    feedbackRail.openFloating()
    feedbackRail.setError(message)
  }
  function syncFeedbackRail() {
    feedbackRail.setEntries([...railScreens(), ...visibleVariants().map(item => {
      const meta = store.variant(item.id)
      return { id: item.id, label: item.label, question: meta?.question ?? null, marks: meta?.marks ?? [], comments: meta?.comments ?? [] }
    })], focusedVariantId, activeMarkId, canvasSketches)
    if (railError) feedbackRail.setError(railError)
  }
  const feedbackRail = createFeedbackRail(dock, {
    editable, onHoverVariant: id => setHoverVariant(id), onHoverMark: (_, id) => setHoverMark(id),
    onFocusVariant: id => { focusVariant(id, { scrollCard: true, scrollRail: false }); if (canvasFocusEntries || element.hidden) onFocusCanvasVariant?.(id) },
    onSelectMark: (vid, mid) => { focusVariant(vid, { scrollCard: true, scrollRail: false }); if (canvasFocusEntries || element.hidden) onFocusCanvasVariant?.(vid); setActiveMark(mid) },
    onUpdateMark: (variantId, markId, patch) => runMutation({ action: 'update', variantId, markId, ...patch }),
    onDeleteMark: (variantId, markId) => runMutation({ action: 'delete', variantId, markId }),
    onReactComment: (variantId, commentId, reaction) => runMutation({ action: 'reactComment', variantId, commentId, reaction }),
    onDeleteComment: (variantId, commentId) => runMutation({ action: 'deleteComment', variantId, commentId }),
    onComment: (variantId, comment) => addComment(variantId, comment),
    onSelectSketch: id => onSelectSketch?.(id), onHoverSketch: id => onHoverSketch?.(id),
    onTabActivated: () => { void refreshReviewContext() },
  })
  async function refreshReviewContext() {
    if (!await store.loadAll()) return
    renderQueue(); renderIfIdle(); onMarksChange?.(null); syncFeedbackRail()
  }
  function addComment(variantId, { markId, parentId, body }) {
    return runMutation({ action: 'comment', variantId, body, author: REVIEWER,
      ...(markId ? { markId } : {}), ...(parentId ? { parentId } : {}) })
  }
  async function runMutation(body, options) {
    try {
      const { value } = await store.mutateMark(body, options)
      railError = null
      if (body.action === 'add' && value?.mark?.id) activeMarkId = value.mark.id
      if (body.action === 'delete' && activeMarkId === body.markId) activeMarkId = null
      if (!element.hidden) {
        overlays.get(body.variantId)?.render()
        syncCardBadge(ui, groups, body.variantId, countPageComments(store.variant(body.variantId)), badgeHandlers)
      }
      onMarksChange?.(body.variantId); onActiveMarkChange?.(activeMarkId); syncFeedbackRail()
      return value
    } catch (error) { feedbackRail.setError(error.message); throw error }
  }

  function logFocus(variantId) {
    if (!editable || lastLoggedFocusId === variantId) return
    lastLoggedFocusId = variantId
    lastSelection = null
    void store.mutateMark({ action: 'focus', variantId }).catch(() => {})
  }
  function selectCanvasElement(variantId, element) {
    if (!editable) return
    const key = element ? JSON.stringify([variantId, element]) : null
    if (lastSelection === key) return
    lastSelection = key
    if (element) void store.mutateMark({ action: 'selectElement', variantId, element }).catch(() => {})
  }
  function ensureVariantSection(variantId) {
    if (!variantId || visibleVariants().some(item => item.id === variantId)) return
    for (const [key, section] of sections) {
      if (!section.entries.some(item => item.id === variantId)) continue
      sectionKey = key
      if (canvasFocusEntries) canvasFocusEntries = section.entries
      syncFeedbackRail()
      hydrateSection(key)
      return
    }
  }
  function focusVariant(variantId, { scrollCard = false, scrollRail = true, log = true } = {}) {
    if (!variantId) return
    focusedVariantId = variantId
    ensureVariantSection(variantId)
    if (scrollCard && !element.hidden && locations.has(variantId)) revealGridCard(variantId)
    for (const tile of groups.querySelectorAll('.variant-review-card')) {
      const focused = tile.dataset.variantId === variantId
      tile.toggleAttribute('data-focused', focused)
      tile.tabIndex = focused ? 0 : -1
      const titleWrap = tile.querySelector('.variant-review-card-title')
      const dot = titleWrap?.querySelector('.variant-review-focus-dot')
      if (focused && titleWrap && !dot) titleWrap.prepend(ui.element('span', 'variant-review-focus-dot'))
      else if (!focused && dot) dot.remove()
    }
    feedbackRail.focusVariant(variantId, { scroll: scrollRail })
    if (scrollCard && !element.hidden) {
      groups.querySelector(`.variant-review-card[data-variant-id="${CSS.escape(variantId)}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
    if (log) logFocus(variantId)
  }

  function setHoverVariant(variantId) {
    for (const tile of groups.querySelectorAll('.variant-review-card')) tile.toggleAttribute('data-hover-card', Boolean(variantId) && tile.dataset.variantId === variantId)
    if (canvasFocusEntries) onHoverCanvasVariant?.(variantId)
  }
  function setHoverMark(markId) { for (const o of overlays.values()) o.syncHover(markId); onHoverMarkChange?.(markId); feedbackRail.setHoverMark(markId) }
  function setActiveMark(markId, { scroll = false } = {}) {
    if (activeMarkId === markId) {
      if (scroll && markId) feedbackRail.setActiveMark(activeMarkId, { scroll: true })
      return
    }
    activeMarkId = markId
    for (const o of overlays.values()) o.syncActive()
    onActiveMarkChange?.(activeMarkId); feedbackRail.setActiveMark(activeMarkId, { scroll })
  }
  function setAnnotationsVisible(visible) {
    annotationsVisible = Boolean(visible)
    element.toggleAttribute('data-marks-hidden', !annotationsVisible)
    document.body.toggleAttribute('data-annotations-hidden', !annotationsVisible)
    bottomDock.setMarksVisible(annotationsVisible); onAnnotationsChange?.(annotationsVisible)
    if (!annotationsVisible && activeMarkId) setActiveMark(null)
  }
  function setActiveTool(tool) {
    activeTool = editable && tool ? tool : null
    if (activeTool && !annotationsVisible) setAnnotationsVisible(true)
    if (activeTool && activeMarkId) setActiveMark(null)
    bottomDock.setActiveTool(activeTool); element.toggleAttribute('data-mark-mode', Boolean(activeTool))
    if (activeTool) element.dataset.markTool = activeTool
    else { delete element.dataset.markTool; for (const overlay of overlays.values()) overlay.clearDraft() }
  }
  element.addEventListener('pointerdown', event => {
    const onMark = Boolean(event.target.closest(MARK_HIT_SEL))
    if (activeMarkId && !onMark) setActiveMark(null)
    if (feedbackRail.floating && !onMark && !event.metaKey) feedbackRail.dismissFloating()
  })

  function card(item, inFlowShell = false) {
    const focused = focusedVariantId === item.id
    const tile = ui.element('div', inFlowShell ? 'variant-review-card is-flow-step' : 'variant-review-card')
    tile.dataset.variantId = item.id
    if (focused) tile.setAttribute('data-focused', '')
    tile.tabIndex = focused ? 0 : -1
    tile.title = [item.label, item.note].filter(Boolean).join(' · ')
    const preview = buildPreviewSurface(ui, item.snapshot ?? item.photo)
    const overlay = createMarkOverlay(preview, item.id, {
      editable, variantLabel: item.label,
      getMarks: () => store.marksOf(item.id), getNextCallsign: () => store.nextCallsign(),
      getActiveTool: () => activeTool, getActiveMarkId: () => activeMarkId,
      onHoverMark: (_, markId) => setHoverMark(markId),
      onSelectMark: (variantId, markId) => { feedbackRail.openFloating(); focusVariant(variantId, { scrollRail: true }); setActiveMark(markId) },
      onSaveMark: (variantId, payload) => {
        setActiveTool(null); if (!annotationsVisible) setAnnotationsVisible(true)
        feedbackRail.openFloating(); focusVariant(variantId, { scrollRail: true, log: false })
        return runMutation({ action: 'add', variantId, ...payload })
      },
      onUpdateMark: (variantId, markId, patch) => runMutation({ action: 'update', variantId, markId, ...patch }),
      onDeleteMark: (variantId, markId) => runMutation({ action: 'delete', variantId, markId }),
      onComment: (variantId, comment) => addComment(variantId, comment),
      onError: message => reportError(message),
      onDraftSettled: () => flushDeferredRender(),
      onRecoverDraft: draft => {
        const next = overlays.get(draft.variantId)
        if (next) next.restoreDraft(draft, { focus: true })
        else pendingDraft = draft
      },
    })
    overlays.set(item.id, overlay)
    tile.addEventListener('click', event => {
      if (activeTool || event.target.closest(MARK_HIT_SEL)) return
      if (event.metaKey) feedbackRail.openFloating()
      focusVariant(item.id, { scrollRail: true })
    })
    tile.append(buildGlassCardHead(ui, item, {
      focused, pageCommentCount: countPageComments(store.variant(item.id)),
      onClickPageComments: badgeHandlers.onClick, onHoverPageComments: badgeHandlers.onHover,
    }), preview)
    return tile
  }

  function buildGrid(items, inShell = false) {
    const grid = ui.element('div', inShell ? 'variant-review-grid variant-review-flow-shell' : 'variant-review-grid')
    if (!windowed) {
      for (const item of items) grid.append(card(item, inShell))
    } else {
      const group = { grid, items, inShell }
      grid.style.position = 'relative'
      gridWindows.push(group)
      items.forEach((item, index) => locations.set(item.id, { group, index }))
    }
    return grid
  }

  function layoutGridWindows(restoreScroll) {
    if (!windowed || element.hidden) return
    const columns = Number(element.dataset.columns) || 1
    for (const group of gridWindows) {
      const { grid, inShell } = group
      group.open = !grid.closest('.variant-review-body').hidden
      if (!group.open) continue
      const style = getComputedStyle(grid)
      const gap = parseFloat(style.columnGap) || 0
      const inset = parseFloat(style.paddingLeft) || 0
      const width = (grid.clientWidth - 2 * inset - (columns - 1) * gap) / columns
      // Reserve room for the fixed-aspect preview, title, optional note and padding.
      const pitch = Math.ceil(width * 10 / 16 + (inShell ? 44 : 58) + gap)
      Object.assign(group, { columns, gap, inset, width, pitch })
    }
    for (const { open, grid, items, pitch, gap } of gridWindows) {
      if (!open) continue
      grid.style.height = (Math.ceil(items.length / columns) * pitch - gap) + 'px'
      grid.style.boxSizing = 'content-box'
    }
    if (Number.isFinite(restoreScroll)) element.scrollTop = restoreScroll
    const origin = element.getBoundingClientRect().top - element.scrollTop
    for (const group of gridWindows) {
      if (group.open) group.top = group.grid.getBoundingClientRect().top - origin + group.inset
    }
    updateGridWindow()
  }

  function updateGridWindow() {
    if (!windowed || element.hidden) return
    const wanted = new Map()
    const scrollTop = element.scrollTop, height = element.clientHeight
    for (const group of gridWindows) {
      if (!group.open) continue
      const { items, columns, pitch, top } = group
      const [start, end] = rowWindow(Math.ceil(items.length / columns), pitch, 1,
        scrollTop - top, height)
      for (let i = start * columns; i < Math.min(end * columns, items.length) && wanted.size < 60; i++) {
        wanted.set(items[i].id, locations.get(items[i].id))
      }
    }
    for (const [id, tile] of mountedCards) {
      if (wanted.has(id) || overlays.get(id)?.hasDraft()) continue
      overlays.get(id)?.destroy()
      overlays.delete(id)
      tile.remove()
      mountedCards.delete(id)
    }
    let hasTabStop = false
    for (const [id, { group, index }] of wanted) {
      let tile = mountedCards.get(id)
      if (!tile) {
        tile = card(group.items[index], group.inShell)
        group.grid.append(tile)
        mountedCards.set(id, tile)
        overlays.get(id).render()
      }
      hasTabStop ||= id === focusedVariantId
      tile.tabIndex = id === focusedVariantId ? 0 : -1
      Object.assign(tile.style, { position: 'absolute', boxSizing: 'border-box', width: group.width + 'px',
        top: (group.inset + Math.floor(index / group.columns) * group.pitch) + 'px',
        left: (group.inset + (index % group.columns) * (group.width + group.gap)) + 'px' })
    }
    if (!hasTabStop && wanted.size) mountedCards.get(wanted.keys().next().value).tabIndex = 0
  }

  function revealGridCard(id) {
    const { group, index } = locations.get(id)
    if (!group.open) group.grid.closest('.variant-review-group').querySelector('.variant-review-disclosure').click()
    const top = group.top + Math.floor(index / group.columns) * group.pitch
    if (top < element.scrollTop || top + group.pitch > element.scrollTop + element.clientHeight) element.scrollTop = top
    updateGridWindow()
  }

  element.addEventListener('scroll', updateGridWindow, { passive: true })
  new ResizeObserver(layoutGridWindows).observe(element)
  new MutationObserver(layoutGridWindows).observe(element, { attributes: true, attributeFilter: ['data-columns'] })

  groups.addEventListener('keydown', event => {
    const tile = event.target.closest('.variant-review-card')
    if (event.target !== tile || !tile || event.metaKey || event.ctrlKey || event.altKey) return
    keyboardOrder ??= windowed ? gridWindows.filter(group => group.open).flatMap(group => group.items.map(item => item.id)) :
      [...groups.querySelectorAll('.variant-review-body:not([hidden]) .variant-review-card')].map(card => card.dataset.variantId)
    const ids = keyboardOrder
    const index = ids.indexOf(tile.dataset.variantId)
    const columns = Number(element.dataset.columns) || 1
    let target
    switch (event.key) {
      case 'ArrowDown': target = index + columns; break
      case 'ArrowUp': target = index - columns; break
      case 'ArrowRight': target = index + 1; break
      case 'ArrowLeft': target = index - 1; break
      case 'Home': target = 0; break
      case 'End': target = ids.length - 1; break
      case 'Enter':
      case ' ': event.preventDefault(); tile.click(); return
      default: return
    }
    event.preventDefault()
    const id = ids[target]
    if (!id) return
    focusVariant(id, { scrollCard: true })
    groups.querySelector('.variant-review-card[data-focused]')?.focus({ preventScroll: true })
  })

  function renderSubgroup(children) {
    const flowBuckets = Map.groupBy(children, item => (item.id.includes('~') ? item.id.split('~')[0] : null))
    if (![...flowBuckets.entries()].some(([flowId, list]) => flowId && list.length > 1)) {
      return buildGrid(children)
    }
    const wrap = ui.element('div', 'variant-review-flow-stack')
    for (const [flowId, list] of flowBuckets) {
      const inShell = Boolean(flowId && list.length > 1)
      wrap.append(buildGrid(list, inShell))
    }
    return wrap
  }

  function hydrateSection(key) {
    if (!key || !store.ensureSectionLoaded) return
    void Promise.resolve(store.ensureSectionLoaded(key)).then(ok => {
      if (!ok) return
      renderQueue()
      if (!element.hidden && (!sectionKey || sectionKey === key)) renderIfIdle()
      onMarksChange?.(null)
      syncFeedbackRail()
    }).catch(error => feedbackRail.setError(error.message))
  }

  function select(key) {
    if (sectionKey === key) return
    sectionKey = key; scroll = element.scrollTop = 0; dirty = true
    if (!element.hidden) { render(); hydrateSection(key) }
  }

  function render() {
    keyboardOrder = null
    deferredRender = false
    const keyboardCard = groups.contains(document.activeElement) && document.activeElement.closest('.variant-review-card')?.dataset.variantId
    const carriedDraft = pendingDraft ?? [...overlays.values()].map(overlay => overlay.exportDraft()).find(Boolean) ?? null
    pendingDraft = null
    const offset = element.scrollTop
    for (const overlay of overlays.values()) overlay.destroy()
    overlays.clear()
    gridWindows.length = 0
    locations.clear()
    mountedCards.clear()
    const visible = visibleVariants()
    windowed = visible.length > 60
    if (!visible.some(item => item.id === focusedVariantId)) focusedVariantId = visible[0]?.id ?? null
    const content = document.createDocumentFragment()
    for (const [key, { name, entries }] of sections) {
      if ((sectionKey && sectionKey !== key) || !entries.length) continue
      const group = ui.element('div', 'variant-review-group'), header = ui.element('div', 'variant-review-heading'), heading = ui.element('h2')
      group.dataset.reviewSection = key
      const toggle = ui.element('button', 'variant-review-disclosure')
      toggle.type = 'button'; toggle.append(ui.icon('chevronRight'), ui.element('span', '', name)); heading.append(toggle)
      header.append(heading)
      const section = ui.element('div', 'variant-review-body')
      const orient = buildOrientationNode(ui, store.section(name))
      if (orient) section.append(orient)
      const setOpen = open => { keyboardOrder = null; section.hidden = !open; toggle.setAttribute('aria-expanded', String(open)) }
      setOpen(sectionKey === key || !collapsed.has(key))
      toggle.onclick = () => { const open = section.hidden; open ? collapsed.delete(key) : collapsed.add(key); setOpen(open); layoutGridWindows(); if (open) hydrateSection(key) }
      for (const [path, children] of Map.groupBy(entries, item => (item.sectionPath ?? []).join(' · '))) {
        const block = renderSubgroup(children)
        if (path) { const sub = ui.element('div'); sub.append(ui.element('h3', 'variant-review-subgroup', path), block); section.append(sub) }
        else section.append(block)
      }
      group.append(header, section); content.append(group)
    }
    if (!content.childElementCount) content.append(ui.element('p', 'variant-review-empty', 'No variants yet.'))
    groups.replaceChildren(content); element.scrollTop = offset; dirty = false
    layoutGridWindows(offset)
    if (!windowed) for (const overlay of overlays.values()) overlay.render()
    if (carriedDraft) overlays.get(carriedDraft.variantId)?.restoreDraft(carriedDraft, { focus: false })
    if (keyboardCard) groups.querySelector('.variant-review-card[data-variant-id="' + CSS.escape(keyboardCard) + '"]')?.focus({ preventScroll: true })
    syncFeedbackRail()
  }

  window.addEventListener('keydown', event => {
    if (element.hidden || !event.isTrusted || isSketchShortcutExcluded(event)) return
    if (event.key === 'Escape' && !event.defaultPrevented) {
      const activeDraft = [...overlays.values()].find(overlay => overlay.hasDraft())
      if (activeDraft) { event.preventDefault(); activeDraft.clearDraft(); return }
      if (bottomDock.annotateControl.menuOpen) { event.preventDefault(); bottomDock.annotateControl.close(true); return }
      if (activeTool) { event.preventDefault(); setActiveTool(null); return }
      if (activeMarkId) { event.preventDefault(); setActiveMark(null); return }
      if (feedbackRail.floating) { event.preventDefault(); feedbackRail.dismissFloating() }
      return
    }
    if (!editable || event.defaultPrevented || event.repeat || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return
    const key = (event.shiftKey ? 'Shift+' : '') + event.key.toUpperCase()
    if (TOOL_KEYS[key]) { event.preventDefault(); setActiveTool(activeTool === TOOL_KEYS[key] ? null : TOOL_KEYS[key]) }
    else if (key === 'V') { event.preventDefault(); setActiveTool(null) }
  }, true)

  return {
    element, navigation, lensPill, select, store, section: key => sections.get(key),
    get activeMarkId() { return activeMarkId },
    get visible() { return !element.hidden },
    refreshContext: refreshReviewContext,
    hasDraft: () => [...overlays.values()].some(overlay => overlay.hasDraft()),
    focusVariant, setHoverVariant, setHoverMark, setActiveMark, setAnnotationsVisible,
    toggleAnnotations: () => setAnnotationsVisible(!annotationsVisible),
    openFloatingFeedback: () => feedbackRail.openFloating(),
    showFeedbackTab: () => feedbackRail.showTab(),
    leaveFeedbackTab: () => feedbackRail.leaveTab(),
    addMark: (variantId, payload, options) => { if (!annotationsVisible) setAnnotationsVisible(true); feedbackRail.openFloating(); focusVariant(variantId, { scrollRail: true, log: false }); return runMutation({ action: 'add', variantId, ...payload }, options) },
    addComment,
    reportError,
    updateMark: (variantId, markId, patch) => runMutation({ action: 'update', variantId, markId, ...patch }),
    deleteMark: (variantId, markId) => runMutation({ action: 'delete', variantId, markId }),
    setActiveFilter(key) { activeFilterKey = key ?? null; renderQueue() },
    setCanvasSketches(list) { canvasSketches = list ?? []; syncFeedbackRail() },
    setWorking(jobs) { workingJobs = jobs ?? []; renderQueue() },
    cardAt(x, y) {
      const hit = document.elementFromPoint(x, y)?.closest('.variant-review-card')
      const tile = (hit && groups.contains(hit)) ? hit : groups.querySelector('.variant-review-card')
      const preview = tile?.querySelector('.variant-review-preview')
      return tile && preview ? { variantId: tile.dataset.variantId, previewRect: preview.getBoundingClientRect() } : null
    },
    focusSection() { navigation.querySelector('[data-review-section="' + CSS.escape(activeFilterKey ?? sectionKey) + '"]')?.focus({ preventScroll: true }) },
    show(open) {
      if (open === !element.hidden) return
      if (!open) { scroll = element.scrollTop; bottomDock.annotateControl.close(); setActiveTool(null); setActiveMark(null); setHoverVariant(null) }
      element.hidden = !open
      if (open) canvasFocusEntries = null
      feedbackRail.show(open || Boolean(canvasFocusEntries))
      renderQueue()
      if (open) {
        if (dirty) render()
        element.scrollTop = scroll
        layoutGridWindows()
        if (sectionKey) hydrateSection(sectionKey)
        else void refreshReviewContext()
      }
    },
    setCanvasFocus(section, selectedId = null) {
      canvasFocusEntries = section?.entries ?? null
      if (canvasFocusEntries) {
        focusedVariantId = selectedId ?? canvasFocusEntries[0]?.id ?? null
        feedbackRail.show(true)
        syncFeedbackRail()
        if (section?.key) hydrateSection(section.key)
        else void refreshReviewContext()
      } else feedbackRail.show(!element.hidden)
    },
    selectCanvasElement,
    focusCanvasVariant(variantId) {
      if (canvasFocusEntries) focusVariant(variantId)
      else logFocus(variantId)
    },
    update(entries, responses) {
      activity = new Map((responses ?? []).map(item => [item.id, item]))
      const items = (entries ?? []).filter(item => frames.has(item.anchor))
        .sort((a, b) => (activity.get(b.id)?.created ?? b.created ?? 0) - (activity.get(a.id)?.created ?? a.created ?? 0))
      sections = new Map([...Map.groupBy(items, item => JSON.stringify([item.anchor, variantSectionName(item, frames.get(item.anchor))]))].map(([key, list]) =>
        [key, { key, name: list[0].section || frames.get(list[0].anchor).label || 'Variants', entries: list }]))
      if (sectionKey && !sections.has(sectionKey)) sectionKey = ''
      renderQueue(); dirty = true
      if (!element.hidden) {
        renderIfIdle()
        if (sectionKey) hydrateSection(sectionKey)
        else void refreshReviewContext()
      }
    },
  }
}
