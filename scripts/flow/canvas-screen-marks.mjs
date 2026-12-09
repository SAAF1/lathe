import { createMarkOverlay } from './variant-review-marks.mjs'
import { countPageComments, createPageCommentBadge } from './variant-review-store.mjs'

const SCREEN_MARK_TOOLS = new Set(['rectangle', 'arrow', 'line', 'text'])

export function createCanvasScreenMarks({
  map, store, editable, getActiveMarkId, getActiveTool,
  onSelectMark, onHoverMark, onSaveMark, onUpdateMark, onDeleteMark,
  onClickPageComments, onHoverPageComments, onEnsureVisible, onError,
}) {
  const ui = window.LocalhostInspector
  const overlays = new Map()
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
  // Mark tags counter-scale with zoom. Only mark hosts carry --map-scale, so a zoom
  // frame restyles a few overlays instead of every card on a 2,000-screen board.
  let scale = 1
  function setScale(next) {
    if (!(next > 0) || next === scale) return
    scale = next
    for (const { host } of overlays.values()) host.style.setProperty('--map-scale', String(scale))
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
    if (existing && existing.wrapper === wrapper && existing.host.isConnected) return existing
    if (existing) {
      existing.overlay.destroy()
      existing.host.remove()
      overlays.delete(variantId)
    }
    const host = ui.element('div', 'canvas-mark-host')
    // Seed the current zoom so a new pin renders at the right size before the next zoom.
    host.style.setProperty('--map-scale', String(scale))
    wrapper.append(host)
    const overlay = createMarkOverlay(host, variantId, {
      editable,
      variantLabel: label || wrapper.getElementsByClassName('frame-caption')[0]?.firstElementChild?.firstChild?.textContent?.trim() || variantId,
      getMarks: () => store.marksOf(variantId),
      getNextCallsign: () => store.nextCallsign(),
      getActiveTool: () => currentTool ?? getActiveTool?.() ?? null,
      getActiveMarkId,
      onSelectMark,
      onHoverMark,
      onSaveMark,
      onUpdateMark,
      onDeleteMark,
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

  function renderVariant(id) {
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
      if (entry.wrapper !== mounted.get(id)) removeOverlay(id, entry)
    }
    for (const id of mounted.keys()) renderVariant(id)
    hydrateMountedSections()
  }

  function findHitAt(clientX, clientY) {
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
    return null
  }

  function handleToolPointerDown(tool, event) {
    if (!editable || !SCREEN_MARK_TOOLS.has(tool)) return false
    const hit = findHitAt(event.clientX, event.clientY)
    if (!hit) return false
    activeDragCleanup?.()
    onEnsureVisible?.()
    currentTool = tool
    if (!hit.entry.overlay.beginDrag(event, { tool, capture: false })) {
      currentTool = null
      return false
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
    setScale,
    handleToolPointerDown,
    renderAll() { for (const id of mounted.keys()) renderVariant(id) },
    renderVariant,
    syncActive() { for (const { overlay } of overlays.values()) overlay.syncActive() },
    syncHover(markId) { for (const { overlay } of overlays.values()) overlay.syncHover(markId) },
    clearDrafts() { activeDragCleanup?.(); for (const { overlay } of overlays.values()) overlay.clearDraft() },
    hasDraft() { return [...overlays.values()].some(({ overlay }) => overlay.hasDraft()) },
  }
}
