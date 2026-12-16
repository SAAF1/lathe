// biome-ignore-all lint/style/noExcessiveLinesPerFile: The existing workspace entry point coordinates shared camera, selection and preview state.
import { connectSketch } from './sketch.mjs'
import { createCanvasScreenMarks } from './canvas-screen-marks.mjs'
import { createScreenExplorations } from './screen-explorations.mjs'
import { createCanvasFind } from './canvas-find.mjs'
import { VariantOverview } from './variant-overview.mjs'
import { createVariantReview } from './variant-review.mjs'
import './dom.js'
import './tooltip.js'
import { overviewMinimum, VariantWindow, WindowedVariant } from './variant-window.mjs'
import { prepareWorkspaceInspector } from './inspector-request.mjs'
import { mountVariantSections, sectionBounds, sectionColumns, sectionPadding, sectionSummarySpace, variantSectionName } from './variant-sections.mjs'
import { addLinkedFrame, addVariantFrame, localPreviewUrl, proposalEntry, resolveProposalFrame, trackContext, variantPreviewUrl } from './proposal-view.mjs'
import { addGatheredFrame, gatheredStatus } from './gathered-frame.mjs'
import { describeElement } from './variant-inspection.mjs'
import { connectSidebar } from './workspace-sidebar.mjs'
import { canvasCamera, frameGap, flowHeadingSpace, groupFlowFrames, laneGap, renderFrames } from './render-frames.mjs'
import { flowRoute, hasRenderedText, observeOverlays, observeSurfaces, tierTwoRoles } from './page-state.mjs'
import { frameLiveAllowed, frameWrites, isAuthRoute, matchesCheckpoint, replayFrame, replayStepsAndCheckpoint, resetScrollPositions, routesEquivalent, waitFor } from './replay.mjs'
import { isRecipeFrame } from './replay-actions.mjs'
import { contentOverflow, fitFrame, framePresets, sizeFrame } from './frame-view.mjs'
import { applyFrameTheme } from './frame-theme.mjs'
import { createSharpPreviews } from './sharp-previews.mjs'
import { connectCanvasBackground, connectViewControls, followVisibleViewport } from './view-controls.mjs'

followVisibleViewport()

// Workspace controls live outside the Inspector shadow roots.
const theme = new CSSStyleSheet()
theme.replaceSync(window.LocalhostInspector.tokens.replaceAll(':host', ':root'))
document.adoptedStyleSheets.push(theme)

window.LocalhostInspector.bindTooltips(document.querySelector('#workspace-toolbar'), '#frame-view-menu:not([hidden])')

const initialSketch = new URLSearchParams(location.hash.slice(1)).get('sketch')
const map = document.querySelector('#map')
const projectCamera = canvasCamera(map)
let preview = document.querySelector('#app-preview')
const liveStepMarks = document.createElement('div')
liveStepMarks.id = 'live-step-marks'
preview.after(liveStepMarks)
const viewport = document.querySelector('#viewport')
const toggle = document.querySelector('#flow-toggle')
const zoom = document.querySelector('#zoom')
const zoomPreset = document.querySelector('#zoom-preset')
const notice = document.querySelector('#notice')
const dock = document.querySelector('#localhost-inspector-dock')
const background = connectCanvasBackground(dock, viewport)
const sketchesPromise = document.body.hasAttribute('data-canvas-editor') ? fetch('./sketches.json') : null
// Startup failures are shown by the guard in workspace.html, so each message says what to do next.
async function loadMapData() {
  let response
  try {
    response = await fetch('./map.json', { headers: { 'X-Inspector-Preview-Origins': 'on-demand' } })
  } catch {
    throw Error('Could not reach the Lathe server. Restart it in your terminal, then reload this page.')
  }
  if (!response.ok) throw Error(`Could not load map.json (HTTP ${response.status}). Check the terminal where Lathe was started.`)
  try {
    const parsed = await response.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('invalid')
    return parsed
  } catch {
    throw Error('map.json could not be read. Map the app again, or check the terminal where Lathe was started.')
  }
}
const [data, savedPreviews] = await Promise.all([
  loadMapData(),
  fetch('./previews.json').then(response => response.ok ? response.json() : null).catch(() => null),
])
// A map that is still capturing receives its responsive previews while open.
const previewIndex = savedPreviews ?? (data.capturing ? {} : null)
if (data.origin !== location.origin) throw Error(`This canvas was mapped from ${data.origin}, but this page is open at ${location.origin}. Open the canvas from ${data.origin} instead.`)
const presets = framePresets(data.viewport)
let device = 'desktop'
const heights = new Map()
const viewOf = (id, preset = device) => {
  const size = presets[preset]
  const height = heights.get(preset + ':' + id)
  return { ...size, preset, fixedHeight: size.height, height: height ?? size.height, mode: height ? 'hug' : 'fixed' }
}
const saveView = (id, view) => {
  const key = view.preset + ':' + id
  if (view.mode === 'hug') heights.set(key, view.height)
  else heights.delete(key)
}
const recordedFlows = data.recordedFlows ?? []
// A map that is still capturing keeps its URL rows until capture settles and the page reloads.
const groups = [...groupFlowFrames(data.frames, data.connections, { split: !data.capturing }), ...recordedFlows]
const canvasData = { ...data, frames: [...data.frames, ...recordedFlows.flatMap(flow => flow.frames)],
  connections: [...data.connections, ...recordedFlows.flatMap(flow => flow.connections)] }
const groupByFrame = new Map(groups.flatMap(group => group.frames.map(frame => [frame.id, group])))
let flowFrameId = groups[0]?.frames[0]?.id
let linkedFrame
const variantFrames = new Map()
const variantWindow = new VariantWindow()
variantWindow.overview = new VariantOverview(map, schedulePreviewUpdate)
let sketches
let layoutVariantSections
let focusedVariant
let outlinesByFlow
let sidebarFlows
let selectedSection
let selectedFrameSurface
let selectedFlow
let selectedOriginal
let pendingInspectTarget
let pendingInspectPoint
let pendingAuthFrame
let inspectedVariant
let selectedComparison = false
let hoverKey = null
let disclosureRequest
let disclosureVersion = 0
let focusedSection
let focusedRoots = new Set()
// Official screens a filter keeps visible beside its explorations: the section's anchor and
// every screen its gathered steps come from. A view-only state; positions never change.
// Guardrail: see docs/decisions/filter-camera-and-popover.md
let focusedSources = new Set()
// The gathered card (a saved flow step with `sourceFrame`) that currently hosts
// the one live #app-preview. `active` stays the map screen it shows.
// Guardrail: see docs/decisions/gathered-live-screens.md
let liveStep = null
const { cards, headings, layout: layoutFrames, updateVisible: updateFlowWindow, ensureMounted: ensureFlowMounted, updateFrames, regroup, boardArea } = renderFrames(map, canvasData, groups, activate, viewOf, previewIndex,
  anchor => changeView({ preset: 'desktop', anchor }), { windowing: true, onOrigin: id => panToScreen(id) })
// Explorations sit in a lane under their screen's row; a section gathered from 2 or more
// screens goes to the audit zone at the bottom. Neither is ever placed between two screens.
// Guardrail: see docs/decisions/canvas-three-zone-layout.md
function placeGroups(card, groups, base, dryRun = false) {
  const members = groups.flatMap(([, frames]) => frames)
  const slotWidth = members.reduce((widest, frame) => Math.max(widest, frame.customWidth ?? 0), card.width)
  const perRow = Number.isSafeInteger(data.variantGroupsPerRow) && data.variantGroupsPerRow > 0
    ? data.variantGroupsPerRow : Infinity
  let columns = 0
  let widestRow = 0
  let groupsInRow = 0
  let rowTop = 0
  let extraHeight = 0
  for (const [root, frames] of groups) {
    if (groupsInRow === perRow) {
      rowTop = extraHeight + card.height + frameGap
      groupsInRow = columns = 0
    }
    groupsInRow++
    let width = 1
    let row = 0
    // A top-level summary sits under the title, above the first row of cards.
    let noteOffset = sectionSummarySpace(root)
    const firstRows = new Map()
    for (const [section, members] of Map.groupBy(frames, frame => frame.section)) {
      const size = Math.min(members.length, sectionColumns)
      width = Math.max(width, size)
      const ancestors = []
      for (let group = section; group; group = group.parentElement.closest('.variant-section')) {
        if (!firstRows.has(group)) firstRows.set(group, row)
        ancestors.push(group)
      }
      let visibleRows = 0
      let rowNoteHeight = 0
      members.forEach((frame, index) => {
        if (index && index % size === 0) { noteOffset += rowNoteHeight; rowNoteHeight = 0 }
        const localRow = Math.floor(index / size)
        const hidden = !focusedSection?.ids.has(frame.variant) &&
          ancestors.some(group => group.hasAttribute('data-collapsed') && row + localRow > firstRows.get(group))
        if (!hidden && index % size === 0) {
          let tallest = 0
          for (let i = index; i < Math.min(members.length, index + size); i++) {
            const member = members[i]
            tallest = Math.max(tallest, member.captionAtWidth?.(member.customWidth ?? card.width) ?? 0)
          }
          noteOffset += Math.max(0, tallest - frameGap)
        }
        const offset = rowTop + (row + localRow) * (card.height + frameGap) + noteOffset
        if (!dryRun) frame.place(base, columns + 1 + index % size, offset, hidden, slotWidth)
        if (!hidden) {
          visibleRows = localRow + 1
          const frameHeight = frame.bounds?.height ?? card.height
          rowNoteHeight = Math.max(rowNoteHeight, (frame.reviewHeight ?? 0) + Math.max(0, frameHeight - card.height))
          extraHeight = Math.max(extraHeight, offset + rowNoteHeight)
        }
      })
      noteOffset += rowNoteHeight
      row += visibleRows
    }
    columns += width
    widestRow = Math.max(widestRow, columns)
  }
  return { columns: widestRow, extraHeight, slotWidth }
}

// A lane block starts at `left`; the frames' own place() counts columns from beside a card.
function placeBlock(card, groups, left, top) {
  const base = { x: left - card.width - frameGap, y: top, width: card.width, height: card.height, labelHeight: card.labelHeight }
  const { columns, extraHeight, slotWidth } = placeGroups(card, groups, base)
  return { right: left + (slotWidth + frameGap) * columns - frameGap, bottom: top + extraHeight + card.height + card.labelHeight }
}

// Top-level section keys whose gathered screens come from 2 or more map screens.
let auditSectionKeys = new Set()
function syncAuditSections(definitions) {
  const sources = new Map()
  for (const item of definitions) {
    if (typeof item?.sourceFrame !== 'string' || !framesById.has(item.anchor)) continue
    const key = 'section:' + JSON.stringify([item.anchor, variantSectionName(item, framesById.get(item.anchor))])
    if (!sources.has(key)) sources.set(key, new Set())
    sources.get(key).add(item.sourceFrame)
  }
  auditSectionKeys = new Set([...sources].filter(([, frames]) => frames.size >= 2).map(([key]) => key))
}

function layout() {
  const byAnchor = Map.groupBy(variantFrames.values(), frame => frame.id)
  const lanes = new Map()
  const audits = []
  const roots = new Map()
  const allByAnchor = new Map()
  for (const [anchor, members] of byAnchor) {
    const card = cards.get(anchor)
    if (!card) continue
    const groups = Map.groupBy(members, frame => {
      const section = frame.section
      if (!section) return frame
      if (!roots.has(section)) roots.set(section, section.closest('#map > .variant-section') ?? section)
      return roots.get(section)
    })
    allByAnchor.set(anchor, [...groups])
    for (const entry of groups) {
      if (auditSectionKeys.has(entry[0].dataset?.sectionKey)) audits.push({ card, groups: [entry] })
      else {
        if (!lanes.has(anchor)) lanes.set(anchor, [])
        lanes.get(anchor).push(entry)
      }
    }
  }
  layoutFrames({
    // The paired proposal comparison is the one frame that stays beside its screen.
    inline: card => linkedFrame?.id === card.id ? placeGroups(card, [[linkedFrame, [linkedFrame]]], card) : null,
    legacyInline(card) {
      const entries = [...(linkedFrame?.id === card.id ? [[linkedFrame, [linkedFrame]]] : []), ...(allByAnchor.get(card.id) ?? [])]
      if (entries.length) return placeGroups(card, entries, card, true)
      if (variantFrames.size || !data.variants?.length) return null
      // Before variants mount on canvas open, compute their pre-split inline footprint from data.variants.
      const items = data.variants.filter(item => item.anchor === card.id)
      if (!items.length) return null
      let columns = 0, extraHeight = 0
      for (const [, members] of Map.groupBy(items, item => variantSectionName(item, framesById.get(card.id)))) {
        const size = Math.min(members.length, sectionColumns)
        columns += size
        extraHeight = Math.max(extraHeight, (Math.ceil(members.length / size) - 1) * (card.height + frameGap))
      }
      return { columns, extraHeight, slotWidth: card.width }
    },
    lane(rowCards, top) {
      let left = -Infinity, right = -Infinity, bottom = -Infinity
      for (const card of rowCards) {
        const groups = lanes.get(card.id)
        if (!groups) continue
        const block = placeBlock(card, groups, Math.max(card.x, left), top)
        left = block.right + frameGap
        right = Math.max(right, block.right)
        bottom = Math.max(bottom, block.bottom)
      }
      return right === -Infinity ? null : { right, bottom: bottom + sectionPadding }
    },
    bottom(top, width) {
      let left = 0, right = -Infinity, rowBottom = -Infinity, bottom = -Infinity
      for (const { card, groups } of audits) {
        let block = placeBlock(card, groups, left, top)
        if (left > 0 && block.right > width) {
          top = rowBottom + sectionPadding + frameGap + laneGap
          block = placeBlock(card, groups, 0, top)
          rowBottom = -Infinity
        }
        left = block.right + frameGap
        right = Math.max(right, block.right)
        rowBottom = Math.max(rowBottom, block.bottom)
        bottom = Math.max(bottom, block.bottom)
      }
      return right === -Infinity ? null : { right, bottom: bottom + sectionPadding }
    },
  })
  layoutVariantSections?.()
  const scoped = focusedFrames()
  variantWindow.rebuild(focusedSection ? scoped : variantFrames.values())
  syncFocusedRoots(scoped)
  if (liveStep) {
    // A collapsed section returns its live screen to the photo; otherwise
    // the live app follows its card to the new place.
    const live = variantFrames.get(liveStep)
    if (!live?.bounds || live.hidden) leaveLiveStep()
    else if (expanded) {
      sizeFrame(preview, live.bounds)
      sizeFrame(liveStepMarks, live.bounds)
      drawCamera(displayedCamera)
    }
  }
  sketches?.followScreens()
  canvasMarks?.syncScreens()
  explorations?.syncPlaces()
  schedulePreviewUpdate()
}
const updateSharpPreviews = createSharpPreviews(cards)
const framesById = new Map(data.frames.map(frame => [frame.id, frame]))
let canvasMarks
let explorations
const review = createVariantReview(viewport, framesById, {
  dock,
  onSelectSection: key => toggleFilterSection(key),
  onChooseLens: lens => setFilterLens(lens),
  onFocusCanvasVariant: variantId => {
    const panelWidth = document.querySelector('#variant-properties')?.offsetWidth || dock.offsetWidth
    if (typeof variantId === 'string' && variantId.startsWith('screen:')) {
      const card = cards.get(variantId.slice(7))
      if (!card) return
      fitCards([card], Math.max(240, viewport.clientWidth - panelWidth), viewport.clientHeight)
      return
    }
    const frame = variantFrames.get(variantId)
    if (!frame || frame.hidden) return
    fitCards([frame.bounds], Math.max(240, viewport.clientWidth - panelWidth), viewport.clientHeight)
    if (frame.definition?.sourceFrame && liveStep !== variantId) void openGathered(frame, null, { focusReview: false })
  },
  onHoverCanvasVariant: variantId => {
    for (const node of map.querySelectorAll('[data-variant]')) {
      node.toggleAttribute('data-fb-hover', Boolean(variantId) && node.dataset.variant === variantId)
    }
  },
  onSelectSketch: id => {
    if (review.visible) setFilterLens('canvas')
    void onOpenOutline('sketch:' + id)
  },
  onHoverSketch: id => sketches?.hoverOutline(id),
  onMarksChange: variantId => {
    if (!variantId && layoutVariantSections?.syncSummaries()) layout()
    if (!canvasMarks) return
    if (variantId) canvasMarks.renderVariant(variantId)
    else canvasMarks.syncFrames(variantFrames)
  },
  onAnnotationsChange: visible => sketches?.setAnnotationsVisible(visible),
  onActiveMarkChange: () => canvasMarks?.syncActive(),
  onHoverMarkChange: markId => canvasMarks?.syncHover(markId),
  getSketchCallsigns: () => sketches?.callsigns() ?? [],
})
// Official screens take Comment marks (`screen:<frameId>`); recorded journeys never do.
// Guardrail: see docs/decisions/comment-vs-design-tools.md
const officialScreens = {
  at(clientX, clientY) {
    if (!expanded || review.visible) return null
    const view = displayedCamera
    const box = viewport.getBoundingClientRect()
    const x = (clientX - box.left - view.x) / view.scale
    const y = (clientY - box.top - view.y) / view.scale
    for (const card of cards.values()) {
      // A filter hides every screen except its sources; hidden screens never take a comment.
      if (!officialScreens.visible(card.id)) continue
      const top = card.y + card.labelHeight
      if (x < card.x || x > card.x + card.width || y < top || y > top + card.height) continue
      return { frameId: card.id, recorded: Boolean(card.recorded), label: officialScreens.label(card.id) }
    }
    return null
  },
  place(frameId) {
    const card = cards.get(frameId)
    return card && !card.recorded && Number.isFinite(card.x)
      ? { x: card.x, y: card.y + card.labelHeight, width: card.width, height: card.height } : null
  },
  label(frameId) {
    const frame = framesById.get(frameId)
    return frame ? frame.label || frame.title || frame.heading || frame.route || frame.id : frameId
  },
  visible: frameId => !focusedSection || focusedSources.has(frameId),
}
canvasMarks = createCanvasScreenMarks({
  map, store: review.store, editable: document.body.hasAttribute('data-canvas-editor'), screens: officialScreens,
  getActiveMarkId: () => review.activeMarkId,
  getActiveTool: () => sketches?.activeTool ?? null,
  onEnsureVisible: () => review.setAnnotationsVisible(true),
  onSelectMark: (variantId, markId) => {
    review.openFloatingFeedback()
    review.focusVariant(variantId, { scrollRail: true })
    review.setActiveMark(markId, { scroll: true })
    const frame = variantFrames.get(variantId)
    if (frame?.definition?.sourceFrame && liveStep !== variantId) void openGathered(frame, null, { focusReview: false })
  },
  onHoverMark: (_, markId) => review.setHoverMark(markId),
  onSaveMark: (variantId, payload, options) => {
    sketches?.setTool(null)
    return review.addMark(variantId, payload, options)
  },
  onUpdateMark: (variantId, markId, patch) => review.updateMark(variantId, markId, patch),
  onDeleteMark: (variantId, markId) => review.deleteMark(variantId, markId),
  onComment: (variantId, comment) => review.addComment(variantId, comment),
  onClickPageComments: variantId => {
    review.setActiveMark(null)
    review.openFloatingFeedback()
    review.focusVariant(variantId, { scrollRail: true })
  },
  onHoverPageComments: variantId => {
    for (const node of map.querySelectorAll('[data-variant]')) {
      node.toggleAttribute('data-fb-hover', Boolean(variantId) && node.dataset.variant === variantId)
    }
  },
  onError: message => review.reportError(message),
})
explorations = createScreenExplorations({
  map,
  place: frameId => officialScreens.place(frameId),
  onFilter: frameId => filterScreenInPlace(frameId),
  onOpen: variantId => openExploration(variantId),
})
review.update(data.variants, data.activity)
void review.refreshContext()
const canvasUI = window.LocalhostInspector
const focusBar = canvasUI.element('div', 'variant-focus-bar')
focusBar.hidden = true
const focusTitle = canvasUI.element('span', 'vf-title')
const clearFilterBtn = canvasUI.element('button', 'vf-clear')
clearFilterBtn.type = 'button'
clearFilterBtn.setAttribute('aria-label', 'Clear filter')
clearFilterBtn.title = 'Clear filter (Esc)'
clearFilterBtn.innerHTML = '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="M3.5 3.5l7 7m0-7-7 7"/></svg>'
clearFilterBtn.addEventListener('click', () => clearFilter())
focusBar.append(focusTitle, clearFilterBtn)
viewport.append(focusBar)
const scenarioRoutes = new Set(data.frames.filter(frame => frame.steps.length).map(frame => frame.route))
function mappedRoute(route) {
  if (!route || framesByRoute.has(route)) return route
  const address = new URL(route, location.origin)
  address.search = ''
  address.hash = address.hash.split('?')[0]
  return flowRoute(address)
}
const framesByRoute = Map.groupBy(data.frames, frame => frame.route)
// Guardrail: see docs/decisions/recipes-and-live-replay.md
const liveGate = { syntheticData: data.syntheticData === true, sandboxActive: data.sandboxActive === true }
const isScreenshotOnly = frame => Boolean(frame && (frame.edgeState || (frame.reopenable === false && !frame.theme) ||
  !frameLiveAllowed(frame, liveGate)))
const screenshotReason = frame => frame.reopenReason || (frameWrites(frame) && !liveGate.sandboxActive
  ? `${frame.label} stays a screenshot: opening it live would repeat clicks that change data. It opens live only in sandbox mode.`
  : `${frame.label} is a screenshot-only preview.`)
// Hover, Command-hover included, may stage a frame's route but never clicks, fills or submits: steps wait for a click.
const hoverMayReplay = frame => !frame.steps.length && !isRecipeFrame(frame)
const frameStates = new Map(await Promise.all(data.frames.filter(frame => scenarioRoutes.has(frame.route)).map(async frame => {
  const extra = frame.theme || frame.edgeState ? [frame.theme ?? null, frame.edgeState ?? null] : []
  const state = new TextEncoder().encode(JSON.stringify(frame.steps.length
    ? [frame.steps, frame.checkpoint, ...extra]
    : [frame.route, frame.heading, frame.checkpoint, ...extra]))
  const bytes = await crypto.subtle.digest('SHA-256', state)
  return [frame.id, Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('')]
})))
const routeOf = frame => {
  try {
    const address = frame.contentWindow.location
    return address.origin === location.origin ? flowRoute(address) : null
  } catch { return null }
}
const panSensitivity = 2
const pinchSensitivity = .0225
const minZoom = .01
const presetScales = new Set(Array.from(zoomPreset.options, option => option.value))
const reloadViewKey = 'inspectorCanvasReloadView'
const camera = { x: 34, y: 28, scale: .36 }
let keepReloadedPosition = false
let active
let sidebar
let request = 0
let activationId = 0
let pendingCard
let pendingIndicatorTimer
let candidate
let preparation
let warmTimer
let navigationHover
let activateTimer
let hoverCard
let inspectHover
let pointer
let expanded = false
let unmapped = false
let resizing = false
let previewUpdate
const syncView = connectViewControls({ apply: changeView, read: readView, presets })

function refreshViewControls() {
  syncView(expanded, resizing || Boolean(pendingCard), resizing || Boolean(pendingCard?.hasAttribute('data-loading')))
}

function readView() {
  if (!expanded) return null
  if (!active) return { preset: device }
  const view = viewOf(active)
  return { ...view, canHug: view.mode === 'hug' || contentOverflow(preview.contentDocument) > 0 }
}

async function changeView(change) {
  if (!expanded || pendingCard || resizing) return
  const preset = change.preset ?? device
  if (!active) {
    device = preset
    layout()
    position()
    return
  }
  leaveLiveStep()
  const id = active
  const frame = framesById.get(id)
  const iframe = preview
  const prior = viewOf(id)
  const wanted = { preset, mode: change.mode ?? viewOf(id, preset).mode }
  if (preset === device && wanted.mode === prior.mode) return
  clearHover()
  cancelCandidate()
  resizing = true
  refreshViewControls()
  const current = () => preview === iframe && expanded && active === id
  const explicitAnchor = change.anchor ? cards.get(change.anchor) : null
  const holdTarget = explicitAnchor ? { read: cardAnchor(explicitAnchor) }
    : focusedSection && !focusedSources.has(id) ? filterFocusCard()
    : { read: cardAnchor(cards.get(id)) }
  const before = holdTarget?.read?.() ?? null
  const hiddenControl = previewIndex?.[id]?.[preset]?.unavailable === 'hidden-control'
  try {
    let fitted = hiddenControl ? null : await fitFrame(iframe, frame, wanted, presets[preset], current)
    if (!hiddenControl && !fitted && preset !== device && wanted.mode === 'hug' && current()) {
      fitted = await fitFrame(iframe, frame, { preset, mode: 'fixed' }, presets[preset], current)
    }
    if (!current()) return
    if (!fitted && preset === device) {
      sizeFrame(iframe, prior)
      message('This page could not expand to fit its contents.')
      return
    }
    device = preset
    if (fitted) saveView(id, fitted)
    holdCamera(holdTarget?.read, layout, before)
    position()
    message('')
    if (!fitted) {
      sizeFrame(iframe, prior)
      iframe.style.visibility = 'hidden'
      setActive(null)
      resizing = false
      const base = hiddenControl && data.frames.find(item => item.route === frame.route && !item.steps.length)
      if (base || !hiddenControl) await activate(base || frame)
    }
  } finally {
    resizing = false
    refreshViewControls()
  }
}

// Keeps one card at the same place on screen across a relayout: read its canvas position, make the
// change, then move the camera by however far the card moved. `read` returns null for a hidden card.
// Guardrail: see docs/decisions/filter-camera-and-popover.md
function holdCamera(read, change, before = read?.()) {
  const result = change()
  const after = before && read()
  if (after) {
    camera.x += (before.x - after.x) * camera.scale
    camera.y += (before.y - after.y) * camera.scale
    position()
  }
  return result
}
const cardAnchor = card => card && (() => Number.isFinite(card.x) ? { x: card.x, y: card.y } : null)
const variantAnchor = frame => frame && (() => frame.bounds && !frame.hidden ? { x: frame.bounds.x, y: frame.bounds.y } : null)

function message(text, action) {
  if (action && text) {
    const label = document.createElement('span')
    label.textContent = text
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'notice-action'
    button.textContent = action.label
    button.addEventListener('click', action.onClick)
    notice.replaceChildren(label, button)
  } else {
    notice.textContent = text || ''
  }
  notice.hidden = !text
}

let gestureIdleTimer
let deferredHover
let wheelFrame
let lastWheelKind
let lastWheelX = 0
let lastWheelY = 0
let packetStart = 0
let packetDuration = 0
let packetFrom
let displayInterval = 16.67
let packetInterval
let measuringRefresh = false

// Measure the active display when a gesture starts. No sampling loop runs at rest.
function sampleDisplayRefresh() {
  if (measuringRefresh) return
  measuringRefresh = true
  requestAnimationFrame(first => requestAnimationFrame(second => {
    const elapsed = second - first
    if (elapsed >= 4 && elapsed <= 25) displayInterval = elapsed
    measuringRefresh = false
  }))
}
const displayedCamera = { ...camera }

let lastPictureUpdate = -Infinity
let pictureViewportWidth = 0
let pictureViewportHeight = 0
function schedulePreviewUpdate() {
  if (document.body.hasAttribute('data-variant-review') || previewUpdate || (gestureIdleTimer && performance.now() - lastPictureUpdate < 50)) return
  previewUpdate = requestAnimationFrame(() => {
    previewUpdate = null
    if (review.visible) return
    lastPictureUpdate = performance.now()
    // Reading layout during a gesture can synchronize the entire transformed board.
    if (!gestureIdleTimer || !pictureViewportWidth) {
      pictureViewportWidth = viewport.clientWidth - dock.offsetWidth
      pictureViewportHeight = viewport.clientHeight
    }
    updateFlowWindow(expanded, displayedCamera, pictureViewportWidth, pictureViewportHeight)
    const { leadX, leadY } = updateVariantPictures(pictureViewportWidth, pictureViewportHeight)
    const pinching = Boolean(gestureIdleTimer && lastWheelKind === 'pinch')
    updateSharpPreviews(expanded, displayedCamera, pictureViewportWidth, pictureViewportHeight, leadX, leadY, pinching, active)
  })
}

// Spend spare decode capacity on nearby cards so a short pan can reveal sharp text immediately.
let previousPictureView
function updateVariantPictures(width, height) {
  const view = displayedCamera
  layoutVariantSections?.updateVisibility(view, width, height)
  const prior = previousPictureView
  const dt = lastPictureUpdate - (prior?.time ?? 0)
  const moving = gestureIdleTimer && prior && dt >= 16 && dt <= 180
  const panning = moving && prior.scale === view.scale
  // Project the last measured camera displacement by 160 ms. Limit the reach so
  // a fling or a navigation jump cannot start a board-wide decode.
  const leadX = panning ? Math.max(-width, Math.min(width, (view.x - prior.x) * 160 / dt)) : 0
  const leadY = panning ? Math.max(-height, Math.min(height, (view.y - prior.y) * 160 / dt)) : 0
  // While zooming out, the viewport expands in canvas coordinates. Prepare
  // the edges it is about to reveal before the next picture update.
  let lookahead = 0
  if (moving && view.scale < prior.scale) {
    // Limit the forecast to 100 ms, two measured intervals, and the remaining
    // expansion before minimum zoom. Viewport width is proportional to 1 / scale.
    const intervalsToMinZoom = (view.scale / minZoom - 1) / (1 - view.scale / prior.scale)
    lookahead = Math.min(2, 100 / dt, intervalsToMinZoom)
  }
  previousPictureView = { ...view, time: lastPictureUpdate }
  const detailCandidates = []
  const overviewCandidates = []
  let started = false
  let deferred = false
  const pictures = variantWindow.pictures(view, width, height, expanded, prior, lookahead)
  if (pendingMeasurements.size && !variantWindow.overview.promoting) measureMountedText()
  if (focusedSection && [...focusedRoots].some(root => !root.isConnected)) syncFocusedRoots(focusedFrames())
  for (const frame of pictures) {
    if ((!frame.hasPicture && !frame.needsLivePreview) || !frame.bounds) continue
    const b = frame.bounds
    const left = view.x + b.x * view.scale
    const top = view.y + (b.y + b.labelHeight) * view.scale
    const w = Math.max(0, Math.min(width, left + b.width * view.scale) - Math.max(0, left))
    const h = Math.max(0, Math.min(height, top + b.height * view.scale) - Math.max(0, top))
    const right = left + b.width * view.scale
    const bottom = top + b.height * view.scale
    const dx = Math.max(0, -right, left - width)
    const dy = Math.max(0, -bottom, top - height)
    const readable = expanded && b.width * view.scale * devicePixelRatio > 320 && !frame.hidden
    if (frame.needsLivePreview) {
      if (readable && w > 0 && h > 0) frame.showLivePreview()
      continue
    }
    const projectedX = Math.max(0, -right - leadX, left + leadX - width)
    const projectedY = Math.max(0, -bottom - leadY, top + leadY - height)
    const ahead = Boolean(leadX || leadY) && projectedX < 64 && projectedY < 64
    const area = w * h
    if (readable && ((dx < width && dy < height) || (projectedX < width && projectedY < height))) {
      frame.warmOverview()
    } else if (expanded && !frame.hidden && b.width * view.scale >= 64 && frame.canWarmOverview) {
      // Near overview zoom, prepare a row beyond the current and predicted edges.
      // At Fit the browser handles the many very small cards through native lazy loading.
      const marginX = Math.min(width / 3, b.width * view.scale * 2)
      const marginY = Math.min(height / 3, b.height * view.scale)
      if ((dx < marginX && dy < marginY) || (projectedX < marginX && projectedY < marginY)) {
        overviewCandidates.push({ frame, area, distance: Math.min(dx + dy, projectedX + projectedY) })
      }
    }
    if (readable && ((dx < 180 && dy < 180) || ahead)) {
      // Visible pixels take precedence, followed by predicted arrivals and then neighbors.
      const tier = area > 0 ? 2 : ahead ? 1 : 0
      // A sliver of a desktop card at reading zoom needs the same pixel density as its center.
      const visibleAtReadingSize = area > 0 && (view.scale >= 0.5 || b.width * view.scale >= 480)
      detailCandidates.push({ frame, tier, area, distance: dx + dy, ahead, visibleAtReadingSize, bytes: b.width * b.height * 16 })
    } else frame.useSharpPicture(false)
  }
  overviewCandidates.sort((a, b) => b.area - a.area || a.distance - b.distance)
  for (const { frame } of overviewCandidates.slice(0, 8)) frame.warmOverview()
  detailCandidates.sort((a, b) => b.tier - a.tier || b.area - a.area || a.distance - b.distance)
  const detailBudget = 48 * 1024 * 1024
  let remaining = detailBudget
  // Reading-size visible cards own their detail until they leave view. Spend the
  // rest of the usual working set on neighbors, with one predicted arrival when full.
  let predictedAllowance = Boolean(leadX || leadY)
  for (const { frame, bytes, area, distance, ahead, visibleAtReadingSize } of detailCandidates) {
    if (bytes > remaining && !visibleAtReadingSize) {
      if (area > 0 || !ahead || !predictedAllowance || bytes > detailBudget) {
        frame.useSharpPicture(false)
        continue
      }
      predictedAllowance = false
    }
    remaining = Math.max(0, remaining - bytes)
    if (frame.hasDetail) continue
    if (distance > 64 && gestureIdleTimer && !ahead) continue
    if (started) { deferred = true; continue }
    started = frame.useSharpPicture(true, area > 0) === true
  }
  if (deferred && !gestureIdleTimer) schedulePreviewUpdate()
  return { leadX, leadY }
}

function position(fromWheel = false) {
  if (wheelFrame) cancelAnimationFrame(wheelFrame)
  wheelFrame = null
  lastWheelKind = null
  drawCamera(camera, fromWheel)
}

function updateMapLayer(scale) {
  // Promoting a huge multi-screen board explodes Chromium's tile rasterization
  // during pinch-zoom. Keep large boards unpromoted; retain promotion only on
  // compact boards where a single cached layer helps.
  if (boardArea() > 8_000_000) {
    map.removeAttribute('data-detail-scale')
    return
  }
  const density = scale * window.devicePixelRatio
  if (!gestureIdleTimer || density < .25) map.toggleAttribute('data-detail-scale', density >= .6)
}

function syncZoomPreset(scale) {
  const percent = Math.round(scale * 100) + '%'
  if (zoomPreset.options[0].textContent !== percent) zoomPreset.options[0].textContent = percent
  const preset = presetScales.has(String(scale)) ? String(scale) : 'current'
  if (zoomPreset.value !== preset) zoomPreset.value = preset
}

function drawCamera(view, fromWheel = false) {
  Object.assign(displayedCamera, view)
  canvasMarks?.setScale(view.scale)
  explorations?.setScale(view.scale)
  updateMapLayer(view.scale)
  projectCamera(view, !fromWheel)
  explorations?.follow()
  sketches?.project(view)
  if (expanded && active) {
    const card = liveCard()
    const x = view.x + card.x * view.scale
    const y = view.y + (card.y + card.labelHeight) * view.scale
    const transform = 'translate(' + x + 'px,' + y + 'px) scale(' + view.scale + ')'
    preview.style.transform = transform
    preview.style.visibility = ''
    // Marks on the live screen (a gathered card or the official screen) float above the app.
    liveStepMarks.style.transform = transform
    sizeFrame(liveStepMarks, card)
  } else if (expanded) {
    preview.style.visibility = 'hidden'
  }
  const percent = Math.round(view.scale * 100) + '%'
  if (zoom.value !== percent) zoom.value = percent
  if (!fromWheel) syncZoomPreset(view.scale)
  schedulePreviewUpdate()
}

function getOutline() {
  if (!expanded) return null
  if (!outlinesByFlow) {
    const byAnchor = new Map()
    const childrenBySection = new Map()
    for (const frame of variantFrames.values()) {
      if (!byAnchor.has(frame.id)) byAnchor.set(frame.id, [])
      const siblings = byAnchor.get(frame.id)
      const row = { kind: 'frame', label: frame.label, key: 'variant:' + frame.variant, children: [] }
      let section = frame.section
      const ancestors = []
      while (section && !childrenBySection.has(section)) {
        ancestors.push(section)
        section = section.parentElement.closest('.variant-section')
      }
      let children = childrenBySection.get(section) ?? siblings
      for (const ancestor of ancestors.reverse()) {
        const parent = { kind: 'section', label: ancestor.getAttribute('aria-label'), key: ancestor.dataset.sectionKey, children: [] }
        children.push(parent)
        children = parent.children
        childrenBySection.set(ancestor, children)
      }
      children.push(row)
    }
    outlinesByFlow = new Map(groups.map(group => {
      const items = group.frames.flatMap(({ id }) => {
        const label = cards.get(id).button.firstElementChild.textContent
        const variants = byAnchor.get(id) ?? []
        const rows = [{ kind: 'frame', label, key: 'frame:' + id, children: [],
          variantCount: variants.filter(item => item.kind === 'frame').length }]
        if (linkedFrame?.id === id) rows.push({ kind: 'frame', label: linkedFrame.label, key: 'comparison:' + id, children: [] })
        return rows.concat(variants)
      })
      const keys = new Map()
      function collect(item, parent) {
        keys.set(item.key, parent)
        for (const child of item.children) collect(child, item.key)
      }
      for (const item of items) collect(item, null)
      return [group.key, { key: group.key, label: group.label, items, keys }]
    }))
    // Wrapped continuation rows rejoin their first part, so the sidebar lists each flow once.
    const merged = new Map()
    for (const group of groups) {
      const { key, label, items, keys } = outlinesByFlow.get(group.key)
      const parent = merged.get(group.continues)
      if (parent) {
        parent.items = parent.items.concat(items)
        for (const [k, v] of keys) parent.keys.set(k, v)
      } else merged.set(key, { key, label, items, keys: new Map(keys) })
    }
    sidebarFlows = [...merged.values()]
  }
  const flowGroup = groupByFrame.get(flowFrameId)
  const flowKey = flowGroup?.key
  const mergedFlowKey = flowGroup?.continues ?? flowKey
  const sidebarFlowKey = key => {
    const parent = key?.startsWith('flow:') && groups.find(group => group.key === key.slice(5))?.continues
    return parent ? 'flow:' + parent : key
  }
  // A filtered outline lists its explorations and every kept source screen across all flows.
  const visibleRoots = focusedSection && new Set([...focusedRoots].map(root =>
    root.dataset.sectionKey ?? (root.dataset.frame ? 'frame:' + root.dataset.frame : 'variant:' + root.dataset.variant)))
  let scope
  let items
  if (visibleRoots) {
    const seen = new Set()
    items = []
    const keys = new Map()
    const collectKeys = (item, parent) => {
      keys.set(item.key, parent)
      for (const child of item.children) collectKeys(child, item.key)
    }
    for (const flow of sidebarFlows) {
      for (const item of flow.items) {
        if (!visibleRoots.has(item.key) || seen.has(item.key)) continue
        seen.add(item.key)
        items.push(item)
        collectKeys(item, null)
      }
    }
    const anchor = sidebarFlows.find(flow => flow.key === mergedFlowKey) ?? outlinesByFlow.get(flowKey)
    scope = { key: anchor?.key ?? focusedSection.key, label: anchor?.label ?? focusedSection.name, items, keys }
  } else {
    scope = sidebarFlows.find(flow => flow.key === mergedFlowKey) ?? outlinesByFlow.get(flowKey)
    items = scope?.items ?? []
  }
  const liveKey = inspectedVariant ? 'variant:' + inspectedVariant : liveStep ? 'variant:' + liveStep
    : active && officialScreens.visible(active) ? 'frame:' + active : null
  const sourceKey = scope?.keys.has(liveKey) ? liveKey : null
  const activeKey = inspectedVariant || preview.hasAttribute('data-frame-selected') ? sourceKey : null
  let selectedKey = activeKey
  if (selectedOriginal) selectedKey = liveStep && selectedOriginal === active ? 'variant:' + liveStep : 'frame:' + selectedOriginal
  if (selectedComparison && linkedFrame) selectedKey = 'comparison:' + linkedFrame.id
  if (selectedFrameSurface) selectedKey = 'variant:' + selectedFrameSurface.variant
  if (selectedSection) selectedKey = selectedSection.dataset.sectionKey
  if (selectedFlow) selectedKey = 'flow:' + selectedFlow.key
  const isFlowKey = key => groups.length > 1 && key?.startsWith('flow:') && outlinesByFlow.has(key.slice(5))
  const large = (focusedSection?.ids.size ?? scope?.keys.size ?? 0) > 1000
  const pathKeys = new Set()
  if (large) {
    for (let key of [sourceKey, selectedKey, hoverKey]) {
      while (key && !pathKeys.has(key)) { pathKeys.add(key); key = scope.keys.get(key) }
    }
  }
  const flows = visibleRoots && scope ? [{ key: scope.key, label: scope.label, items }] : sidebarFlows.map(({ key, label, items }) => ({ key, label, items }))
  return { sketchItems: sketches?.outline(focusedSection?.key ?? null), primarySketch: sketches?.primaryKey, sketchSelection: sketches?.selectedKeys, large, pathKeys: [...pathKeys], items, flows,
    flowKey: mergedFlowKey, flowFrameId, activeKey, sourceKey, disclosureRequest,
    hoverKey: scope?.keys.has(hoverKey) || isFlowKey(hoverKey) ? sidebarFlowKey(hoverKey) : null,
    selectedKey: scope?.keys.has(selectedKey) || isFlowKey(selectedKey) ? sidebarFlowKey(selectedKey) : null }
}

function revealSectionRow(frame) {
  for (let section = frame.section; frame.hidden && section; section = section.parentElement.closest('.variant-section')) {
    if (section.hasAttribute('data-collapsed')) section.querySelector('.section-disclosure')?.click()
  }
}

function markFlow(group) {
  headings.get(selectedFlow)?.removeAttribute('data-selected')
  selectedFlow = group
  headings.get(group)?.setAttribute('data-selected', '')
}

const sectionPaints = new WeakMap()
function sectionPaint(section) {
  if (sectionPaints.has(section)) return sectionPaints.get(section)
  const surface = section.firstElementChild
  const paint = { element: surface, key: section.dataset.sectionKey, kind: 'Section', color: () => getComputedStyle(surface).backgroundColor,
    get bounds() { return sectionBounds.get(surface) },
    render(color) { surface.style.backgroundColor = color ?? '' } }
  sectionPaints.set(section, paint)
  return paint
}

function markSection(section) {
  sketches?.clearSelection()
  selectedFrameSurface?.markSurface(false)
  selectedFrameSurface = null
  background.select(section && sectionPaint(section))
  selectedSection?.removeAttribute('data-selected')
  selectedSection?.querySelector('.variant-section-surface button').setAttribute('aria-pressed', 'false')
  selectedSection = section
  if (section) {
    section.setAttribute('data-selected', '')
    section.querySelector('.variant-section-surface button').setAttribute('aria-pressed', 'true')
  }
}

function selectSection(key) {
  const section = map.querySelector('[data-section-key="' + CSS.escape(key) + '"]')
  if (!section || !clearCanvasSelection()) return
  flowFrameId = section.dataset.anchor
  markSection(section)
  sidebar?.changed()
  sidebar?.refreshOutline()
}

async function onOpenOutline(key, options) {
  if (!expanded || typeof key !== 'string') return
  if (key.startsWith('sketch:')) {
    if (review.visible && focusedSection) setFilterLens('canvas')
    else setReview(false)
    const id = key.slice(7)
    if (typeof options?.name === 'string') {
      sketches?.renameOutline(id, options.name)
      return
    }
    const point = sketches?.openOutline(id, { extend: options?.extend === true })
    if (!point) return
    const box = viewport.getBoundingClientRect()
    const dockLeft = dock.getBoundingClientRect().left
    if (point.x < box.left + 24 || point.x > dockLeft - 24 || point.y < 24 || point.y > box.bottom - 24)
      focusSidebarPoint((point.x - box.left - displayedCamera.x) / displayedCamera.scale,
        (point.y - box.top - displayedCamera.y) / displayedCamera.scale)
    return
  }
  if (review.visible && focusedSection && key.startsWith('variant:') && focusedSection.ids.has(key.slice(8))) {
    review.focusVariant(key.slice(8), { scrollCard: true, scrollRail: true })
    return
  }
  const visibleSource = key.startsWith('frame:') && focusedSources.has(key.slice('frame:'.length))
  if (focusedSection && !key.startsWith('section:') && !visibleSource && !focusedSection.ids.has(key.slice('variant:'.length))) clearFilter()
  else if (review.visible && focusedSection) setFilterLens('canvas', null, visibleSource ? cardAnchor(cards.get(key.slice(6))) : null)
  else setReview(false)
  if (key.startsWith('flow:')) {
    const group = groups.find(group => group.key === key.slice(5) && (groups.length > 1 || group.recorded))
    if (!group || !clearCanvasSelection()) return
    flowFrameId = group.frames[0].id
    markFlow(group)
    sidebar?.changed()
    sidebar?.refreshOutline()
    if (group.recorded) {
      fitCards(group.frames.map(frame => cards.get(frame.id)), viewport.clientWidth - dock.offsetWidth, viewport.clientHeight)
      return
    }
    const heading = headings.get(group) ?? cards.get(flowFrameId).button.firstElementChild
    const first = cards.get(flowFrameId)
    if (!isBoxInExposedViewport(first, { minScale: .45 })) {
      focusSidebarPoint(first.x + heading.offsetWidth / 2, first.y - flowHeadingSpace + heading.offsetHeight / 2)
    }
    return
  }
  if (!outlinesByFlow) getOutline()
  if (!outlinesByFlow || ![...outlinesByFlow.values()].some(flow => flow.keys.has(key))) return
  disclosureRequest = typeof options === 'boolean' ? { key, expanded: options, version: ++disclosureVersion } : undefined
  if (key.startsWith('section:')) {
    selectSection(key)
    if (selectedSection?.dataset.sectionKey === key) {
      const surface = selectedSection.querySelector('.variant-section-surface')
      const bounds = sectionBounds.get(surface)
      if (bounds && !isBoxInExposedViewport({ x: bounds.left, y: bounds.top, width: bounds.right - bounds.left, height: bounds.bottom - bounds.top }, { minScale: .45 })) {
        focusSidebarPoint((bounds.left + bounds.right) / 2, (bounds.top + bounds.bottom) / 2)
      }
    }
    return
  }
  const id = key.slice(key.indexOf(':') + 1)
  if (key === 'variant:' + id || (key === 'comparison:' + id && linkedFrame?.id === id)) {
    const frame = key.startsWith('variant:') ? variantFrames.get(id) : linkedFrame
    if (!frame || !clearCanvasSelection()) return
    revealSectionRow(frame)
    frame.open()
    focusSidebarFrame(frame.bounds)
  } else if (key === 'frame:' + id && cards.has(id)) {
    const card = cards.get(id)
    if (card.recorded) {
      if (selectFrameSurface(id)) focusSidebarFrame(card)
      return
    }
    if (!clearCanvasSelection(id)) return
    if (cards.get(id).hiddenControl) await changeView({ preset: 'desktop', anchor: id })
    await navigateToFrame(id)
  }
}

document.addEventListener('pointerdown', event => {
  pendingInspectTarget = null
  if (!event.metaKey && !event.composedPath().includes(dock) &&
      !event.target.closest?.('#variant-properties, #inspector-toggle, .vr-reaction-strip, .variant-review-box, .vr-vector-mark, .vr-vector-tag, .vr-text-mark, .vr-text-input, .vr-page-comment-badge')) {
    dismissInspectorPopover()
  }
}, true)

function setFrameSelected(selected) {
  if (!selected) pendingInspectTarget = null
  if (selectedOriginal) cards.get(selectedOriginal).button.setAttribute('aria-pressed', 'false')
  selectedOriginal = selected ? active : null
  if (selectedOriginal) {
    markFlow(null)
    // A gathered card keeps its own section's flow in Layers.
    flowFrameId = liveStep ? variantFrames.get(liveStep).id : selectedOriginal
    markSection(null)
    selectedComparison = false
    cards.get(selectedOriginal).button.setAttribute('aria-pressed', 'true')
  }
  syncFrameSelected()
}

function selectFrameSurface(id) {
  if (!clearCanvasSelection()) return false
  ensureFlowMounted(id)
  selectedOriginal = flowFrameId = id
  cards.get(id).button.setAttribute('aria-pressed', 'true')
  syncFrameSelected()
  return true
}

function syncFrameSelected() {
  const selected = Boolean(active && selectedOriginal === active)
  preview.toggleAttribute('data-frame-selected', selected)
  dock.toggleAttribute('data-canvas-page', expanded && !selected)
  syncSourceApplyingPreview()
  sidebar?.changed()
  sidebar?.refreshOutline()
}

function setActive(id, keepSelection = false, step = null) {
  if (active) cards.get(active).button.classList.remove('active')
  active = id
  // The live screen moves onto a gathered card only once its activation has
  // finished, so a loading screen never jumps onto the new card early.
  applyLiveStep(id ? step : null)
  refreshViewControls()
  if (id) cards.get(id).button.classList.add('active')
  if (keepSelection) syncFrameSelected()
  else setFrameSelected(Boolean(id))
}

// Guardrail: see docs/decisions/gathered-live-screens.md
function liveCard() {
  return (liveStep && variantFrames.get(liveStep)?.bounds) || cards.get(active)
}

function liveKey() {
  return liveStep ? 'variant:' + liveStep : active ? 'frame:' + active : null
}

function applyLiveStep(step) {
  const previous = liveStep
  const target = step && active ? variantFrames.get(step) : null
  liveStep = target?.bounds && !target.hidden && target.wrapper?.isConnected &&
    !target.wrapper.closest('[hidden], [data-collapsed]') ? step : null
  if (previous && previous !== liveStep) variantFrames.get(previous)?.setLive?.(false)
  const live = liveStep && variantFrames.get(liveStep)
  live?.setLive(true)
  live?.setStatus(null)
  document.body.toggleAttribute('data-live-step', Boolean(liveStep))
  syncFocusLiveSource()
  if (live) {
    sizeFrame(preview, live.bounds)
    sizeFrame(liveStepMarks, live.bounds)
  } else if (previous && active) {
    sizeFrame(preview, viewOf(active))
  }
  syncLiveMarks()
}

// While filtered, the live app stays over its screen only when that screen is one of the filter's sources.
function syncFocusLiveSource() {
  document.body.toggleAttribute('data-focus-live-source', Boolean(focusedSection && !liveStep && active && focusedSources.has(active)))
}

// Guardrail: see docs/decisions/comment-vs-design-tools.md
function syncLiveMarks() {
  canvasMarks?.setLiveStep(liveStep ?? (active ? 'screen:' + active : null), liveStepMarks)
}

// Return a gathered card to its photo. The live app goes back to its map card.
function leaveLiveStep() {
  if (!liveStep) return
  const wasSelected = selectedOriginal === active
  applyLiveStep(null)
  if (wasSelected && active) flowFrameId = active
  if (expanded) position()
  sidebar?.refreshOutline()
}

const gatheredPhotoOnly = item => Boolean(item.photo?.screenshotOnly) || isScreenshotOnly(framesById.get(item.sourceFrame))

// Plain click and Command-click both open the real app over the card. Regular
// clicks inside it stay blocked by lockAppClick, exactly as on the map.
async function openGathered(handle, event, { focusReview = true } = {}) {
  const item = handle.definition
  if (!expanded || resizing || event?.currentTarget?.getAttribute?.('aria-disabled') === 'true') return
  if (focusReview) review.focusCanvasVariant(item.id)
  const frame = framesById.get(item.sourceFrame)
  if (item.sourceMissing || !frame || gatheredPhotoOnly(item)) return
  if (!clearCanvasSelection(frame.id)) return
  if (liveStep !== item.id) handle.setStatus(gatheredStatus.opening)
  try { await activate(frame, undefined, false, event, handle) }
  finally {
    // A newer click can supersede this one; only a real failure stays shown.
    if (handle.definition && liveStep !== item.id && handle.status === gatheredStatus.opening) handle.setStatus(null)
  }
}

function inspectVariant(frame, action, details) {
  if (action === 'surface') {
    if (!clearCanvasSelection()) return
    selectedFrameSurface = variantFrames.get(frame.variant)
    flowFrameId = selectedFrameSurface.id
    selectedFrameSurface.mount?.()
    selectedFrameSurface.markSurface(true)
    background.select(selectedFrameSurface.paintSurface)
    review.focusCanvasVariant(frame.variant)
    sidebar?.refreshOutline()
    return true
  }
  if (action === 'focus-layer') {
    const bounds = variantFrames.get(frame.variant)?.bounds
    if (expanded && inspectedVariant === frame.variant && bounds && !isBoxInExposedViewport(bounds) &&
        Number.isFinite(details?.x) && Number.isFinite(details?.y)) {
      focusSidebarPoint(bounds.x + details.x, bounds.y + bounds.labelHeight + details.y)
    }
    return
  }
  if (action === 'blur-floating' && inspectedVariant === frame.variant) {
    if (dock.hasAttribute('data-inspector-floating')) {
      dock.firstElementChild?.dispatchEvent(new Event('hide-workspace-inspector'))
      dock.removeAttribute('data-inspector-floating')
    }
    return
  }
  if (action === 'selection' && inspectedVariant === frame.variant) {
    review.selectCanvasElement(frame.variant, details?.element)
    dock.toggleAttribute('data-frame-properties', !details)
    background.select(details ? null : variantFrames.get(frame.variant)?.paintSurface)
    if (details && !dock.hasAttribute('data-inspector-open') && !dock.hasAttribute('data-inspector-floating')) {
      if (dock.firstElementChild) {
        dock.firstElementChild.dispatchEvent(new CustomEvent('open-workspace-inspector', { detail: { design: true, floating: true } }))
      } else {
        dock.setAttribute('data-inspector-floating', '')
      }
    }
  }
  if (action !== 'start') {
    if (action === 'stop' && inspectedVariant === frame.variant) {
      review.selectCanvasElement(frame.variant, null)
      inspectedVariant = null
      dock.removeAttribute('data-frame-properties')
      background.select(null)
      if (dock.hasAttribute('data-inspector-floating')) {
        dock.firstElementChild?.dispatchEvent(new Event('hide-workspace-inspector'))
        dock.removeAttribute('data-inspector-floating')
      } else if (focusedSection) {
        review.showFeedbackTab()
      }
    }
    sidebar.inspectVariant(frame, action, details)
    if (action === 'stop') sidebar.refreshOutline()
    return
  }
  const docked = dock.hasAttribute('data-inspector-open')
  const openFloating = !docked && Boolean(details?.command)
  markSection(null)
  markFlow(null)
  selectedComparison = false
  inspectedVariant = frame.variant
  flowFrameId = variantFrames.get(frame.variant).id
  review.focusCanvasVariant(frame.variant)
  setFrameSelected(false)
  const before = frame.app.getBoundingClientRect()
  const board = viewport.getBoundingClientRect()
  const wasInView = before.left >= board.left && before.right <= board.right - dock.offsetWidth + 1
  sidebar.inspectVariant(frame, action, details)
  if (dock.firstElementChild) {
    dock.firstElementChild.dispatchEvent(new Event('clear-workspace-selection', { cancelable: true }))
    if (docked || openFloating) {
      dock.firstElementChild.dispatchEvent(new CustomEvent('open-workspace-inspector', {
        detail: { design: true, floating: openFloating },
      }))
    }
    background.select(variantFrames.get(frame.variant).paintSurface)
    dock.setAttribute('data-frame-properties', '')
  } else if (openFloating) {
    dock.setAttribute('data-inspector-floating', '')
  }
  if (!docked) return
  const left = viewport.getBoundingClientRect().left
  const width = viewport.clientWidth - (document.querySelector('#variant-properties').offsetWidth || dock.offsetWidth)
  if (width <= 0) return
  // Opening the sidebars changes the usable canvas. Keep the same screen
  // position where possible, and keep a formerly visible frame within view.
  camera.x += board.left - left
  if (wasInView) {
    const ratio = Math.max(minZoom / camera.scale, Math.min(1, Math.max(1, width - 16) / before.width))
    const originalX = before.left - left
    const targetX = Math.max(0, Math.min(originalX, width - before.width * ratio))
    camera.x = targetX - (originalX - camera.x) * ratio
    const centerY = before.top + before.height / 2 - board.top
    camera.y = centerY - (centerY - camera.y) * ratio
    camera.scale *= ratio
  }
  position()
}

function dismissInspectorPopover() {
  if (!dock.hasAttribute('data-inspector-floating')) return
  if (inspectedVariant) sidebar?.leaveVariant()
  dock.firstElementChild?.dispatchEvent(new Event('hide-workspace-inspector'))
  dock.removeAttribute('data-inspector-floating')
}

function clearCanvasSelection(destinationId) {
  sidebar?.leaveVariant()
  if (!expanded) return
  const clearSelection = new Event('clear-workspace-selection', { cancelable: true })
  if (dock.firstElementChild?.dispatchEvent(clearSelection) === false) return
  const reuse = destinationId && preparation?.frame.id === destinationId
  clearHoverTimers()
  hoverCard = inspectHover = null
  if (candidate && !reuse) cancelCandidate()
  if (!reuse) {
    spaReuseRequest++
    request++
    pendingInspectPoint = null
    setPending(null)
    viewport.removeAttribute('data-spa-switching')
  }
  markSection(null)
  markFlow(null)
  selectedComparison = false
  setFrameSelected(false)
  return true
}

function clearCanvasInspection() {
  if (!expanded) { dismissInspectorPopover(); return }
  if (clearCanvasSelection()) dismissInspectorPopover()
}

// A split row's "From" link: pan to the screen the row continues from, keeping the zoom.
function panToScreen(id) {
  if (!expanded || !cards.has(id)) return
  ensureFlowMounted(id)
  center(id, viewport.clientWidth - dock.offsetWidth)
  position()
}

function center(id, width = viewport.clientWidth) {
  centerCard(cards.get(id), width)
}

function centerCard(card, width = viewport.clientWidth) {
  camera.x = Math.round((width - card.width * camera.scale) / 2 - card.x * camera.scale)
  camera.y = Math.round((viewport.clientHeight - card.height * camera.scale) / 2 - card.y * camera.scale)
}

function exposedCanvasBounds() {
  const view = viewport.getBoundingClientRect()
  const visible = window.visualViewport
  const sidebar = document.querySelector('#workspace-sidebar').getBoundingClientRect()
  const inspector = (document.querySelector('#variant-properties') || dock).getBoundingClientRect()
  return {
    view,
    left: Math.max(view.left, visible.offsetLeft, sidebar.right),
    right: Math.min(view.right, visible.offsetLeft + visible.width, inspector.left),
    top: Math.max(view.top, visible.offsetTop),
    bottom: Math.min(view.bottom, visible.offsetTop + visible.height),
  }
}

// Once a frame is already visible in the exposed canvas, clicking it or its layers keeps the camera still.
function isBoxInExposedViewport(box, { minScale = 0 } = {}) {
  if (!box || camera.scale < minScale) return false
  const { view, left, right, top, bottom } = exposedCanvasBounds()
  const width = right - left, height = bottom - top
  if (width <= 0 || height <= 0) return false
  const x1 = view.left + camera.x + box.x * camera.scale
  const y1 = view.top + camera.y + box.y * camera.scale
  const x2 = x1 + box.width * camera.scale
  const y2 = y1 + ((box.labelHeight ?? 0) + box.height) * camera.scale
  const ox = Math.min(x2, right) - Math.max(x1, left)
  const oy = Math.min(y2, bottom) - Math.max(y1, top)
  if (ox <= 0 || oy <= 0) return false
  return ox >= Math.min(Math.max(1, x2 - x1), width) * .25 && oy >= Math.min(Math.max(1, y2 - y1), height) * .25
}

function isBoxFullyInExposedViewport(box) {
  if (!box) return false
  const { view, left, right, top, bottom } = exposedCanvasBounds()
  const width = right - left, height = bottom - top
  if (width <= 0 || height <= 0) return false
  const x1 = view.left + camera.x + box.x * camera.scale
  const y1 = view.top + camera.y + box.y * camera.scale
  const w = box.width * camera.scale
  const h = ((box.labelHeight ?? 0) + box.height) * camera.scale
  const pad = 12
  const fitX = w <= width - pad * 2 ? (x1 >= left + pad && x1 + w <= right - pad) : (x1 <= left + pad && x1 + w >= right - pad)
  const fitY = h <= height - pad * 2 ? (y1 >= top + pad && y1 + h <= bottom - pad) : (y1 <= top + pad && y1 + h >= bottom - pad)
  return fitX && fitY
}

// Sidebar navigation centers on the exposed canvas after the new panels mount.
function focusSidebarPoint(x, y, scale = .5) {
  const { view, left, right, top, bottom } = exposedCanvasBounds()
  camera.scale = scale
  camera.x = (left + right) / 2 - view.left - x * camera.scale
  camera.y = (top + bottom) / 2 - view.top - y * camera.scale
  position()
}

function focusSidebarFrame(card, scale) {
  if (isBoxInExposedViewport(card, { minScale: scale === undefined ? .45 : 0 })) return
  focusSidebarPoint(card.x + card.width / 2, card.y + card.labelHeight + card.height / 2, scale)
}

function navigateToFrame(id) {
  const frame = framesById.get(id)
  if (!frame) return false
  if (expanded) focusSidebarFrame(cards.get(id))
  return activate(frame)
}

function focusEditFrame() {
  camera.scale = .9
  centerCard(liveCard(), viewport.clientWidth - dock.offsetWidth)
  position()
}

function setPending(card, destination) {
  clearTimeout(pendingIndicatorTimer)
  pendingCard?.removeAttribute('aria-busy')
  pendingCard?.removeAttribute('data-loading')
  pendingCard?.removeAttribute('data-opening')
  if (destination) dock.dataset.openingFrame = destination.label || destination.route
  else delete dock.dataset.openingFrame
  pendingCard = card
  if (card) {
    card.setAttribute('aria-busy', 'true')
    card.toggleAttribute('data-opening', Boolean(destination))
    pendingIndicatorTimer = setTimeout(() => {
      card.setAttribute('data-loading', '')
      refreshViewControls()
    }, 250)
  }
  refreshViewControls()
}

const frameThemeOf = frame => frame?.theme || 'light'
const liveThemeOf = doc => doc?.defaultView?.__liFrameTheme?.mode || 'light'
const isReopenableBase = (frame, theme = 'light') => !frame.steps.length && !isScreenshotOnly(frame) && frameThemeOf(frame) === theme

function currentFrame() {
  const route = routeOf(preview)
  const doc = preview.contentDocument
  if (!route || !hasRenderedText(doc)) return
  const theme = liveThemeOf(doc)
  const onRoute = (framesByRoute.get(mappedRoute(route)) ?? []).filter(frame => !isScreenshotOnly(frame) && frameThemeOf(frame) === theme)
  if (!onRoute.length && route.includes('?')) {
    return data.frames.find(frame => frame.route === route.split('?')[0] && isReopenableBase(frame, theme))
  }
  const surfaces = observeSurfaces(doc)
  const exact = onRoute.filter(frame => frame.steps.length && matchesCheckpoint(doc, frame, surfaces))
  if (exact.length === 1) return exact[0]
  if (exact.length > 1) return exact.find(frame => frame.id === active) ?? onRoute.find(frame => isReopenableBase(frame, theme))
  return onRoute.find(frame => isReopenableBase(frame, theme))
}

function verifiedFrameState(frame) {
  const route = mappedRoute(routeOf(frame))
  if (!scenarioRoutes.has(route)) return undefined
  const doc = frame.contentDocument
  if (!doc?.body) return 'unverified'
  const theme = liveThemeOf(doc)
  const surfaces = observeSurfaces(doc)
  const onRoute = data.frames.filter(item => item.route === route && !isScreenshotOnly(item) && frameThemeOf(item) === theme)
  const scenarios = onRoute.filter(item => item.steps.length)
  const matches = scenarios.filter(item => matchesCheckpoint(doc, item, surfaces))
  // An empty checkpoint can only distinguish a scenario by a different heading.
  if (matches.length === 1 && (matches[0].checkpoint.length ||
      (matches[0].heading && onRoute.filter(item => item.heading === matches[0].heading).length === 1))) {
    return frameStates.get(matches[0].id)
  }
  const base = onRoute.filter(item => !item.steps.length && matchesCheckpoint(doc, item, surfaces) &&
    surfaces.every(surface => (surface.role === 'selected-tab' && !item.checkpoint.some(check => check.role === 'selected-tab')) ||
      item.checkpoint.some(check => check.role === surface.role && check.label === surface.label)))
  return !matches.length && base.length === 1 ? frameStates.get(base[0].id) : 'unverified'
}

let syncRetryTimer
let syncRetryCount = 0
function syncLiveFrame() {
  clearTimeout(syncRetryTimer)
  if (!expanded || candidate) return
  const recordingSelected = selectedFlow?.recorded || cards.get(selectedOriginal)?.recorded
  const frame = currentFrame()
  if (!frame) {
    const doc = preview.contentDocument
    if (!doc || doc.readyState !== 'complete' || doc.URL === 'about:blank' || !hasRenderedText(doc)) {
      preview.style.visibility = 'hidden'
      // Initial app or nested iframe is still mounting: position the board now and retry briefly.
      if (!active && !keepReloadedPosition && !map.style.transform && data.frames[0]) {
        center(data.frames[0].id)
        position()
      }
      if (syncRetryCount < 40) {
        syncRetryCount++
        syncRetryTimer = setTimeout(syncLiveFrame, 150)
      }
      return
    }
    syncRetryCount = 0
    setActive(null, recordingSelected)
    preview.style.visibility = 'hidden'
    const hasCanvasContent = cards.size > 0 || variantFrames.size > 0
    dock.inert = !hasCanvasContent
    unmapped = true
    message(hasCanvasContent ? '' : 'The current page is outside this map')
    return
  }
  syncRetryCount = 0
  setActive(frame.id, recordingSelected)
  if (preview.contentDocument) applyFrameTheme(preview.contentDocument, frame.theme || 'light')
  showLinkedFrame()
  sizeFrame(preview, viewOf(frame.id))
  if (!keepReloadedPosition && !recordingSelected) {
    if (linkedFrame?.id === frame.id) centerLinkedPair(frame.id)
    else center(frame.id)
  }
  keepReloadedPosition = false
  position()
  if (unmapped) { unmapped = false; message('') }
  preview.style.visibility = ''
  if (!dock.hasAttribute('data-attachment-status')) dock.inert = false
}

function cancelCandidate() {
  request++
  candidate?.inspectorStartup?.cancel()
  candidate?.remove()
  candidate = null
  preparation = null
  setPending(null)
}

// `fixed` skips hug fitting: a gathered card already has its screen's size.
function prepare(frame, fixed = false) {
  if (preparation?.frame.id === frame.id && preparation.fixed === fixed) return preparation
  cancelCandidate()
  const signal = request
  const current = () => signal === request
  const next = document.createElement('iframe')
  candidate = next
  next.className = 'flow-candidate'
  next.title = 'Preparing selected app frame'
  next.inert = true
  const frameTheme = frame.theme === 'dark' ? 'dark' : 'light'
  next.name = 'li-frame-theme:' + frameTheme
  next.style.colorScheme = frameTheme
  const view = fixed ? { ...presets.desktop, preset: 'desktop', mode: 'fixed' } : viewOf(frame.id)
  sizeFrame(next, expanded || !preview.clientWidth ? presets[view.preset] : { width: preview.clientWidth, height: preview.clientHeight })
  next.addEventListener('load', () => {
    if (!current()) return
    const doc = next.contentDocument
    if (!doc || doc.URL === 'about:blank') return
    applyFrameTheme(doc, frame.theme || 'light')
    if (document.body.hasAttribute('data-canvas-editor') && next !== preview && doc.head) {
      for (const name of ['workspace-editor.mjs', 'variant-editor.mjs', 'inspector-request.mjs', 'component-preview.js', 'variant-runtime.mjs']) {
        const link = doc.createElement('link')
        link.rel = 'modulepreload'
        link.href = '/__inspector-flow/' + name
        doc.head.append(link)
      }
    }
  }, { once: true })
  next.src = frame.startRoute ?? frame.route
  preview.after(next)
  async function replay() {
    const doc = await replayFrame(next, frame, current, { retryReload: data.syntheticData === true })
    applyFrameTheme(doc, frame.theme || 'light')
    let result
    if (view.mode === 'fixed') result = view
    else if (fixed) result = { ...presets[view.preset], preset: view.preset, mode: 'fixed' }
    else {
      const fitted = await fitFrame(next, frame, { preset: view.preset, mode: 'hug' }, presets[view.preset], current)
      if (fitted) result = fitted
      else {
        sizeFrame(next, presets[view.preset])
        await waitFor(() => doc === next.contentDocument && matchesCheckpoint(doc, frame), current)
        result = { ...presets[view.preset], preset: view.preset, mode: 'fixed' }
      }
    }
    entry.readyDone = true
    return result
  }
  let ready
  const entry = { frame, fixed, next, current, readyDone: false, get ready() { return ready ??= replay() } }
  preparation = entry
  return preparation
}

// Reuse the same single staged document as canvas hover. Merely moving down
// the Flows list should never activate a screen or start loading every row.
function warmNavigation(id) {
  if (!expanded || pendingCard || resizing) return
  if (navigationHover === id) return
  clearHoverTimers()
  if (navigationHover && preparation?.frame.id === navigationHover) cancelCandidate()
  navigationHover = id
  if (!id || id === active || !framesById.has(id) || cards.get(id).hiddenControl || isScreenshotOnly(framesById.get(id))) return
  warmTimer = setTimeout(() => {
    warmTimer = null
    if (!expanded || pendingCard || resizing || navigationHover !== id) return
    // Stage the route only. Replaying buttons or opening dialogs belongs to
    // the click, since an arbitrary app can attach side effects to a control.
    prepare(framesById.get(id))
  }, 100)
}

function clearHoverTimers() {
  clearTimeout(warmTimer)
  clearTimeout(activateTimer)
  warmTimer = null
}

function clearHover() {
  clearHoverTimers()
  hoverCard = inspectHover = null
  if (candidate && !pendingCard) cancelCandidate()
}

let spaMisses = 0
let spaConfirmed = false

function allowedSurfacesFor(frame) {
  const allowed = [...(frame.checkpoint ?? [])]
  if (frame.steps.length) {
    for (const candidate of data.frames) {
      if (!candidate.steps.length && candidate.route === frame.route && candidate.checkpoint?.length) {
        allowed.push(...candidate.checkpoint)
      }
    }
  }
  return allowed
}

// `leftovers` are the previous frame's Tier-2 entries (a floating panel, a pressed toggle). They
// are rechecked only when that frame had one, so an ordinary switch never pays for the style scan.
function hasUnrelatedSurfaces(doc, allowed, leftovers = []) {
  const unrelated = surface => !allowed.some(item => item.role === surface.role && item.label === surface.label)
  if (observeSurfaces(doc).some(surface => surface.role !== 'tabpanel' && surface.role !== 'selected-tab' && unrelated(surface))) return true
  const stale = leftovers.filter(unrelated)
  return stale.length > 0 && observeOverlays(doc).some(item => stale.some(old => old.role === item.role && old.label === item.label))
}

const tierTwoOf = frame => (frame?.checkpoint ?? []).filter(check => tierTwoRoles.has(check.role))

function deliverInspectPoint(iframe) {
  if (!pendingInspectPoint || !iframe.contentDocument?.defaultView || !iframe.dataset.inspectorDocument) return
  const pt = pendingInspectPoint
  pendingInspectPoint = null
  review.leaveFeedbackTab()
  const doc = iframe.contentDocument
  const pointed = doc.defaultView?.LocalhostInspector?.pointedElement ?? window.LocalhostInspector?.pointedElement
  const target = pointed?.(doc, {
    x: pt.rx * doc.defaultView.innerWidth,
    y: pt.ry * doc.defaultView.innerHeight,
  })
  target?.dispatchEvent(new CustomEvent('select-inspector-variable-use', {
    bubbles: true, composed: true, cancelable: true, detail: { floating: true },
  }))
}

let spaReuseRequest = 0

function isPushStatePatched(win) {
  try {
    return Boolean(win && win.history?.pushState !== win.History?.prototype?.pushState)
  } catch { return false }
}

function isCandidateLoaded(prep) {
  if (!prep) return false
  if (prep.readyDone) return true
  try {
    const doc = prep.next?.contentDocument
    return Boolean(doc && doc.readyState === 'complete' && hasRenderedText(doc) &&
      routesEquivalent(flowRoute(doc.location), prep.frame.route) &&
      !prep.frame.steps.length && matchesCheckpoint(doc, prep.frame))
  } catch { return false }
}

function canFastSpaHover(frame) {
  if (!expanded || spaMisses >= 2 || !preview.dataset.inspectorDocument) return false
  if (frame.kind === 'component-matrix' || currentFrame()?.kind === 'component-matrix') return false
  const win = preview.contentWindow
  const prevRoute = routeOf(preview)
  if (!win || !prevRoute || isAuthRoute(prevRoute)) return false
  return prevRoute === frame.route || spaConfirmed || isPushStatePatched(win)
}

async function trySpaReuse(frame, expectedState, hoverOnly, viewBeforeActivation, gathered = null) {
  // Yield to a staged candidate only if it has already finished loading.
  // An unfinished hover candidate must never veto a faster live SPA transition,
  // and must stay intact so fallback prepare(frame) reuses it if SPA reuse fails.
  if (!expanded || (preparation && preparation.frame.id === frame.id && isCandidateLoaded(preparation))) return null
  // A recipe always replays from a fresh hidden document, never over the live page's state.
  if (isRecipeFrame(frame) || frame.kind === 'component-matrix' || currentFrame()?.kind === 'component-matrix') return null
  const doc = preview.contentDocument
  const win = doc?.defaultView
  const prevRoute = routeOf(preview)
  if (!doc || !win || !prevRoute || isAuthRoute(prevRoute)) return null
  const sameRoute = prevRoute === frame.route
  if (!sameRoute && (!preview.dataset.inspectorDocument || spaMisses >= 2)) return null
  const attached = document.body.hasAttribute('data-inspector-watching') || document.body.hasAttribute('data-canvas-editor')
  if (attached && !preview.dataset.inspectorDocument) return null
  const keepSameCandidate = preparation?.frame.id === frame.id
  if (!keepSameCandidate) {
    request++
    candidate?.inspectorStartup?.cancel()
    candidate?.remove()
    candidate = null
    preparation = null
  }
  const signal = request
  const spaSignal = ++spaReuseRequest
  const ownPreview = preview
  const current = () => signal === request && spaSignal === spaReuseRequest
  const prevFrame = active ? framesById.get(active) : currentFrame()
  const prevTheme = prevFrame?.theme || 'light'
  const prevVisibility = preview.style.visibility
  const prevView = active ? viewOf(active) : viewBeforeActivation
  const targetView = gathered ? { ...presets.desktop, preset: 'desktop', mode: 'fixed' } : viewOf(frame.id)
  const pushPatched = isPushStatePatched(win)
  // Keep the outgoing active card's photo visible underneath while the live iframe
  // transitions invisibly so the previously active card never disappears.
  viewport.toggleAttribute('data-spa-switching', true)
  contextTransitions++
  try {
    sizeFrame(preview, presets[targetView.preset])
    applyFrameTheme(doc, frame.theme || 'light')
    if (sameRoute) {
      const allowed = allowedSurfacesFor(frame)
      const leftovers = tierTwoOf(prevFrame)
      if (hasUnrelatedSurfaces(doc, allowed, leftovers)) {
        const target = doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : doc.body
        target?.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
        try {
          await waitFor(() => routeOf(preview) !== prevRoute || !hasUnrelatedSurfaces(doc, allowed, leftovers), current, () => doc, 200)
        } catch { /* Fall through to check below. */ }
        if (!current()) return false
      }
      if (routeOf(preview) !== prevRoute || hasUnrelatedSurfaces(doc, allowed, leftovers)) throw Error('unrelated-surfaces')
      // Ensure base-route surfaces (e.g. a parent Settings dialog) were not dismissed.
      const baseSurfaces = data.frames.find(f => !f.steps.length && f.route === frame.route && f.checkpoint?.length)?.checkpoint
      if (baseSurfaces?.length && !matchesCheckpoint(doc, { ...frame, heading: null, checkpoint: baseSurfaces })) {
        throw Error('base-surface-missing')
      }
    } else {
      let structuralChange = false
      const isAppNode = node => {
        const el = node?.nodeType === 1 ? node : node?.parentElement
        return Boolean(el && !String(el.id || '').startsWith('localhost-inspector') && !el.closest?.('[id^="localhost-inspector"]'))
      }
      const observer = new win.MutationObserver(records => {
        for (const r of records) {
          if (r.type === 'characterData' && isAppNode(r.target)) { structuralChange = true; return }
          if (r.type !== 'childList') continue
          for (const n of r.addedNodes) if (isAppNode(n)) { structuralChange = true; return }
          for (const n of r.removedNodes) if (isAppNode(n)) { structuralChange = true; return }
        }
      })
      if (doc.body) observer.observe(doc.body, { childList: true, characterData: true, subtree: true })
      let popstateTimer = null
      const dispatchPopstate = () => {
        try { win.dispatchEvent(new win.PopStateEvent('popstate', { state: win.history.state })) }
        catch { /* Frame navigated or closed. */ }
      }
      const expectAuth = isAuthRoute(frame.route)
      try {
        win.history.pushState({}, '', frame.route)
        if (!pushPatched) {
          popstateTimer = win.setTimeout(dispatchPopstate, 0)
        } else {
          // Routers like TanStack History listen directly to pushState; only send a
          // fallback popstate if a patched pushState (e.g. telemetry wrapper) didn't render.
          popstateTimer = win.setTimeout(() => { if (!structuralChange) dispatchPopstate() }, 60)
        }
        await waitFor(() => {
          const actual = flowRoute(doc.location)
          if (!expectAuth && isAuthRoute(actual)) throw Error('redirected')
          return structuralChange && routesEquivalent(actual, frame.route)
        }, current, () => doc, pushPatched ? 650 : 250)
        spaMisses = 0
        spaConfirmed = true
      } catch (err) {
        if (current() && !structuralChange && routesEquivalent(flowRoute(doc.location), frame.route)) spaMisses++
        throw err
      } finally {
        if (popstateTimer !== null) win.clearTimeout(popstateTimer)
        observer.disconnect()
      }
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      if (!current()) return false
    }
    resetScrollPositions(doc)
    await replayStepsAndCheckpoint(doc, preview, frame, current, 1800)
    if (!current()) return false
    if (expectedState && verifiedFrameState(preview) !== expectedState) throw Error('state-mismatch')
    let fitted = targetView
    if (targetView.mode === 'hug' && !gathered) {
      fitted = await fitFrame(preview, frame, { preset: targetView.preset, mode: 'hug' }, presets[targetView.preset], current) ||
        { ...presets[targetView.preset], preset: targetView.preset, mode: 'fixed' }
      if (fitted.mode === 'fixed') sizeFrame(preview, presets[targetView.preset])
    }
    if (!current()) return false
    if (!gathered && (fitted.mode !== viewBeforeActivation.mode || fitted.height !== viewBeforeActivation.height)) {
      saveView(frame.id, fitted)
      layout()
    }
    if (candidate) {
      request++
      candidate.inspectorStartup?.cancel()
      candidate.remove()
      candidate = null
      preparation = null
    }
    setActive(frame.id, hoverOnly, gathered?.variant)
    preview.style.visibility = ''
    if (spaSignal === spaReuseRequest) viewport.removeAttribute('data-spa-switching')
    position()
    sidebar?.changed()
    if (!hoverOnly) deliverInspectPoint(preview)
    return true
  } catch (err) {
    if (!current()) return false
    const settledMismatch = !sameRoute && !frame.steps.length && !frame.checkpoint.length &&
      err?.stage === 'checkpoint' && err?.actualHeading
    try {
      const navigatedAway = routeOf(preview) !== prevRoute
      let rollbackPopstateTimer = null
      if (navigatedAway) {
        win.history.replaceState({}, '', prevRoute)
        const dispatchRollbackPopstate = () => {
          try { win.dispatchEvent(new win.PopStateEvent('popstate', { state: {} })) }
          catch { /* Frame navigated or closed. */ }
        }
        if (!pushPatched) {
          rollbackPopstateTimer = win.setTimeout(dispatchRollbackPopstate, 0)
        } else if (prevFrame && !prevFrame.steps.length) {
          rollbackPopstateTimer = win.setTimeout(() => {
            if (!matchesCheckpoint(doc, prevFrame)) dispatchRollbackPopstate()
          }, 60)
        }
      }
      applyFrameTheme(doc, prevTheme)
      sizeFrame(preview, (liveStep && liveCard()) || prevView)
      if (navigatedAway && active && prevFrame) {
        let restored = false
        if (!prevFrame.steps.length) {
          try {
            await waitFor(() => routesEquivalent(routeOf(preview), prevRoute) && matchesCheckpoint(doc, prevFrame), current, () => doc, 450)
            restored = true
          } catch { /* Fall back to saved photo below. */ }
        }
        if (rollbackPopstateTimer !== null) win.clearTimeout(rollbackPopstateTimer)
        if (!restored && current()) {
          // Rollback didn't restore the previous live state cleanly; show its saved photo instead.
          const prevCard = cards.get(active)
          prevCard?.button.classList.remove('active')
          prevCard?.button.setAttribute('aria-pressed', 'false')
          active = null
          applyLiveStep(null)
          setFrameSelected(false)
          preview.style.visibility = 'hidden'
        }
      } else if (rollbackPopstateTimer !== null) {
        win.clearTimeout(rollbackPopstateTimer)
      }
    } catch { /* Fall through to clean iframe reload. */ }
    if (!current()) return false
    if (active) preview.style.visibility = prevVisibility
    if (settledMismatch) {
      gathered?.setStatus(gatheredStatus.failed)
      if (!hoverOnly) message(`Could not reopen ${frame.label} (page showed "${err.actualHeading}")`)
      setPending(null)
      return false
    }
    return null
  } finally {
    if (!current() && expanded && preview === ownPreview && active && prevFrame && active === prevFrame.id) {
      const liveDoc = preview.contentDocument
      const liveRoute = routeOf(preview)
      const expectedTheme = prevFrame.theme || 'light'
      const actualTheme = liveDoc?.documentElement?.classList.contains('dark') ? 'dark' : 'light'
      const mismatch = !liveDoc || !routesEquivalent(liveRoute, prevRoute) ||
        !matchesCheckpoint(liveDoc, prevFrame) || actualTheme !== expectedTheme ||
        (!prevFrame.steps.length && hasUnrelatedSurfaces(liveDoc, allowedSurfacesFor(prevFrame)))
      if (mismatch) {
        const prevCard = cards.get(active)
        prevCard?.button.classList.remove('active')
        active = null
        applyLiveStep(null)
        preview.style.visibility = 'hidden'
        syncFrameSelected()
      }
    }
    if (spaSignal === spaReuseRequest) viewport.removeAttribute('data-spa-switching')
    contextTransitions--
  }
}

// Proxy-Canvas under synthetic data can share the saved fake-data sign-in with
// this browser. It is tried at most once per Canvas load, and only after an app
// frame was redirected to sign-in, so a working session is never replaced.
let savedSignIn = 'untried'
async function applySavedSignIn() {
  savedSignIn = 'unavailable'
  try {
    const response = await fetch('./saved-sign-in', { method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' }, body: '{}' })
    if (!response.ok) return false
    const body = await response.json()
    // App frames share this origin, so their storage is this page's storage.
    for (const entry of body.localStorage ?? []) localStorage.setItem(entry.name, entry.value)
    savedSignIn = 'applied'
    return true
  } catch { return false }
}

// `gathered` is the gathered card that was clicked, if any. Its photo supplies
// the Command-click point and the spinner, and the live app lands on it.
async function activate(frame, expectedState, hoverOnly = false, clickEvent = null, gathered = null) {
  if (resizing) return
  if (hoverOnly) gathered = null
  if (frame.recorded) return !hoverOnly && selectFrameSurface(frame.id)
  if (isScreenshotOnly(frame)) {
    if (!hoverOnly) message(screenshotReason(frame))
    return false
  }
  if (hoverOnly && !hoverMayReplay(frame)) return false
  ensureFlowMounted(frame.id)
  if (!hoverOnly) {
    pendingInspectTarget = null
    pendingInspectPoint = null
    if (clickEvent?.metaKey) {
      review.leaveFeedbackTab()
      const card = cards.get(frame.id)
      const img = gathered ? gathered.photoElement : card?.sharpImage || (card?.image && !card.image.hidden ? card.image : null) || card?.button
      const rect = img?.getBoundingClientRect()
      if (rect && rect.width > 0 && rect.height > 0) {
        pendingInspectPoint = {
          rx: Math.max(0, Math.min(1, (clickEvent.clientX - rect.left) / rect.width)),
          ry: Math.max(0, Math.min(1, (clickEvent.clientY - rect.top) / rect.height)),
        }
      }
    }
  }
  clearHoverTimers()
  navigationHover = null
  if (!expectedState && frame.id === active && !preview.style.visibility && routesEquivalent(routeOf(preview), frame.route) &&
      matchesCheckpoint(preview.contentDocument, frame) &&
      (frame.steps.length || (currentFrame()?.id === frame.id && observeSurfaces(preview.contentDocument).every(surface =>
        surface.role === 'tabpanel' || surface.role === 'selected-tab' ||
        frame.checkpoint.some(item => item.role === surface.role && item.label === surface.label))))) {
    if (!hoverOnly) {
      activationId++
      if (candidate) cancelCandidate()
      // Already live: move it to the clicked card (gathered or map) at once.
      applyLiveStep(gathered?.variant)
      if (expanded) position()
      setFrameSelected(true)
      deliverInspectPoint(preview)
    }
    return true
  }
  const pendingTarget = gathered?.wrapper ?? cards.get(frame.id).button
  if (pendingCard === pendingTarget) return
  const activation = ++activationId
  const viewBeforeActivation = viewOf(frame.id)
  setPending(pendingTarget, expanded && !hoverOnly ? frame : null)
  message('')
  const reused = await trySpaReuse(frame, expectedState, hoverOnly, viewBeforeActivation, gathered)
  if (activation !== activationId) return false
  if (reused !== null) {
    if (reused) setPending(null)
    return reused
  }
  const { next, current: prepCurrent, ready } = prepare(frame, Boolean(gathered))
  const current = () => activation === activationId && prepCurrent()
  let retryWithSavedSignIn = false
  if (!hoverOnly && document.body.hasAttribute('data-canvas-editor')) next.inspectorStartup ??= prepareWorkspaceInspector()
  setPending(pendingTarget, expanded && !hoverOnly ? frame : null)
  message('')
  try {
    const fitted = await ready
    if (!current()) return
    if (expectedState && verifiedFrameState(next) !== expectedState) throw Error('State unavailable')

    const attached = document.body.hasAttribute('data-inspector-watching') || document.body.hasAttribute('data-canvas-editor')
    preview.remove()
    if (attached) {
      dock.inert = true
      dock.dataset.attachmentStatus = 'Connecting Inspector…'
    }
    next.id = 'app-preview'
    next.className = ''
    next.title = 'Active app frame'
    next.inert = false
    preview = next
    if (!expanded) preview.removeAttribute('style')
    candidate = null
    preparation = null
    if (!gathered && (fitted.mode !== viewBeforeActivation.mode || fitted.height !== viewBeforeActivation.height)) {
      saveView(frame.id, fitted)
      layout()
    }
    setActive(frame.id, hoverOnly, gathered?.variant)
    position()
    if (fitted.mode === 'fixed' && viewBeforeActivation.mode === 'hug') message('Opened with fixed height. The page could not expand.')
    watchLiveFrame(preview)
    // Release the card spinner as soon as the live app is on screen; dock.inert
    // continues gating Inspector writes until dataset.inspectorDocument attaches.
    setPending(null)
    if (attached) {
      try { await waitFor(() => next.dataset.inspectorDocument, current) }
      catch {
        if (current()) {
          delete dock.dataset.openingFrame
          dock.dataset.attachmentStatus = 'Inspector could not connect to this page.'
          message('Opened ' + frame.label + '. Inspector could not attach.')
        }
      } finally {
        if (next === preview && next.dataset.inspectorDocument) {
          delete dock.dataset.attachmentStatus
          dock.inert = false
        }
      }
    }
    return true
  } catch (error) {
    const authRedirect = error?.stage === 'redirect' && isAuthRoute(error.actualRoute)
    if (current() && authRedirect && !hoverOnly && savedSignIn === 'untried' && await applySavedSignIn()) {
      retryWithSavedSignIn = true
    } else if (current()) {
      pendingInspectPoint = null
      const suffix = authRedirect && savedSignIn === 'applied'
        ? ` (redirected to ${error.actualRoute}). Saved sign-in expired — rerun --sign-in`
        : authRedirect
        ? ` (redirected to ${error.actualRoute} — sign in in App view to inspect live)`
        : error?.stage === 'redirect' && error.actualRoute
          ? ` (redirected to ${error.actualRoute})`
          : error?.stage === 'cancelled'
            ? ' (stopped by your input)'
          : error?.stage === 'control' && error.controlLabel
            ? ` (control "${error.controlLabel}" not found)`
            : error?.stage === 'checkpoint' && error.actualHeading
              ? ` (page showed "${error.actualHeading}")`
              : error?.stage === 'checkpoint'
                ? ' (expected state did not appear)'
                : error?.stage === 'load'
                  ? ' (page did not finish loading)'
                  : ''
      const action = authRedirect
        ? {
          label: 'Open App to sign in',
          onClick: () => {
            pendingAuthFrame = { frame, gathered }
            message('')
            preview.src = new URL(error.actualRoute, data.origin).href
            if (expanded) toggleView()
          },
        }
        : null
      message('Could not reopen ' + frame.label + suffix, action)
      gathered?.setStatus(gatheredStatus.failed)
    }
  } finally {
    if (current()) {
      candidate?.inspectorStartup?.cancel()
      candidate?.remove()
      candidate = null
      preparation = null
      setPending(null)
    }
  }
  if (retryWithSavedSignIn && current()) return activate(frame, expectedState, hoverOnly, clickEvent, gathered)
}

// Measure newly mounted text together, after placement. Retain those exact
// dimensions when a card leaves the DOM and coalesce corrections into one layout.
const pendingMeasurements = new Set()
let measurementFrame
function measureMountedText() {
  if (measurementFrame) return
  measurementFrame = requestAnimationFrame(() => {
    measurementFrame = null
    if (variantWindow.overview.promoting) return
    let changed = false
    for (const handle of pendingMeasurements) if (handle.measureText()) changed = true
    pendingMeasurements.clear()
    if (changed) layout()
  })
}
function scheduleTextMeasurement(frame) {
  pendingMeasurements.add(frame)
  measureMountedText()
}

function refreshVariants() {
  if (!expanded || data.comparison?.role === 'proposal') return
  const definitions = data.variants ?? []
  if (focusedSection) {
    const section = review.section(focusedSection.key)
    setFocusedSection(section)
  }
  const windowPictures = definitions.length >= overviewMinimum
  const savedSurfaces = background.savedSurfaceKeys()
  let marksSyncQueued = false
  const scheduleCanvasMarksSync = () => {
    if (marksSyncQueued || !canvasMarks) return
    marksSyncQueued = true
    queueMicrotask(() => { marksSyncQueued = false; canvasMarks?.syncFrames(variantFrames) })
  }
  const createFrame = (parent, item) => {
    const focusSection = () => {
      const current = data.variants.find(variant => variant.id === item.id)
      if (current) focusVariantSection(JSON.stringify([item.anchor, variantSectionName(current, framesById.get(item.anchor))]))
    }
    const created = item.sourceFrame
      ? addGatheredFrame(parent, item, { gap: frameGap, open: openGathered, isPhotoOnly: gatheredPhotoOnly, focusSection,
        sourceSize: () => presets.desktop })
      : addVariantFrame(parent, item, frameGap, inspectVariant, layout, focusSection)
    scheduleCanvasMarksSync()
    return created
  }
  const ids = new Set(definitions.map(item => item.id))
  for (const [id, frame] of variantFrames) {
    if (!ids.has(id)) {
      if (liveStep === id) leaveLiveStep()
      if (inspectedVariant === id) sidebar?.leaveVariant()
      if (selectedFrameSurface === frame) markSection(null)
      frame.remove()
      variantFrames.delete(id)
    }
  }
  syncAuditSections(definitions)
  syncExplorationPills(definitions)
  layoutVariantSections = mountVariantSections(map, definitions, framesById, (parent, item) => {
    const existing = variantFrames.get(item.id)
    // Live-only apps and persisted custom geometry retain their DOM surfaces.
    const lazy = windowPictures && item.id && item.snapshot && item.label &&
      (variantPreviewUrl(item.route, item.origin) || item.deferredOrigin && localPreviewUrl(item.route, location.origin)) &&
      !savedSurfaces.has('frame:' + item.id)
    if (existing) {
      existing.updateSnapshot(item)
      existing.placeIn(parent)
      if (existing instanceof WindowedVariant || !lazy || !existing.canRelease) return existing
    }
    const frame = lazy ? new WindowedVariant(parent, item, frameGap, createFrame, variantWindow.mounted, variantWindow.overview, scheduleTextMeasurement)
      : createFrame(parent, item)
    if (frame) {
      // The board may grow past the windowing threshold after its first render.
      if (existing) {
        frame.frame = existing
        variantWindow.mounted.add(frame)
      }
      variantFrames.set(item.id, frame)
      if (!lazy && frame.paintSurface) background.restore(frame.paintSurface)
    }
    return frame
  }, selectSection, layout, focusVariantSection, name => review.store.section(name))
  if (selectedSection && !selectedSection.isConnected) markSection(null)
  if (savedSurfaces.size) {
    for (const section of map.querySelectorAll('.variant-section')) {
      if (savedSurfaces.has(section.dataset.sectionKey)) background.restore(sectionPaint(section))
    }
  }
  outlinesByFlow = null
  layout()
  canvasMarks?.syncFrames(variantFrames)
  sidebar?.refreshOutline()
}

// One pill per official screen with explorations in its lane; audits live at the bottom, not under a screen.
function syncExplorationPills(definitions) {
  const byScreen = new Map()
  for (const item of definitions) {
    const card = typeof item?.id === 'string' && cards.get(item.anchor)
    if (!card || card.recorded) continue
    if (isAuditSection(JSON.stringify([item.anchor, variantSectionName(item, framesById.get(item.anchor))]))) continue
    if (!byScreen.has(item.anchor)) byScreen.set(item.anchor, { label: officialScreens.label(item.anchor), items: [] })
    byScreen.get(item.anchor).items.push({ id: item.id, label: item.label || item.id, created: item.updated ?? item.created })
  }
  for (const entry of byScreen.values()) entry.items.sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
  explorations?.update(byScreen)
}

function focusedFrames() {
  return focusedSection ? [...focusedSection.ids].map(id => variantFrames.get(id)).filter(Boolean) : []
}

function syncCanvasSketches() {
  review.setCanvasSketches(focusedSection ? sketches?.forSection(focusedSection.key) ?? [] : [])
}

function syncFocusedRoots(frames) {
  const roots = new Set()
  for (const frame of frames) {
    let root = frame.section?.closest('#map > .variant-section')
    if (!root) {
      frame.mount?.()
      root = map.querySelector(':scope > [data-variant="' + CSS.escape(frame.variant) + '"]')
    }
    if (root) roots.add(root)
  }
  for (const id of focusedSources) {
    ensureFlowMounted(id)
    const card = cards.get(id)
    if (card) roots.add(card.button)
  }
  for (const root of focusedRoots) if (!roots.has(root)) root.removeAttribute('data-focus-root')
  for (const root of roots) root.setAttribute('data-focus-root', '')
  focusedRoots = roots
}

function sectionSources(section) {
  const ids = new Set()
  for (const item of section?.entries ?? []) {
    for (const id of [item.anchor, item.sourceFrame]) if (typeof id === 'string' && cards.has(id) && !cards.get(id).recorded) ids.add(id)
  }
  return ids
}

// A cross-screen audit section sits in the bottom zone, away from its source screens.
const isAuditSection = key => auditSectionKeys.has('section:' + key)

function setFocusedSection(section, { syncCanvas = true } = {}) {
  focusedSection = section && { key: section.key, name: section.name, ids: new Set(section.entries.map(item => item.id)) }
  focusedSources = sectionSources(focusedSection && section)
  if (liveStep && focusedSection && !focusedSection.ids.has(liveStep)) leaveLiveStep()
  syncFocusLiveSource()
  explorations?.close()
  document.body.toggleAttribute('data-variant-focus', Boolean(focusedSection))
  focusBar.hidden = !focusedSection
  review.lensPill.setVisible(Boolean(focusedSection))
  review.setActiveFilter(section?.key ?? null)
  if (section) focusTitle.textContent = section.name
  sketches?.setFilter(section?.key ?? null)
  syncCanvasSketches()
  if (syncCanvas) review.setCanvasFocus(section ?? null)
}

// The card a cleared filter keeps in place: the selected or live one (a variant, or the official source
// screen), else whichever visible card, explorations and sources alike, sits nearest the middle.
// Returns { frame, read } where `read` gives the card's canvas position, or null.
function filterFocusCard() {
  for (const id of [inspectedVariant, liveStep, selectedFrameSurface?.variant]) {
    const frame = id && variantFrames.get(id)
    if (frame?.bounds && !frame.hidden) return { frame, read: variantAnchor(frame) }
  }
  if (active && selectedOriginal === active && focusedSources.has(active)) return { read: cardAnchor(cards.get(active)) }
  const middleX = (viewport.clientWidth / 2 - camera.x) / camera.scale
  const middleY = (viewport.clientHeight / 2 - camera.y) / camera.scale
  let best = null, bestDistance = Infinity
  const consider = (box, choice) => {
    const distance = Math.hypot(box.x + box.width / 2 - middleX, box.y + box.labelHeight + box.height / 2 - middleY)
    if (distance < bestDistance) { best = choice; bestDistance = distance }
  }
  for (const frame of focusedFrames()) {
    if (frame.bounds && !frame.hidden) consider(frame.bounds, { frame, read: variantAnchor(frame) })
  }
  for (const id of focusedSources) consider(cards.get(id), { read: cardAnchor(cards.get(id)) })
  return best
}

function clearFilter() {
  if (!focusedSection && !review.visible) return
  const onCanvas = expanded && !review.visible
  setReview(false)
  if (focusedSection) {
    // Clearing a filter never hides or moves the card in focus: open its collapsed
    // sections and keep it at the same place on screen.
    const pinned = onCanvas ? filterFocusCard() : null
    holdCamera(pinned?.read, () => {
      setFocusedSection(null)
      layout()
      if (pinned?.frame?.hidden) revealSectionRow(pinned.frame)
    })
    canvasMarks?.syncFrames(variantFrames)
    sidebar?.refreshOutline()
  }
}

function clearFocusedSection() { clearFilter() }

function toggleFilterSection(key) {
  if (resizing) return
  if (focusedSection?.key === key) {
    clearFilter()
    return
  }
  applyFilter(key, review.visible ? 'grid' : 'canvas')
}

// `hold` keeps one card still on screen while the filter applies (filtering in place); without it
// the Canvas lens fits the explorations and, for a lane section, the screen above them.
function applyFilter(key, lens = 'canvas', anchorCard = null, hold = null) {
  if (resizing) return false
  if (!expanded) toggleView()
  const section = review.section(key)
  if (!section || !clearCanvasSelection()) return false
  const frames = section.entries.map(item => variantFrames.get(item.id)).filter(Boolean)
  if (!frames.length) return false
  review.select(key)
  setFocusedSection(section, { syncCanvas: false })
  flowFrameId = frames[0].id
  return setFilterLens(lens, anchorCard, hold)
}

function setFilterLens(lens, anchorCard = null, hold = null) {
  if (!focusedSection) return false
  const section = review.section(focusedSection.key)
  if (!section) return false
  review.lensPill.setLens(lens)
  if (lens === 'grid') {
    leaveLiveStep()
    sketches?.leave()
    setReview(true)
    layout()
    sidebar?.refreshOutline()
    return true
  }
  setReview(false)
  review.setCanvasFocus(section)
  holdCamera(hold, layout)
  canvasMarks?.syncFrames(variantFrames)
  const anchored = anchorCard && variantFrames.get(anchorCard.variantId)
  if (hold) {
    // Filtering in place: the camera already kept the chosen card still.
  } else if (anchored && !anchored.hidden && anchored.bounds.width > 0 && anchorCard.previewRect?.width > 0) {
    const vp = viewport.getBoundingClientRect()
    const b = anchored.bounds
    camera.scale = Math.min(1, Math.max(minZoom, anchorCard.previewRect.width / b.width))
    camera.x = (anchorCard.previewRect.left - vp.left) - b.x * camera.scale
    camera.y = (anchorCard.previewRect.top - vp.top) - (b.y + b.labelHeight) * camera.scale
    position()
  } else {
    const width = viewport.clientWidth - (document.querySelector('#variant-properties')?.offsetWidth || dock.offsetWidth)
    fitCards(filteredFitCards(), width, viewport.clientHeight)
  }
  sidebar?.refreshOutline()
  return true
}

function filteredFitCards() {
  const board = focusedFrames().filter(frame => !frame.hidden).map(frame => frame.bounds)
  // A lane sits right under its screen, so both fit; an audit's sources are spread over many rows.
  if (focusedSection && !isAuditSection(focusedSection.key)) for (const id of focusedSources) board.push(cards.get(id))
  return board
}

// A section's focus icon filters in place when its screen or its first card is already in view.
function focusVariantSection(key) {
  const section = review.section(key)
  if (!expanded || review.visible || !section) { applyFilter(key, 'canvas'); return }
  const visibleCard = [...sectionSources(section)].map(id => cards.get(id)).find(card => isBoxInExposedViewport(card))
  const first = section.entries.map(item => variantFrames.get(item.id)).find(frame => frame?.bounds && !frame.hidden)
  const anyExplorationVisible = section.entries.some(item => {
    const frame = variantFrames.get(item.id)
    return frame?.bounds && !frame.hidden && isBoxInExposedViewport(frame.bounds)
  })
  const hold = anyExplorationVisible
    ? (visibleCard ? cardAnchor(visibleCard) : first && isBoxInExposedViewport(first.bounds) ? variantAnchor(first) : null)
    : null
  applyFilter(key, 'canvas', null, hold)
}

// The exploration pill's sections: lane sections anchored to the screen, in lane order.
function screenSectionKeys(frameId) {
  const keys = []
  for (const item of data.variants ?? []) {
    if (item.anchor !== frameId) continue
    const key = JSON.stringify([item.anchor, variantSectionName(item, framesById.get(item.anchor))])
    if (!isAuditSection(key) && !keys.includes(key)) keys.push(key)
  }
  return keys
}

// The pill and the popover's filter icon: keep the screen still when at least one of its
// explorations is already in view; otherwise fit the screen and its explorations together.
function filterScreenInPlace(frameId) {
  const key = screenSectionKeys(frameId)[0]
  if (!key || resizing) return false
  if (focusedSection?.key === key) return true
  const section = review.section(key)
  const anyExplorationVisible = Boolean(section?.entries.some(item => {
    const frame = variantFrames.get(item.id)
    return frame?.bounds && !frame.hidden && isBoxInExposedViewport(frame.bounds)
  }))
  return applyFilter(key, 'canvas', null, anyExplorationVisible ? cardAnchor(cards.get(frameId)) : null)
}

// A popover row: filter in place to the row's section, then select the exploration,
// panning unless it already fits fully inside the visible canvas. Never opens a live screen.
function openExploration(variantId) {
  const item = data.variants?.find(variant => variant.id === variantId)
  if (!item) return
  const key = JSON.stringify([item.anchor, variantSectionName(item, framesById.get(item.anchor))])
  if (focusedSection?.key !== key && !applyFilter(key, 'canvas', null, cardAnchor(cards.get(item.anchor)))) return
  const frame = variantFrames.get(variantId)
  if (!frame?.bounds || frame.hidden) return
  frame.mount?.()
  if (!isBoxFullyInExposedViewport(frame.bounds)) {
    const b = frame.bounds
    focusSidebarPoint(b.x + b.width / 2, b.y + b.labelHeight + b.height / 2, camera.scale)
  }
  inspectVariant({ variant: variantId }, 'surface')
}

let reviewPinch = 0
let lastReviewPinch = -Infinity
function setReview(open) {
  if (open === review.visible) return
  if (open) {
    explorations?.close()
    reviewPinch = 0
    lastReviewPinch = -Infinity
    clearHover()
    if (inspectedVariant) sidebar?.leaveVariant()
  }
  document.body.toggleAttribute('data-variant-review', open)
  review.show(open)
  if (!open) schedulePreviewUpdate()
}

function toggleView() {
  if (resizing) return
  explorations?.close()
  pendingInspectTarget = null
  expanded = !expanded
  document.body.toggleAttribute('data-expanded', expanded)
  toggle.setAttribute('aria-pressed', String(expanded))
  toggle.setAttribute('aria-label', expanded ? 'Back to localhost' : 'Expand flow')
  map.hidden = zoom.hidden = !expanded
  schedulePreviewUpdate()
  refreshViewControls()
  if (expanded) {
    syncRetryCount = 0
    if (!layoutVariantSections) refreshVariants()
    if (preview.contentDocument) applyFrameTheme(preview.contentDocument, framesById.get(active)?.theme || 'light')
    sizeFrame(preview, viewOf(active))
    syncLiveFrame()
    if (!active && !keepReloadedPosition && !map.style.transform && data.frames[0]) {
      center(data.frames[0].id)
      position()
    }
    setTimeout(() => {
      if (expanded && !gestureIdleTimer) {
        updateSharpPreviews.warmNearby(expanded, displayedCamera,
          pictureViewportWidth || viewport.clientWidth - dock.offsetWidth,
          pictureViewportHeight || viewport.clientHeight, active)
      }
    }, 300)
    if (pendingAuthFrame) {
      const retry = pendingAuthFrame
      pendingAuthFrame = null
      void activate(retry.frame, undefined, false, null, retry.gathered?.wrapper.isConnected ? retry.gathered : null)
    }
  } else {
    viewport.removeAttribute('data-pinching')
    preview.name = ''
    try { if (preview.contentWindow) preview.contentWindow.name = '' } catch { /* Ignore cross-origin window. */ }
    if (preview.contentDocument) applyFrameTheme(preview.contentDocument, null)
    setReview(false)
    clearFocusedSection()
    keepReloadedPosition = false
    dismissInspectorPopover()
    sketches?.leave()
    clearHover()
    cancelCandidate()
    message('')
    applyLiveStep(null)
    preview.removeAttribute('style')
    if (!active && !preview.getAttribute('src') && data.frames[0]?.route) preview.src = data.frames[0].route
    dock.inert = dock.hasAttribute('data-attachment-status')
    dock.removeAttribute('data-canvas-page')
  }
  sidebar?.changed()
  sidebar?.refreshOutline()
}

toggle.addEventListener('click', toggleView)

function zoomCamera(scale, x, y) {
  const next = Math.min(1, Math.max(minZoom, scale))
  camera.x = x - (x - camera.x) * next / camera.scale
  camera.y = y - (y - camera.y) * next / camera.scale
  camera.scale = next
}

// Spread a packet across the shorter of its observed cadence and one 60 Hz frame.
let lastRafTime = 0
function drawWheelFrame(frameTime) {
  wheelFrame = null
  const isRaf = typeof frameTime === 'number'
  if (isRaf && lastRafTime) {
    const rafDelta = frameTime - lastRafTime
    if (rafDelta >= 4 && rafDelta <= 25) displayInterval = .75 * displayInterval + .25 * rafDelta
  }
  if (isRaf) lastRafTime = frameTime
  const now = isRaf ? frameTime : performance.now()
  const elapsed = Math.max(0, now - packetStart)
  const firstStep = Math.min(.5, Math.max(.25, displayInterval / Math.max(packetDuration, displayInterval)))
  const share = isRaf ? Math.min(1, firstStep + (1 - firstStep) * elapsed / packetDuration) : firstStep
  if (share >= 1) {
    drawCamera(camera, true)
    return
  }
  drawCamera({
    x: packetFrom.x + (camera.x - packetFrom.x) * share,
    y: packetFrom.y + (camera.y - packetFrom.y) * share,
    scale: packetFrom.scale + (camera.scale - packetFrom.scale) * share,
  }, true)
  wheelFrame = requestAnimationFrame(drawWheelFrame)
}

// Chromium reports trackpad pinches as Ctrl-wheel without a finger count.
let lastTransitionWheel = -Infinity
function consumePinchTail(event) {
  if (performance.now() - lastTransitionWheel >= 220) return false
  lastTransitionWheel = performance.now()
  event.preventDefault()
  return true
}

function zoomAt(event, x, y, card) {
  event.preventDefault()
  if (consumePinchTail(event)) return
  if (event.metaKey && event.deltaY < 0 && card && !resizing && !pendingCard &&
      (camera.scale * Math.exp(-event.deltaY * pinchSensitivity) >= .55 || fillsCanvas(card))) {
    const id = card.dataset.frame
    if (framesById.has(id) && !cards.get(id).hiddenControl) {
      lastTransitionWheel = performance.now()
      if (id === active) toggleView()
      else void activate(framesById.get(id)).then(opened => {
        if (opened && expanded && active === id) toggleView()
      })
      return
    }
  }
  applyWheelMotion(event, x, y)
}

function applyWheelMotion(event, x, y) {
  const kind = event.ctrlKey ? 'pinch' : 'pan'
  const dx = event.ctrlKey ? 0 : event.deltaX
  const dy = event.deltaY
  if (!dx && !dy) return
  const now = performance.now()
  const sameGesture = gestureIdleTimer && lastWheelKind === kind
  const continuing = sameGesture && lastWheelX * dx + lastWheelY * dy > 0
  const scaleFactor = event.ctrlKey ? Math.exp(-dy * pinchSensitivity) : 1
  const panX = -dx * panSensitivity
  const panY = -dy * panSensitivity
  if (wheelFrame && !continuing) {
    // Keep the full input distance when it already moves the visible camera
    // in the requested direction. Discard pending motion that would oppose it.
    const progress = event.ctrlKey
      ? -dy * (camera.scale * scaleFactor - displayedCamera.scale)
      : panX * (camera.x + panX - displayedCamera.x) + panY * (camera.y + panY - displayedCamera.y)
    if (!sameGesture || progress <= 0) Object.assign(camera, displayedCamera)
  }
  deferGestureWork(event.ctrlKey)
  if (event.ctrlKey) {
    zoomCamera(camera.scale * scaleFactor, x, y)
  } else {
    camera.x += panX
    camera.y += panY
  }
  const interval = now - packetStart
  if (!continuing) packetInterval = null
  else if (interval > 1) packetInterval = packetInterval ? .7 * packetInterval + .3 * interval : interval
  packetStart = now
  // A sparse input stream leaves unused refreshes between packets. Start each
  // step immediately and use those refreshes to finish it. At display cadence,
  // each new wheel sample already supplies the next screen position.
  if (continuing && interval > 1 && packetInterval > displayInterval * 1.4) {
    if (wheelFrame) cancelAnimationFrame(wheelFrame)
    packetFrom = { ...displayedCamera }
    packetDuration = Math.min(16, packetInterval)
    drawWheelFrame()
  } else {
    if (!sameGesture) sampleDisplayRefresh()
    position(true)
  }
  lastWheelKind = kind
  lastWheelX = dx
  lastWheelY = dy
}

function fitCards(board, width, height) {
  if (!board.length) return
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  for (const card of board) {
    left = Math.min(left, card.x)
    top = Math.min(top, card.y - flowHeadingSpace)
    right = Math.max(right, card.x + card.width)
    bottom = Math.max(bottom, card.y + card.height + card.labelHeight)
  }
  camera.scale = Math.min(1, Math.max(minZoom, Math.min((width - 48) / (right - left), (height - 48) / (bottom - top))))
  camera.x = (width - (left + right) * camera.scale) / 2
  camera.y = (height - (top + bottom) * camera.scale) / 2
  position()
}

zoomPreset.addEventListener('change', () => {
  if (document.body.hasAttribute('data-design-system-sheet')) return
  const width = viewport.clientWidth - dock.offsetWidth
  const height = viewport.clientHeight
  if (zoomPreset.value === 'fit') {
    if (focusedSection) {
      fitCards(filteredFitCards(), width, height)
      return
    }
    const board = [...cards.values(), ...(sketches?.bounds() ?? [])]
    if (linkedFrame) board.push(linkedFrame.bounds)
    for (const frame of variantFrames.values()) if (!frame.hidden) board.push(frame.bounds)
    fitCards(board, width, height)
    return
  }
  zoomCamera(Number(zoomPreset.value), width / 2, height / 2)
  position()
})

dock.addEventListener('capture-inspector-edit-state', event => {
  if (event.target !== dock.firstElementChild) return
  const state = verifiedFrameState(preview)
  if (state) event.target.dataset.editFrameState = state
}, true)

let sourceApplyingFrameId = null
let sourceRecapturingFrameId = null
let sourceApplyingToken = 0

function activeSourceApplyingId() {
  return sourceApplyingFrameId ?? sourceRecapturingFrameId
}

function syncSourceApplyingPreview() {
  const applyingId = activeSourceApplyingId()
  preview.toggleAttribute('data-source-applying', Boolean(applyingId && active === applyingId))
}

function setSourceApplyingFrame(id) {
  const previous = activeSourceApplyingId()
  if (previous && previous !== id) cards.get(previous)?.button.removeAttribute('data-source-applying')
  sourceApplyingFrameId = id ?? null
  sourceRecapturingFrameId = null
  if (id) {
    cards.get(id)?.button.setAttribute('data-source-applying', '')
    review.setWorking([{ name: framesById.get(id)?.label || 'Applying change', label: 'Working' }])
  }
  syncSourceApplyingPreview()
}

function clearSourceApplyingFrame(id, token) {
  if (token !== undefined && token !== sourceApplyingToken) return
  const current = id ?? activeSourceApplyingId()
  if (current) cards.get(current)?.button.removeAttribute('data-source-applying')
  if (!id || sourceApplyingFrameId === id) sourceApplyingFrameId = null
  if (!id || sourceRecapturingFrameId === id) sourceRecapturingFrameId = null
  if (!activeSourceApplyingId()) review.setWorking([])
  syncSourceApplyingPreview()
}

dock.addEventListener('inspector-source-applying', event => {
  if (event.detail?.active) {
    const id = event.detail?.frameId || active || currentFrame()?.id
    if (!id || !cards.has(id)) return
    sourceApplyingToken++
    setSourceApplyingFrame(id)
    return
  }
  if (sourceApplyingFrameId) clearSourceApplyingFrame(sourceApplyingFrameId)
})

dock.addEventListener('inspector-source-changed', () => {
  const token = sourceApplyingToken
  const applyingId = sourceApplyingFrameId
  if (applyingId) {
    sourceRecapturingFrameId = applyingId
    sourceApplyingFrameId = null
  }
  const frameId = applyingId ?? active ?? currentFrame()?.id
  const route = frameId && frameId !== active
    ? framesById.get(frameId)?.route
    : (preview ? routeOf(preview) : null) || (frameId ? framesById.get(frameId)?.route : null)
  if (!frameId && !route) {
    if (applyingId) clearSourceApplyingFrame(applyingId, token)
    return
  }
  void fetch('./recapture-frame', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ frameId, route }),
  })
    .then(res => res.ok ? res.json() : null)
    .then(result => {
      const ids = new Set(result?.frameIds ?? [])
      const rev = String(Date.now())
      const bust = '?v=' + rev
      let waitingForApplyingImage = false
      for (const card of cards.values()) {
        if (!ids.has(card.id)) continue
        card.rev = rev
        updateSharpPreviews.invalidate(card)
        const current = card.image.getAttribute('src')
        if (!current) continue
        if (card.id === applyingId && !card.image.hidden) {
          waitingForApplyingImage = true
          let fallbackTimer
          const finish = () => {
            clearTimeout(fallbackTimer)
            card.image.removeEventListener('load', finish)
            card.image.removeEventListener('error', finish)
            clearSourceApplyingFrame(applyingId, token)
            position()
          }
          fallbackTimer = setTimeout(finish, 5000)
          card.image.addEventListener('load', finish, { once: true })
          card.image.addEventListener('error', finish, { once: true })
          card.image.src = current.split('?')[0] + bust
          if (card.image.complete) finish()
        } else {
          card.image.src = current.split('?')[0] + bust
        }
      }
      if (ids.size) position()
      if (applyingId && !waitingForApplyingImage) clearSourceApplyingFrame(applyingId, token)
    })
    .catch(() => {
      if (applyingId) clearSourceApplyingFrame(applyingId, token)
    })
})

dock.addEventListener('open-inspector-edit-route', event => {
  if (event.target !== dock.firstElementChild || typeof event.detail !== 'string') return
  let destinationRequest = { path: event.detail }
  if (event.detail.startsWith('{')) {
    try { destinationRequest = JSON.parse(event.detail) }
    catch { return }
  }
  const { path, frameState, editId } = destinationRequest ?? {}
  if (!expanded && !frameState) return
  if (typeof path !== 'string' || !path.startsWith('/')) return
  const address = new URL(path, location.origin)
  if (address.origin !== location.origin) return
  const destination = flowRoute(address)
  const matchingFrames = data.frames.filter(frame => frame.route === destination)
  const stateMatches = frameState ? matchingFrames.filter(frame => frameStates.get(frame.id) === frameState) : []
  const stateFrame = stateMatches.length === 1 ? stateMatches[0] : null
  const alreadyOnPage = routeOf(preview) === destination
  if (frameState && (!stateFrame || (alreadyOnPage && verifiedFrameState(preview) === frameState))) return
  if (!frameState && active && alreadyOnPage) {
    event.preventDefault()
    clearHover()
    if (candidate) cancelCandidate()
    focusEditFrame()
    return
  }
  const frame = stateFrame ?? matchingFrames.find(frame => !frame.steps.length) ??
    (matchingFrames.length === 1 ? matchingFrames[0] : null)
  if (!frame) {
    toggle.click()
    return
  }
  event.preventDefault()
  const notifyUnavailable = reason => {
    if (editId && event.target === dock.firstElementChild) {
      event.target.dispatchEvent(new CustomEvent('inspector-edit-route-unavailable', { detail: { id: editId, reason } }))
    }
  }
  const variants = previewIndex?.[frame.id]
  if (expanded && variants?.[device]?.unavailable === 'hidden-control' && variants.desktop?.fixed) {
    notifyUnavailable('hidden-control')
    return
  }
  void activate(frame, frameState).then(opened => {
    if (!opened) notifyUnavailable('unavailable')
    if (opened && active === frame.id && expanded) focusEditFrame()
  })
}, true)

createCanvasFind({
  getItems: () => [
    ...canvasData.frames.map(frame => ({ ...frame, kind: 'flow' })),
    ...(data.variants ?? []).map(item => ({ ...item, text: [item.reviewNote, ...(item.sectionPath ?? [])].filter(Boolean).join(' ') })),
  ],
  isEditorFocused() {
    let target = document.activeElement
    while (target?.shadowRoot?.activeElement) target = target.shadowRoot.activeElement
    return !expanded || target?.isContentEditable || target?.matches('input, textarea, select, iframe, [role="textbox"]')
  },
  focusItem(item) {
    const previous = selectedFrameSurface
    if (focusedSection && (item.kind === 'flow' ? !focusedSources.has(item.id) : !focusedSection.ids.has(item.id))) clearFilter()
    else if (review.visible && focusedSection) setFilterLens('canvas', null, item.kind === 'flow' ? cardAnchor(cards.get(item.id)) : null)
    else setReview(false)
    if (item.kind === 'flow') {
      if (selectFrameSurface(item.id)) focusSidebarFrame(cards.get(item.id), camera.scale)
    } else {
      const frame = variantFrames.get(item.id)
      if (!frame) return
      revealSectionRow(frame)
      if (inspectVariant(frame, 'surface')) focusSidebarFrame(frame.bounds, camera.scale)
    }
    if (previous && previous !== selectedFrameSurface && variantWindow.overview.region) {
      previous.release?.()
      variantWindow.overview.invalidate()
      schedulePreviewUpdate()
    }
  },
})

// Keep preview decoding, hit testing and speculative frame loads off the
// gesture path. Apply the camera transform immediately, then refine at rest.
let cachedViewportRect
let sharpCommitTimer
function deferGestureWork(isPinch = false) {
  if (!gestureIdleTimer) {
    map.toggleAttribute('data-gesturing', true)
    lastRafTime = 0
    clearHoverTimers()
    inspectHover = null
  }
  if (isPinch && expanded && active && !viewport.hasAttribute('data-pinching')) {
    viewport.toggleAttribute('data-pinching', true)
  }
  clearTimeout(sharpCommitTimer)
  if (isPinch) {
    sharpCommitTimer = setTimeout(() => {
      sharpCommitTimer = null
      if (expanded && pictureViewportWidth) {
        updateSharpPreviews(expanded, displayedCamera, pictureViewportWidth, pictureViewportHeight, 0, 0, false, active, true)
      }
    }, 50)
  }
  clearTimeout(gestureIdleTimer)
  deferredHover = null
  gestureIdleTimer = setTimeout(() => {
    gestureIdleTimer = null
    cachedViewportRect = null
    lastRafTime = 0
    map.removeAttribute('data-gesturing')
    viewport.removeAttribute('data-pinching')
    updateMapLayer(displayedCamera.scale)
    projectCamera(displayedCamera, true)
    syncZoomPreset(displayedCamera.scale)
    schedulePreviewUpdate()
    if (expanded && pictureViewportWidth) {
      updateSharpPreviews.warmNearby(expanded, displayedCamera, pictureViewportWidth, pictureViewportHeight, active)
    }
    if (expanded && deferredHover && viewport.matches(':hover')) {
      warmAt(deferredHover.x, deferredHover.y, deferredHover.inspect)
    }
    deferredHover = null
  }, 140)
}

function panByWheel(event) {
  event.preventDefault()
  if (!gestureIdleTimer) clearHover()
  applyWheelMotion(event)
}

viewport.addEventListener('wheel', event => {
  if (review.visible) {
    if (!event.ctrlKey || !review.element.contains(event.target) || event.composedPath().some(node => node.matches?.('[role="menu"]'))) return
    event.preventDefault()
    const now = performance.now()
    if (now - lastReviewPinch > 160 || event.deltaY <= 0) reviewPinch = 0
    lastReviewPinch = now
    reviewPinch += Math.max(0, event.deltaY) * (event.deltaMode === 1 ? 16 : 1)
    if (reviewPinch >= 8) {
      const anchorCard = review.cardAt(event.clientX, event.clientY)
      if (setFilterLens('canvas', anchorCard)) {
        const rect = viewport.getBoundingClientRect()
        zoomAt(event, event.clientX - rect.x, event.clientY - rect.y, null)
      }
    }
    return
  }
  if (sketches?.dragging) { event.preventDefault(); return }
  if (!expanded || event.target.closest('#workspace-toolbar, #sketch-toolbar, #localhost-inspector-dock, #sketch-save, .sketch-text textarea')) return
  if (event.ctrlKey) {
    if (!gestureIdleTimer || !cachedViewportRect) cachedViewportRect = viewport.getBoundingClientRect()
    zoomAt(event, event.clientX - cachedViewportRect.x, event.clientY - cachedViewportRect.y, event.target.closest('.flow-frame'))
  } else {
    panByWheel(event)
  }
  if (!(event.ctrlKey && event.deltaY > 0)) warmAt(event.clientX, event.clientY, event.metaKey)
}, { passive: false })

// Prevent horizontal two-finger trackpad pans over sidebars, toolbars, or docks
// from triggering Chrome's Back/Forward history swipe while the canvas is open.
window.addEventListener('wheel', event => {
  if (!expanded || event.defaultPrevented || event.ctrlKey || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return
  let node = event.target instanceof Element ? event.target : null
  while (node && node !== document.documentElement) {
    if (node.scrollWidth > node.clientWidth + 1 && /(auto|scroll)/.test(getComputedStyle(node).overflowX)) return
    node = node.parentElement
  }
  event.preventDefault()
}, { passive: false })

function fillsCanvas(card) {
  const bounds = card.getBoundingClientRect()
  const board = viewport.getBoundingClientRect()
  const right = board.right - dock.offsetWidth
  const width = Math.max(0, Math.min(bounds.right, right) - Math.max(bounds.left, board.left))
  const height = Math.max(0, Math.min(bounds.bottom, board.bottom) - Math.max(bounds.top, board.top))
  return width * height >= .75 * (right - board.left) * board.height
}

function hoverTargetKey(node) {
  if (node === preview) return liveKey()
  const flow = node?.closest('[data-outline-flow]')
  if (flow) return flow.dataset.outlineFlow
  const frame = node?.closest('.flow-frame, .linked-frame, .variant-section-surface')
  if (!frame) return null
  if (frame.dataset.frame) return 'frame:' + frame.dataset.frame
  if (frame.dataset.variant) return 'variant:' + frame.dataset.variant
  if (frame.classList.contains('linked-frame')) return linkedFrame ? 'comparison:' + linkedFrame.id : null
  return frame.parentElement.dataset.sectionKey
}

function setHoverKey(key) {
  if (hoverKey === key) return
  hoverKey = key
  sidebar?.setOutlineHover()
}

function warmAt(x, y, inspect = false) {
  if (gestureIdleTimer) {
    deferredHover = { x, y, inspect }
    return
  }
  const target = document.elementFromPoint(x, y)
  setHoverKey(expanded && inspect ? hoverTargetKey(target) : null)
  const card = target?.closest('.flow-frame')
  if (pendingCard || resizing) return
  // A single original document owns the user's live element selection.
  // Keep that document mounted while merely pointing at a different frame,
  // and never let hover pull the live app off a gathered card.
  if (liveStep || inspectedVariant || selectedFlow || selectedSection || selectedFrameSurface || selectedComparison ||
      preview.contentDocument?.querySelector('#localhost-inspector-outlines #outline:not([hidden])')) {
    clearHover()
    return
  }
  if (!expanded || !card || !framesById.has(card.dataset.frame) || cards.get(card.dataset.frame)?.hiddenControl ||
      (!inspect && camera.scale < .5) || card.dataset.frame === active) {
    clearHover()
    return
  }
  if (hoverCard !== card) {
    clearHover()
    hoverCard = card
  }
  const frame = framesById.get(card.dataset.frame)
  if (inspect) {
    inspectAfterHover(card, frame)
    return
  }
  if (inspectHover) clearHoverTimers()
  inspectHover = null
  const stillOver = () => expanded && hoverCard === card && !pendingCard && !resizing &&
    document.elementFromPoint(x, y)?.closest('.flow-frame') === card
  if (!warmTimer && preparation?.frame !== frame) {
    warmTimer = setTimeout(() => {
      warmTimer = null
      if (!expanded || hoverCard !== card || pendingCard || resizing || isScreenshotOnly(frame) || canFastSpaHover(frame)) return
      prepare(frame)
    }, 150)
  }
  clearTimeout(activateTimer)
  if (fillsCanvas(card) && !isScreenshotOnly(frame) && hoverMayReplay(frame)) {
    activateTimer = setTimeout(() => {
      if (stillOver() && fillsCanvas(card)) void activate(frame, undefined, true)
    }, 250)
  }
}

function inspectAfterHover(card, frame) {
  if (inspectHover === card || isScreenshotOnly(frame) || isRecipeFrame(frame)) return
  clearHoverTimers()
  inspectHover = card
  warmTimer = setTimeout(async () => {
    warmTimer = null
    if (inspectHover !== card || !card.matches(':hover') || pendingCard || resizing) return
    if (canFastSpaHover(frame)) {
      // Avoid flooding the dev server and main thread with a cold iframe while hovering
      // an SPA frame. Only step-free frames auto-activate on hover; scenario frames wait for click.
      if (hoverMayReplay(frame)) void activate(frame, undefined, true)
      return
    }
    // A scenario frame only stages its route; awaiting `ready` would run its steps.
    if (!hoverMayReplay(frame)) { prepare(frame); return }
    const warm = prepare(frame)
    try {
      await warm.ready
      if (inspectHover === card && card.matches(':hover') && warm.current() && !pendingCard) void activate(frame, undefined, true)
    } catch {
      if (preparation === warm && !pendingCard) cancelCandidate()
    }
  }, 60)
}

function updateInspectModifier(event) {
  if (!event.isTrusted || event.key !== 'Meta') return
  viewport.toggleAttribute('data-inspect-command', event.metaKey)
  if (!event.metaKey) {
    setHoverKey(null)
    if (inspectHover) clearHover()
  } else if (pointer === preview) {
    // The live document reports the exact hovered element. Its key listener
    // can run before this one, so avoid replacing it with its enclosing frame.
    hoverKey = expanded ? liveKey() : null
  } else if (pointer) {
    warmAt(pointer.x, pointer.y, true)
  }
}

// Promote only the pointed tiny picture before normal input handling. A click
// without a preceding move (touch or a stationary mouse after zoom) works too.
function overviewFrameAt(event) {
  const overview = variantWindow.overview
  if (!overview.region || event.target.closest('.linked-frame, .flow-frame, #sketch-toolbar, button, iframe')) return
  const rect = viewport.getBoundingClientRect()
  const view = displayedCamera
  const x = (event.clientX - rect.left - view.x) / view.scale
  const y = (event.clientY - rect.top - view.y) / view.scale
  for (const frame of variantWindow.intersect(x, y, x, y)) {
    if (!overview.drawn.has(frame)) continue
    const b = frame.bounds
    if (y < b.y + b.labelHeight || y > b.y + b.labelHeight + b.height) continue
    return frame
  }
}
viewport.addEventListener('click', event => {
  if (review.visible) return
  const frame = overviewFrameAt(event)
  if (!frame || viewport.hasAttribute('data-sketch-tool') || event.target.closest('#canvas-sketch')) return
  frame.mount()
  const target = document.elementFromPoint(event.clientX, event.clientY)?.closest('.linked-frame button')
  if (target) {
    event.stopImmediatePropagation()
    target.dispatchEvent(new MouseEvent('click', event))
  }
}, true)

viewport.addEventListener('click', event => {
  // A Comment click places a draft; it must not close the Feedback panel it opens.
  if (viewport.dataset.sketchTool === 'comment') return
  if (event.isTrusted && !event.composedPath().some(node => node.matches?.('.flow-frame, .linked-frame, .variant-section-surface, .screen-mark-anchor, #live-step-marks, #workspace-toolbar, #sketch-toolbar, #localhost-inspector-dock, #variant-properties, #canvas-sketch, #sketch-save, #variant-review, .variant-focus-bar'))) {
    clearCanvasInspection()
  }
})
window.addEventListener('keydown', event => {
  if (review.visible) {
    if (event.isTrusted && !event.defaultPrevented && event.key === 'Escape') {
      event.preventDefault()
      clearFilter()
      review.focusSection()
    }
    return
  }
  if (focusedSection && event.isTrusted && !event.defaultPrevented && event.key === 'Escape') {
    event.preventDefault()
    if (canvasMarks?.hasDraft()) { canvasMarks.clearDrafts(); return }
    if (review.activeMarkId) { review.setActiveMark(null); return }
    if (sketches?.hasSelection) { sketches.clearSelection(); return }
    clearFilter()
    return
  }
  if (event.isTrusted && !event.defaultPrevented && event.key === 'Escape' && canvasMarks?.hasDraft()) {
    event.preventDefault()
    canvasMarks.clearDrafts()
    return
  }
  updateInspectModifier(event)
  if (event.isTrusted && !event.defaultPrevented && event.key === 'Escape') clearCanvasInspection()
})
window.addEventListener('keyup', updateInspectModifier)
window.addEventListener('blur', () => {
  viewport.removeAttribute('data-inspect-command')
  setHoverKey(null)
  if (inspectHover) clearHover()
})

viewport.addEventListener('pointermove', event => {
  if (review.visible || event.pointerType !== 'mouse') return
  const card = event.target.closest('.flow-frame')
  pointer = { x: event.clientX, y: event.clientY }
  const tiny = expanded && event.metaKey && !gestureIdleTimer && overviewFrameAt(event)
  setHoverKey(tiny ? 'variant:' + tiny.variant : expanded && event.metaKey ? hoverTargetKey(event.target) : null)
  if (gestureIdleTimer || (event.metaKey && card && card !== inspectHover && card.dataset.frame !== active)) {
    warmAt(event.clientX, event.clientY, event.metaKey)
  }
})
viewport.addEventListener('pointerleave', () => {
  pointer = null
  setHoverKey(null)
})
viewport.addEventListener('pointerdown', event => {
  if (event.isTrusted && hoverTargetKey(event.target)) disclosureRequest = undefined
  if (expanded && event.isTrusted && event.button === 0 && !resizing && !pendingCard && !sketches?.dragging) {
    const card = event.target instanceof Element ? event.target.closest('.flow-frame') : null
    const frame = card && framesById.get(card.dataset.frame)
    if (frame && frame.id !== active && !cards.get(frame.id)?.hiddenControl && !isScreenshotOnly(frame) && !canFastSpaHover(frame)) {
      prepare(frame)
    }
  }
  if (!review.visible && review.activeMarkId && !event.target.closest('.vr-reaction-strip, .vr-comment-box, .vr-pin-mark, .variant-review-box, .vr-vector-mark, .vr-vector-tag, .vr-text-mark, .vr-text-input, .vr-feedback-rail')) {
    review.setActiveMark(null)
  }
}, true)
map.addEventListener('pointerover', event => {
  const card = event.target.closest('.flow-frame')
  if (card && !card.contains(event.relatedTarget) && event.pointerType === 'mouse') {
    warmAt(event.clientX, event.clientY, event.metaKey)
  }
})

map.addEventListener('pointerout', event => {
  const card = event.target.closest('.flow-frame')
  if (card && !card.contains(event.relatedTarget)) {
    pointer = null
    clearHover()
  }
})

let contextTransitions = 0
function comparisonContext() {
  if (contextTransitions > 0) return { pending: true }
  const frame = currentFrame()
  return { frame, route: routeOf(preview), expanded, variant: focusedVariant?.id === frame?.id ? focusedVariant?.variant : undefined }
}

let stopContextTracking
function watchLiveFrame(frame) {
  let connected
  function deliverPendingPick() {
    let target = pendingInspectTarget
    if (!target && pendingInspectPoint && frame === preview && expanded && frame.contentDocument?.defaultView) {
      const pt = pendingInspectPoint
      pendingInspectPoint = null
      const doc = frame.contentDocument
      const pointed = doc.defaultView?.LocalhostInspector?.pointedElement ?? window.LocalhostInspector?.pointedElement
      target = pointed?.(doc, {
        x: pt.rx * doc.defaultView.innerWidth,
        y: pt.ry * doc.defaultView.innerHeight,
      })
    }
    if (frame !== preview || !expanded || !target?.isConnected || target.ownerDocument !== frame.contentDocument) return
    pendingInspectTarget = null
    target.dispatchEvent(new CustomEvent('select-inspector-variable-use', {
      bubbles: true, composed: true, cancelable: true, detail: { floating: true },
    }))
  }
  function connect() {
    const doc = frame.contentDocument
    if (frame !== preview || !doc || doc === connected) return
    connected = doc
    dock.removeAttribute('data-connecting-selection')
    doc.addEventListener('workspace-inspector-selection', event => {
      if (frame === preview && dock.hasAttribute('data-attachment-status')) {
        dock.toggleAttribute('data-connecting-selection', event.composedPath()[0] !== doc)
      }
      // Voice feedback and the review trail name the gathered step whose live
      // screen the element was picked on.
      const node = event.composedPath()[0]
      if (frame === preview && liveStep && node !== doc && node instanceof doc.defaultView.Element) {
        review.selectCanvasElement(liveStep, describeElement(node, node.getBoundingClientRect(), doc.defaultView))
      }
    })
    pendingInspectTarget = null
    doc.addEventListener('workspace-inspector-listening', deliverPendingPick, { once: true })
    if (document.body.hasAttribute('data-canvas-editor') && doc.URL !== 'about:blank') {
      delete frame.dataset.inspectorDocument
      const startup = frame.inspectorStartup ?? prepareWorkspaceInspector()
      delete frame.inspectorStartup
      startup.loadRoute(doc.location)
      doc.defaultView.localhostInspectorStartup = startup
      const bootstrap = doc.createElement('script')
      bootstrap.type = 'module'
      bootstrap.src = '/__inspector-flow/workspace-editor.mjs'
      bootstrap.onerror = () => { if (frame === preview && doc === frame.contentDocument) message('Could not load Inspector. Reload this canvas to try again.') }
      doc.head.append(bootstrap)
    }
    stopContextTracking?.()
    stopContextTracking = trackContext(frame, comparisonContext)
    sidebar?.changed()
    frame.contentWindow.navigation?.addEventListener('currententrychange', () => {
      if (preview === frame) {
        pendingInspectTarget = null
        if (expanded && active && !contextTransitions && !pendingCard) {
          const activeFrame = framesById.get(active)
          const liveRoute = routeOf(frame)
          if (activeFrame && liveRoute && !routesEquivalent(liveRoute, activeFrame.route)) {
            const wasActive = active
            const prevActive = cards.get(active)
            prevActive?.button.classList.remove('active')
            if (selectedOriginal === wasActive) prevActive?.button.setAttribute('aria-pressed', 'false')
            active = null
            applyLiveStep(null)
            if (selectedOriginal === wasActive) setFrameSelected(false)
            else syncFrameSelected()
            preview.style.visibility = 'hidden'
          }
        }
        sidebar?.changed()
      }
    })
    const appWindow = frame.contentWindow
    appWindow.addEventListener('pointermove', event => {
      if (frame !== preview || !expanded || event.pointerType === 'touch') return
      pointer = frame
      hoverKey = event.metaKey ? liveKey() : null
      const rect = frame.getBoundingClientRect()
      sketches?.setPointer?.(rect.left + event.clientX * displayedCamera.scale, rect.top + event.clientY * displayedCamera.scale)
    }, true)
    appWindow.addEventListener('paste', event => {
      if (frame === preview && expanded) sketches?.pasteImage?.(event)
    }, true)
    appWindow.addEventListener('keydown', event => {
      if (frame === preview && expanded) sketches?.armPaste?.(event)
    }, true)
    appWindow.addEventListener('pointerout', event => {
      if (frame === preview && !event.relatedTarget) { pointer = null; setHoverKey(null) }
    }, true)
    function lockAppClick(event) {
      if (!event.isTrusted || frame !== preview) return
      if (event.target?.id === 'localhost-inspector-text-editor' || event.type === 'dblclick' && frame.dataset.inspectorDocument) return
      if (event.type === 'pointerdown') {
        pendingInspectTarget = null
        if (!event.metaKey) dismissInspectorPopover()
        disclosureRequest = undefined
        sidebar?.leaveVariant()
        if (candidate) cancelCandidate()
      }
      if (expanded && event.type === 'click' && event.button === 0) setFrameSelected(true)
      if (!expanded) return
      // Reserve Command-click even before the extension attaches to a new frame.
      // Only the mounted Inspector should receive the trusted selection gesture.
      if (event.metaKey && event.button === 0 && doc.getElementById('localhost-inspector-outlines')) {
        event.preventDefault()
        return
      }
      if (event.metaKey && event.button === 0 && event.type === 'click' &&
          (document.body.hasAttribute('data-canvas-editor') || document.body.hasAttribute('data-inspector-watching'))) {
        // Keep the exact node. A re-render or navigation must never redirect a pick.
        pendingInspectTarget = window.LocalhostInspector.pointedElement(doc, { x: event.clientX, y: event.clientY })
      }
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu']) {
      appWindow.addEventListener(type, lockAppClick, true)
    }
    function lockAppKey(event) {
      if (!event.isTrusted || frame !== preview) return
      if (event.target?.id === 'localhost-inspector-text-editor') return
      if (event.type === 'keydown' && candidate && event.key !== 'Meta') cancelCandidate()
      updateInspectModifier(event)
      if (event.type === 'keydown' && event.key === 'Escape' && !expanded && dock.hasAttribute('data-inspector-floating')) {
        dismissInspectorPopover()
        return
      }
      if (!expanded || event.key === 'Tab' || event.key === 'Meta') return
      if (event.type === 'keydown' && event.key === 'Escape') clearCanvasInspection()
      event.preventDefault()
      event.stopImmediatePropagation()
    }
    appWindow.addEventListener('keydown', lockAppKey, true)
    appWindow.addEventListener('keyup', lockAppKey, true)
    appWindow.addEventListener('beforeinput', lockAppKey, true)
    const onAppWheel = (event, nestedFrame = null) => {
      if (frame !== preview) return
      // If this workspace is itself inside an expanded outer Lathe, let Outer handle the canvas gesture.
      if (window.frameElement?.ownerDocument.body?.hasAttribute('data-expanded')) return
      if (!expanded) {
        if (!event.ctrlKey || event.target.closest?.('#localhost-inspector') || consumePinchTail(event)) return
        if (!event.metaKey || event.deltaY <= 0 || resizing || !currentFrame()) return
        event.preventDefault()
        event.stopImmediatePropagation()
        lastTransitionWheel = performance.now()
        camera.scale = .5
        toggleView()
        if (active) {
          center(active, viewport.clientWidth - dock.offsetWidth)
          position()
        }
        return
      }
      if (event.metaKey && !event.ctrlKey) {
        clearHover()
        return
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      if (!event.ctrlKey) {
        clearHover()
        panByWheel(event)
        return
      }
      clearHover()
      let localX = event.clientX
      let localY = event.clientY
      if (nestedFrame) {
        const rect = nestedFrame.getBoundingClientRect()
        const scaleX = nestedFrame.clientWidth ? rect.width / nestedFrame.clientWidth : 1
        const scaleY = nestedFrame.clientHeight ? rect.height / nestedFrame.clientHeight : 1
        localX = rect.left + event.clientX * scaleX
        localY = rect.top + event.clientY * scaleY
      }
      const card = liveCard()
      if (card) {
        // The wheel point is already local to the scaled app. Use the same
        // card origin as drawCamera(), including any movement still pending.
        zoomAt(event, displayedCamera.x + (card.x + localX) * displayedCamera.scale,
          displayedCamera.y + (card.y + card.labelHeight + localY) * displayedCamera.scale, liveStep ? null : card.button)
      } else {
        const view = viewport.getBoundingClientRect()
        const app = preview.getBoundingClientRect()
        zoomAt(event, app.x - view.x + localX * displayedCamera.scale,
          app.y - view.y + localY * displayedCamera.scale)
      }
    }
    appWindow.addEventListener('wheel', event => onAppWheel(event), { capture: true, passive: false })
    // When the embedded page is itself a same-origin workspace (Real Lathe-in-Lathe),
    // intercept wheel gestures on its inner #app-preview too so Outer's Canvas pans instead of Inner's.
    const nestedDocs = new WeakSet()
    const bindNestedPreview = nested => {
      if (!nested || nested.tagName !== 'IFRAME') return
      const attach = () => {
        try {
          const childWin = nested.contentWindow
          const childDoc = nested.contentDocument
          if (!childWin || !childDoc || childDoc.URL === 'about:blank' || nestedDocs.has(childDoc)) return
          nestedDocs.add(childDoc)
          childWin.addEventListener('wheel', event => onAppWheel(event, nested), { capture: true, passive: false })
        } catch { /* Cross-origin nested iframe. */ }
      }
      nested.addEventListener('load', attach)
      attach()
    }
    const existingNested = doc.querySelector('#app-preview')
    if (existingNested) {
      bindNestedPreview(existingNested)
      new MutationObserver(() => bindNestedPreview(doc.querySelector('#app-preview')))
        .observe(doc.querySelector('#viewport') ?? doc.body ?? doc.documentElement, { childList: true })
    }
    if (expanded && !active) syncLiveFrame()
  }
  new MutationObserver(() => {
    if (frame !== preview || !frame.dataset.inspectorDocument) return
    dock.removeAttribute('data-connecting-selection')
    if (!candidate) delete dock.dataset.openingFrame
    if (dock.hasAttribute('data-attachment-status')) {
      delete dock.dataset.attachmentStatus
      dock.inert = false
      message('')
    }
    deliverPendingPick()
  }).observe(frame, { attributes: true, attributeFilter: ['data-inspector-document'] })
  frame.addEventListener('load', connect)
  if (frame.contentDocument && frame.contentDocument.readyState !== 'loading') connect()
}

function auditPage() {
  const route = routeOf(preview)
  if (!route) return null
  const base = data.frames.find(item => item.route === route && !item.steps.length)
  const current = currentFrame()
  return { id: route, label: base?.label || preview.contentDocument.title || route, frameId: current?.id }
}

const inspectorHelp = 'Open this workspace in Chrome and click the Localhost Inspector extension to connect both panels.'
sidebar = connectSidebar({
  showConnectionHelp(show) {
    if (show && !document.body.hasAttribute('data-canvas-editor')) message(inspectorHelp)
    else if (notice.value === inspectorHelp) message('')
  },
  data, dock, getOutline, onOpenOutline, warmNavigation,
  onHoverSketch: id => sketches?.hoverOutline(id),
  reviewNavigation: review.navigation,
  isReviewOpen: () => review.visible, onCloseReview: () => { if (focusedSection) setFilterLens('canvas'); else setReview(false) },
  onCloseDesignSystem: () => {
    syncZoomPreset(displayedCamera.scale)
    // A live Design System card saves through the same journal; File view reloads it before the next edit.
    if (preview.isConnected) preview.contentDocument?.dispatchEvent(new Event('refresh-inspector-journal'))
  },
  onOpenFeedback: () => {
    const wasFloating = dock.hasAttribute('data-inspector-floating')
    sidebar?.leaveVariant()
    if (wasFloating) review.openFloatingFeedback()
    else review.showFeedbackTab()
  },
  getFrame: () => preview, livePage: auditPage,
  selectedRoute: () => expanded && !preview.hasAttribute('data-frame-selected') ? null : routeOf(preview),
  navigate: navigateToFrame,
  focusResult: node => {
    pendingInspectTarget = null
    node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    if (expanded && active) {
      setFrameSelected(true)
      const card = liveCard()
      if (!isBoxInExposedViewport(card)) {
        const box = node.getBoundingClientRect()
        focusSidebarPoint(card.x + box.left + box.width / 2, card.y + card.labelHeight + box.top + box.height / 2)
      }
    }
    return !node.dispatchEvent(new Event('select-inspector-variable-use', { bubbles: true, composed: true, cancelable: true }))
  },
})
if (document.body.hasAttribute('data-canvas-editor')) {
  // Compute pre-split legacy card positions before sketches load so legacy sketches anchor to the right screen.
  if (data.variants?.length) layout()
  sketches = connectSketch({ viewport, dock, background, getCamera: () => displayedCamera, onOutline: () => sidebar?.refreshOutline(),
    onHover: key => sidebar?.hoverSketch(key), sketchesPromise, screens: () => cards,
    onToggleAnnotations: () => review.toggleAnnotations(),
    onScreenToolPointerDown: (tool, event) => canvasMarks?.handleToolPointerDown(tool, event) ?? false,
    onToolChange: tool => {
      if (!tool) return
      review.setActiveMark(null)
      leaveLiveStep()
    },
    getActiveFilter: () => focusedSection?.key ?? null,
    getNextCallsign: () => review.store.nextCallsign(),
    onSelectionChange: has => {
      document.body.toggleAttribute('data-sketch-selected', has)
      if (has) dock.firstElementChild?.dispatchEvent(new CustomEvent('select-workspace-tab', { detail: { tab: 'design' } }))
      else if (focusedSection && !inspectedVariant) review.showFeedbackTab()
    },
    onChange: syncCanvasSketches,
    selectCanvas: () => {
      if (!clearCanvasSelection()) return false
      Object.assign(camera, displayedCamera)
      position()
      return true
    },
  })
}
watchLiveFrame(preview)
const previewBounds = new ResizeObserver(schedulePreviewUpdate)
previewBounds.observe(viewport)
previewBounds.observe(dock)

let comparison = data.comparison
function centerLinkedPair(id) {
  const card = cards.get(id)
  const width = viewport.clientWidth - dock.offsetWidth
  const pairWidth = card.width * 2 + frameGap
  camera.scale = Math.max(minZoom, Math.min(camera.scale, (width - 48) / pairWidth))
  center(id, width)
  camera.x -= (card.width + frameGap) * camera.scale / 2
}
function showLinkedFrame() {
  if (!expanded || !comparison || linkedFrame) return
  const saved = comparison.context
  const frame = saved?.frame ? resolveProposalFrame(data.frames, saved.frame, saved.page, location.origin) : currentFrame()
  if (!frame) return
  linkedFrame = addLinkedFrame(map, comparison, frame, saved?.page || routeOf(preview) || frame.route, frameGap, selected => {
    if (selected) {
      clearCanvasSelection()
      flowFrameId = frame.id
    }
    selectedComparison = selected
    sidebar?.changed()
    sidebar?.refreshOutline()
  })
  outlinesByFlow = null
  sidebar?.refreshOutline()
  layout()
}
function updateComparison(next) {
  if (comparison?.otherOrigin === next?.otherOrigin && comparison?.role === next?.role &&
      comparison?.context?.frame === next?.context?.frame && comparison?.context?.page === next?.context?.page) return
  linkedFrame?.remove()
  linkedFrame = null
  outlinesByFlow = null
  selectedComparison = false
  sidebar?.refreshOutline()
  comparison = next
  layout()
  showLinkedFrame()
  if (linkedFrame && linkedFrame.id === active) {
    centerLinkedPair(active)
    position()
  }
}
if (data.proposalEvents && comparison?.role !== 'proposal') {
  const { watchProposalLink } = await import('./proposal-link.mjs')
  watchProposalLink(updateComparison, event => {
    const origins = Array.isArray(event) ? event : event.variants
    const restarted = event.session && event.session !== data.previewOriginSession
    if (event.session) data.previewOriginSession = event.session
    const current = new Map(origins.map(frame => [frame.id, frame]))
    for (const item of data.variants ?? []) {
      const saved = current.get(item.id)
      if (!saved) continue
      item.hasEdits = saved.hasEdits === true
      if ((saved.origin && saved.origin !== item.origin) || (restarted && saved.deferredOrigin)) {
        if (saved.origin && !variantPreviewUrl(item.route, saved.origin)) continue
        item.deferredOrigin = saved.deferredOrigin
        item.origin = saved.origin
        variantFrames.get(item.id)?.setPreviewOrigin(saved.origin)
      }
    }
  }, ({ activity, variants }) => {
    data.activity = activity
    review.update(variants, activity)
    const changed = JSON.stringify(data.variants ?? []) !== JSON.stringify(variants)
    if (!changed) return
    data.variants = variants
    layoutVariantSections = undefined
    refreshVariants()
  }, data.previewOrigins === 'on-demand', data.activityVersion, refreshReviewWhenIdle)
}
// Voice notes arrive in the background; wait out an in-progress drag or text
// draft so a refresh never tears it down.
let reviewRefreshTimer
function refreshReviewWhenIdle() {
  clearTimeout(reviewRefreshTimer)
  if (canvasMarks?.hasDraft() || review.hasDraft()) reviewRefreshTimer = setTimeout(refreshReviewWhenIdle, 1000)
  else void review.refreshContext()
}
if (data.capturing) {
  // Streamed capture: flip "Capturing…" cards to pictures in place, no reload or board rebuild.
  const { watchFrameStream } = await import('./frame-stream.mjs')
  const unknown = new Set()
  watchFrameStream(update => {
    const result = updateFrames(update)
    if (update.capturing === false && data.capturing) {
      // Capture settled: split long rows now, once, and never while pictures still arrive.
      data.capturing = false
      const captured = data.frames.filter(frame => cards.has(frame.id))
      regroup([...groupFlowFrames(captured, data.connections), ...recordedFlows])
      groupByFrame.clear()
      for (const group of groups) for (const frame of group.frames) groupByFrame.set(frame.id, group)
      if (selectedFlow && !groups.includes(selectedFlow)) markFlow(null)
      outlinesByFlow = null
      layout()
      sidebar?.refreshOutline()
    } else if (result.needsLayout) layout()
    if (result.updated) schedulePreviewUpdate()
    const before = unknown.size
    for (const id of result.unknown) unknown.add(id)
    if (unknown.size > before) {
      message(unknown.size + (unknown.size === 1 ? ' new screen was' : ' new screens were') + ' captured.',
        { label: 'Reload to show', onClick: () => location.reload() })
    }
  })
}
const entry = new URLSearchParams(location.search).get('page')
async function openContext(link, variantId) {
  contextTransitions++
  try {
    setReview(false)
    clearFocusedSection()
    if (link.unavailable) {
      if (data.frames.length && (link.expanded || !link.isComparison)) {
        if (!expanded) toggleView()
        if (!active) preview.style.visibility = 'hidden'
        fitCards([...cards.values()], viewport.clientWidth - dock.offsetWidth, viewport.clientHeight)
        if (location.hash) history.replaceState(null, '', location.pathname + location.search + '#context=1&view=canvas')
        message('The screen in this URL is no longer in this map — showing the canvas instead.')
      } else {
        message('This comparison page is outside the flow map.')
      }
      return
    }
    const opened = await activate(link.frame)
    if (!opened) return
    if (link.expanded !== expanded) toggleView()
    focusedVariant = expanded ? variantFrames.get(variantId) : null
    if (expanded && (variantId === '*' || variantId?.endsWith('~*')) && !focusedVariant) {
      const prefix = variantId.slice(0, -1)
      const siblings = [...variantFrames.values()].filter(frame =>
        frame.id === active && !frame.hidden && frame.variant.startsWith(prefix))
      if (siblings.length) {
        focusedVariant = { id: active, variant: variantId }
        fitCards(siblings.map(frame => frame.bounds), viewport.clientWidth - dock.offsetWidth, viewport.clientHeight)
      }
      return
    }
    if (!focusedVariant || focusedVariant.id !== active) return
    revealSectionRow(focusedVariant)
    const card = focusedVariant.bounds
    const width = viewport.clientWidth - dock.offsetWidth
    camera.scale = Math.max(minZoom, Math.min(1, (width - 80) / card.width,
      (viewport.clientHeight - 100) / (card.height + flowHeadingSpace)))
    camera.x = width / 2 - (card.x + card.width / 2) * camera.scale
    camera.y = viewport.clientHeight / 2 - (card.y + card.labelHeight + card.height / 2) * camera.scale
    position()
  } finally {
    contextTransitions--
  }
}
function requestedVariant() {
  return new URLSearchParams(location.hash.slice(1)).get('variant')
}

function readReloadView() {
  if (performance.getEntriesByType('navigation')[0]?.type !== 'reload') return
  try {
    const saved = JSON.parse(sessionStorage.getItem(reloadViewKey))
    if (saved?.url !== location.href || ![saved.x, saved.y, saved.scale].every(Number.isFinite) ||
        saved.scale < minZoom || saved.scale > 1) return
    return { x: saved.x, y: saved.y, scale: saved.scale }
  } catch { /* Browser storage can be unavailable. */ }
}

const reloadView = readReloadView()
const comparisonEntry = proposalEntry(data, location.search)
if (reloadView && !comparisonEntry) {
  Object.assign(camera, reloadView)
  Object.assign(displayedCamera, reloadView)
  keepReloadedPosition = true
  if (!expanded) toggleView()
  if (!active) preview.style.visibility = 'hidden'
  position()
  document.documentElement.removeAttribute('data-reloading-canvas')
}
if (comparisonEntry) {
  await openContext(comparisonEntry, requestedVariant())
  if (reloadView) {
    if (!expanded) {
      keepReloadedPosition = true
      toggleView()
    }
    Object.assign(camera, reloadView)
    position()
  }
} else {
  preview.src = data.frames.some(frame => frame.route === entry) ? entry : '/'
}
document.documentElement.removeAttribute('data-reloading-canvas')
window.addEventListener('pagehide', () => {
  try {
    if (expanded) sessionStorage.setItem(reloadViewKey, JSON.stringify({ url: location.href, ...displayedCamera }))
    else sessionStorage.removeItem(reloadViewKey)
  } catch { /* Browser storage can be unavailable. */ }
})
function openRequestedFlow() {
  const key = new URLSearchParams(location.hash.slice(1)).get('flow')
  if (!recordedFlows.some(group => group.key === key)) return
  if (!expanded) toggleView()
  void onOpenOutline('flow:' + key)
}
window.addEventListener('hashchange', () => {
  const link = proposalEntry(data, location.search)
  if (link) void openContext(link, requestedVariant())
  else openRequestedFlow()
})
document.body.setAttribute('data-workspace-ready', '')
toggle.disabled = false
if (!reloadView && !comparisonEntry) {
  openRequestedFlow()
  if (data.capturing && !expanded) toggleView()
}
if (initialSketch && sketches && !reloadView) {
  void sketches.ready.then(() => {
    if (!expanded) toggleView()
    return onOpenOutline('sketch:' + initialSketch)
  })
}
