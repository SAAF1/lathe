import { positionOnCanvas } from './render-frames.mjs'
import { createMarkOverlay } from './variant-review-marks.mjs'
import { countPageComments, createPageCommentBadge } from './variant-review-store.mjs'

const SCREEN_MARK_TOOLS = new Set(['rectangle', 'arrow', 'line', 'text', 'comment'])
const SCREEN_PREFIX = 'screen:'

// Variant and gathered cards (.linked-frame) take every mark tool. Official mapped screens
// (.flow-frame) take only Comment, stored as `screen:<frameId>`; their marks sit in an anchor
// placed at the card's photo, so a relayout moves them with the card.
// Guardrail: see docs/decisions/comment-vs-design-tools.md
export function createCanvasScreenMarks({
  map, store, editable, getActiveMarkId, getActiveTool, screens = null,
  onSelectMark, onHoverMark, onSaveMark, onUpdateMark, onDeleteMark, onComment,
  onClickPageComments, onHoverPageComments, onEnsureVisible, onError,
}) {
  const ui = window.LocalhostInspector
  const overlays = new Map()
  // frameId -> anchor element in #map, only for screens with marks or an open comment.
  const anchors = new Map()
  // The browser maintains this collection as WindowedVariant mounts and releases wrappers.
  const wrappers = map.getElementsByClassName('linked-frame')
  let mounted = new Map()
  const badges = new WeakMap()
  // Releases can happen during a pan with no subsequent mount or syncFrames call.
  new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (node.dataset?.variant && !node.isConnected) forget(node.dataset.variant, node)
        else if (node.classList?.contains('variant-section') && !node.isConnected) {
          for (const [id, wrapper] of mounted) if (!wrapper.isConnected) forget(id, wrapper)
        }
      }
    }
  }).observe(map, { childList: true, subtree: true })

  function forget(id, wrapper) {
    if (mounted.get(id) !== wrapper) return
    mounted.delete(id)
    const entry = overlays.get(id)
    if (entry) removeOverlay(id, entry)
  }

  let currentTool = null
  let activeDragCleanup = null
  let liveVariantId = null
  let liveContainer = null
  // Mark tags counter-scale with zoom. Only mark hosts carry --map-scale, so a zoom
  // frame restyles a few overlays instead of every card on a 2,000-screen board.
  let scale = 1
  function setScale(next) {
    if (!(next > 0) || next === scale) return
    scale = next
    for (const { host } of overlays.values()) host.style.setProperty('--map-scale', String(scale))
  }

  function hostParent(variantId, wrapper) {
    return variantId === liveVariantId && liveContainer?.isConnected ? liveContainer : wrapper
  }

  function setLiveStep(variantId, container = null) {
    const prevId = liveVariantId
    const prevContainer = liveContainer
    liveVariantId = variantId ?? null
    liveContainer = liveVariantId ? container : null
    if (prevId && prevId !== liveVariantId) {
      const prev = overlays.get(prevId)
      if (prev?.wrapper.isConnected && prev.host.parentElement !== prev.wrapper) prev.wrapper.append(prev.host)
    }
    if (prevContainer && prevContainer !== liveContainer) delete prevContainer.dataset.liveVariant
    if (container) {
      if (liveVariantId) container.dataset.liveVariant = liveVariantId
      else delete container.dataset.liveVariant
    }
    if (liveVariantId && liveContainer?.isConnected) {
      const entry = overlays.get(liveVariantId)
      if (entry && entry.host.parentElement !== liveContainer) liveContainer.append(entry.host)
    }
  }

  function syncBadge(wrapper, variantId) {
    const count = countPageComments(store.variant(variantId))
    const existing = badges.get(wrapper)
    if (count === (existing?.count ?? 0)) return
    existing?.badge.remove()
    badges.delete(wrapper)
    const title = wrapper.getElementsByClassName('frame-caption')[0]?.firstElementChild
    if (!count || !title) return
    const badge = createPageCommentBadge(ui, variantId, count, {
      onClick: onClickPageComments, onHover: onHoverPageComments,
    })
    title.append(badge)
    badges.set(wrapper, { badge, count })
  }

  function ensureOverlay(variantId, wrapper, label) {
    const existing = overlays.get(variantId)
    const parent = hostParent(variantId, wrapper)
    if (existing && existing.wrapper === wrapper && existing.host.isConnected) {
      if (existing.host.parentElement !== parent) parent.append(existing.host)
      return existing
    }
    if (existing) {
      existing.overlay.destroy()
      existing.host.remove()
      overlays.delete(variantId)
    }
    const host = ui.element('div', 'canvas-mark-host')
    // Seed the current zoom so a new pin renders at the right size before the next zoom.
    host.style.setProperty('--map-scale', String(scale))
    parent.append(host)
    const variantLabel = label || wrapper.getElementsByClassName('frame-caption')[0]?.firstElementChild?.firstChild?.textContent?.trim() || variantId
    const overlay = createMarkOverlay(host, variantId, {
      editable,
      variantLabel,
      getMarks: () => store.marksOf(variantId),
      getNextCallsign: () => store.nextCallsign(),
      getActiveTool: () => currentTool ?? getActiveTool?.() ?? null,
      getActiveMarkId,
      onSelectMark,
      onHoverMark,
      // The first mark on an official screen carries its real title into the Feedback rail.
      onSaveMark: (id, payload) => onSaveMark(id, payload, { label: variantLabel }),
      onUpdateMark,
      onDeleteMark,
      onComment,
      onError,
    })
    const entry = { overlay, host, wrapper }
    overlays.set(variantId, entry)
    return entry
  }

  function removeOverlay(id, entry) {
    entry.overlay.destroy()
    entry.host.remove()
    overlays.delete(id)
  }

  // --- Official screens --------------------------------------------------------
  function placeAnchor(frameId, anchor) {
    const box = screens?.place(frameId)
    if (!box) return false
    positionOnCanvas(anchor, box.x, box.y)
    // A filter shows only its source screens; their marks stay visible and take comments.
    anchor.toggleAttribute('data-focus-root', screens.visible?.(frameId) === true)
    anchor.style.width = box.width + 'px'
    anchor.style.height = box.height + 'px'
    return true
  }

  function screenAnchor(frameId) {
    let anchor = anchors.get(frameId)
    if (!anchor) {
      anchor = ui.element('div', 'screen-mark-anchor')
      anchor.dataset.screenFrame = frameId
      anchors.set(frameId, anchor)
    }
    if (!placeAnchor(frameId, anchor)) return null
    if (anchor.parentElement !== map) map.append(anchor)
    return anchor
  }

  function dropScreen(id) {
    const frameId = id.slice(SCREEN_PREFIX.length)
    const entry = overlays.get(id)
    if (entry?.overlay.hasDraft()) return
    if (entry) removeOverlay(id, entry)
    anchors.get(frameId)?.remove()
    anchors.delete(frameId)
  }

  function renderScreen(id) {
    const frameId = id.slice(SCREEN_PREFIX.length)
    const meta = store.variant(id)
    const entry = overlays.get(id)
    if (!screens || meta?.detached || !(store.marksOf(id).length || entry?.overlay.hasDraft())) return dropScreen(id)
    const anchor = screenAnchor(frameId)
    if (!anchor) return dropScreen(id)
    ensureOverlay(id, anchor, screens.label(frameId)).overlay.render()
  }

  // Follows a relayout: each anchor takes its card's new place, so marks keep 0 px drift.
  function syncScreens() {
    if (!screens) return
    const ids = new Set(store.screens().map(item => item.id))
    for (const id of overlays.keys()) if (id.startsWith(SCREEN_PREFIX)) ids.add(id)
    for (const id of ids) renderScreen(id)
  }

  function renderVariant(id) {
    if (id.startsWith(SCREEN_PREFIX)) return renderScreen(id)
    const wrapper = mounted.get(id)
    const entry = overlays.get(id)
    if (entry && (entry.wrapper !== wrapper || !wrapper?.isConnected)) removeOverlay(id, entry)
    if (!wrapper?.isConnected) return
    syncBadge(wrapper, id)
    if (store.marksOf(id).length) ensureOverlay(id, wrapper).overlay.render()
    else if (overlays.has(id) && !overlays.get(id).overlay.hasDraft()) removeOverlay(id, overlays.get(id))
  }

  function hydrateMountedSections() {
    if (!store.ensureSectionLoaded) return
    const missing = new Map()
    for (const [id, wrapper] of mounted) {
      if (store.variant(id)) continue
      const section = wrapper.closest('.variant-section')
      if (!section) continue
      const [anchor, name] = JSON.parse(section.dataset.sectionKey.slice('section:'.length))
      const key = JSON.stringify([anchor, name])
      if (!missing.has(key)) missing.set(key, [])
      missing.get(key).push(id)
    }
    for (const [key, ids] of missing) {
      void store.ensureSectionLoaded(key, ids).then(ok => {
        if (ok) for (const id of ids) renderVariant(id)
      })
    }
  }

  function syncFrames(variantFrames, elements) {
    mounted = new Map()
    for (const wrapper of elements?.values() ?? wrappers) {
      const id = wrapper.dataset.variant
      const frame = variantFrames.get(id)
      if (frame && !frame.hidden && wrapper.isConnected) mounted.set(id, wrapper)
    }
    for (const [id, entry] of overlays) {
      if (!id.startsWith(SCREEN_PREFIX) && entry.wrapper !== mounted.get(id)) removeOverlay(id, entry)
    }
    for (const id of mounted.keys()) renderVariant(id)
    syncScreens()
    hydrateMountedSections()
  }

  function findHitAt(clientX, clientY, tool) {
    for (const wrapper of mounted.values()) {
      if (!wrapper.isConnected) continue
      const style = getComputedStyle(wrapper)
      if (style.display === 'none' || style.visibility === 'hidden') continue
      const rect = wrapper.getBoundingClientRect()
      if (rect.width < 12 || rect.height < 12) continue
      if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
        const variantId = wrapper.dataset.variant
        if (!variantId) continue
        return { variantId, entry: ensureOverlay(variantId, wrapper) }
      }
    }
    // Official screens take Comment only: R and T keep drawing free canvas sketches there.
    const screen = tool === 'comment' ? screens?.at(clientX, clientY) : null
    if (!screen) return null
    const variantId = SCREEN_PREFIX + screen.frameId
    // Recorded journeys refuse marks on the server too, so Comment does nothing there.
    if (screen.recorded) return { ignored: true }
    const meta = store.variant(variantId)
    if (meta?.invalidMarks) {
      onError?.(`Saved feedback for ${meta.label || screen.label} could not be read, so new comments are off for this screen.`)
      return { ignored: true }
    }
    const anchor = screenAnchor(screen.frameId)
    return anchor ? { variantId, entry: ensureOverlay(variantId, anchor, screen.label) } : null
  }

  function handleToolPointerDown(tool, event) {
    if (!editable || !SCREEN_MARK_TOOLS.has(tool)) return false
    const hit = findHitAt(event.clientX, event.clientY, tool)
    if (!hit) return false
    if (hit.ignored) return true
    activeDragCleanup?.()
    onEnsureVisible?.()
    currentTool = tool
    if (!hit.entry.overlay.beginDrag(event, { tool, capture: false })) {
      currentTool = null
      // An unsent comment keeps focus; the click must not fall through to a sketch.
      return tool === 'comment'
    }
    if (tool === 'text') {
      currentTool = null
      return true
    }
    const onMove = moveEvent => {
      if (moveEvent.pointerId !== event.pointerId) return
      hit.entry.overlay.moveDrag(moveEvent)
    }
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      if (activeDragCleanup === cleanup) activeDragCleanup = null
      currentTool = null
    }
    const onUp = upEvent => {
      if (upEvent.pointerId !== event.pointerId) return
      cleanup()
      hit.entry.overlay.finishDrag(upEvent)
    }
    const onCancel = cancelEvent => {
      if (cancelEvent.pointerId !== event.pointerId) return
      cleanup()
      hit.entry.overlay.cancelDrag()
    }
    activeDragCleanup = cleanup
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    return true
  }

  return {
    syncFrames,
    syncScreens,
    setScale,
    setLiveStep,
    handleToolPointerDown,
    renderAll() { for (const id of mounted.keys()) renderVariant(id); syncScreens() },
    renderVariant,
    syncActive() { for (const { overlay } of overlays.values()) overlay.syncActive() },
    syncHover(markId) { for (const { overlay } of overlays.values()) overlay.syncHover(markId) },
    clearDrafts() { activeDragCleanup?.(); for (const { overlay } of overlays.values()) overlay.clearDraft() },
    hasDraft() { return [...overlays.values()].some(({ overlay }) => overlay.hasDraft()) },
  }
}
