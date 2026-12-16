// biome-ignore-all lint/style/noExcessiveLinesPerFile: This existing controller shares gesture, selection and save state.
import { canvasCamera } from './render-frames.mjs'
import { connectSketchToolbar, isSketchShortcutExcluded } from './sketch-toolbar.mjs'
import { createSelection, drawGeometry, positionSelection, resizeGeometry } from './sketch-resize.mjs'
import { editSketchText } from './sketch-text.mjs'
import { childUnder, frameSelection, regionContents, sketchRegions } from './sketch-regions.mjs'
import { createMarquee, showSelectionBounds } from './sketch-marquee.mjs'
import { createSketchMove } from './sketch-move.mjs'
import { applyStackLayout, canStack, connectSketchLayout, stackRecord } from './sketch-layout.mjs'
import { connectUndoRoute, createSketchHistory } from './sketch-history.mjs'
import { createSketchAnchors } from './sketch-anchors.mjs'
import { createRecord, createSketchNode, draw, isRegion, kindLabel, maxSize, namedSketch, objectBounds, renderPaint, sketchLabel, syncSketchImageMedia } from './sketch-objects.mjs'
import { isStoredSketchColor } from './view-controls.mjs'

const endpoint = './sketches.json'

function sketchColor(value) {
  if (typeof value !== 'string' || value.length > 100 || !CSS.supports('color', value)) return
  const color = isStoredSketchColor(value) ? value : window.LocalhostInspector.normalizeSolidColor(value.trim())
  if (isStoredSketchColor(color)) return color
}

async function makeThumbnail({ blob, width, height }) {
  const ratio = Math.min(1, 512 / Math.max(width, height))
  const w = Math.max(1, Math.round(width * ratio))
  const h = Math.max(1, Math.round(height * ratio))
  const bitmap = await createImageBitmap(blob, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' })
  try {
    const canvas = typeof OffscreenCanvas === 'function' ? new OffscreenCanvas(w, h) :
      Object.assign(document.createElement('canvas'), { width: w, height: h })
    canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h)
    const mip = canvas.convertToBlob ? await canvas.convertToBlob({ type: 'image/webp' }) :
      await new Promise(resolve => canvas.toBlob(resolve, 'image/webp'))
    return mip?.type === 'image/webp' ? mip : null
  } finally { bitmap.close() }
}

export function connectSketch({
  viewport, dock, background, getCamera, selectCanvas, onOutline, onHover, sketchesPromise,
  onToggleAnnotations, onScreenToolPointerDown, onToolChange, getActiveFilter, getNextCallsign, onSelectionChange, onChange,
  screens = () => new Map(),
}) {
  const layer = document.createElement('div')
  layer.id = 'canvas-sketch'
  layer.setAttribute('aria-label', 'Canvas sketch')
  // The active app iframe renders beside the map. Put sketches above both
  // so drawing on a live screen uses the same surface as drawing beside it.
  viewport.insertBefore(layer, dock)
  const projectLayer = canvasCamera(layer)
  const selection = createSelection()
  const selectionBounds = document.createElement('div')
  selectionBounds.className = 'sketch-selection-bounds'
  selectionBounds.setAttribute('aria-hidden', 'true')
  let selectionScale
  function syncScale(scale) {
    if (scale === selectionScale) return
    selectionScale = scale
    layer.style.setProperty('--sketch-ui-unit', (1 / scale) + 'px')
  }
  syncScale(getCamera().scale)
  const toolbar = connectSketchToolbar(viewport.querySelector('#sketch-toolbar'), kind => {
    if (kind === null) finish(true)
    const next = tool === kind ? null : kind
    if (next && !selectCanvas()) return
    setTool(next)
  }, { onToggleAnnotations })
  const saveNotice = document.createElement('div')
  saveNotice.id = 'sketch-save'
  saveNotice.hidden = true
  const status = document.createElement('span')
  status.setAttribute('aria-live', 'polite')
  const retry = document.createElement('button')
  retry.type = 'button'
  retry.textContent = 'Retry save'
  const reload = document.createElement('button')
  reload.type = 'button'
  reload.textContent = 'Reload sketch'
  reload.hidden = true
  reload.addEventListener('click', () => window.location.reload())
  const discardUpload = document.createElement('button')
  discardUpload.type = 'button'
  discardUpload.textContent = 'Discard'
  discardUpload.hidden = true
  saveNotice.append(status, retry, discardUpload, reload)
  viewport.append(saveNotice)

  const objects = new Map()
  const layout = connectSketchLayout(layer, objects, getCamera)
  // Canvas positions follow official screens; saved positions stay in the reference layout.
  const anchors = createSketchAnchors(screens, item => !layout.parent(item))
  const savedRecords = () => [...objects.values()].filter(item => !item.pending).map(item => anchors.saved(item))
  const snapshot = () => JSON.stringify(savedRecords())
  const history = createSketchHistory()
  const undoRoute = connectUndoRoute(dock, undoSketch)
  function syncPhotos(items = objects.values()) {
    const expanded = document.body.matches('[data-expanded]:not([data-variant-review])')
    const viewportBox = viewport.getBoundingClientRect()
    const density = window.devicePixelRatio || 1
    const photos = []
    for (const item of items) {
      const { node, record } = item
      if (record.kind !== 'image') continue
      // Read geometry before changing any sources, including flex-positioned stack children.
      const box = expanded && !node.hidden && node.getBoundingClientRect()
      const visible = box && box.width > 0 && box.height > 0 && box.right > viewportBox.left &&
        box.left < viewportBox.right && box.bottom > viewportBox.top && box.top < viewportBox.bottom
      photos.push({ item, visible, onScreenMaxPx: visible ? density * Math.max(box.width, box.height) : 0 })
    }
    for (const { item, visible, onScreenMaxPx } of photos) {
      syncSketchImageMedia(item.node, item.record, { visible, onScreenMaxPx, localSrc: item.localSrc })
    }
  }
  const map = viewport.querySelector('#map')
  let settleTimer
  function scheduleSettle(scale = getCamera().scale) {
    clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      if (map?.hasAttribute('data-gesturing')) return
      syncScale(scale)
      syncPhotos()
    }, 120)
  }
  if (map) new MutationObserver(() => {
    if (map.hasAttribute('data-gesturing')) clearTimeout(settleTimer)
    else {
      syncScale(getCamera().scale)
      syncPhotos()
    }
  }).observe(map, { attributes: true, attributeFilter: ['data-gesturing'] })
  new ResizeObserver(() => scheduleSettle()).observe(viewport)
  new MutationObserver(() => scheduleSettle()).observe(document.body, {
    attributes: true, attributeFilter: ['data-expanded', 'data-variant-review'],
  })
  let activeFilter = null
  const visibleInFilter = item => !activeFilter || item.record.sectionKey === activeFilter
  const selectableObjects = () => [...objects.values()].filter(item => !item.pending && !layout.parent(item) && visibleInFilter(item))
  let hierarchy
  const regionHierarchy = () => hierarchy ??= sketchRegions(selectableObjects())
  const marquee = createMarquee(viewport, selectableObjects)
  const canGroup = item => canStack(item) && !layout.parent(item)
  let picked = new Set()
  let grouping
  let outlineRows
  function syncFilterVisibility() {
    for (const item of objects.values()) {
      item.node.hidden = Boolean(activeFilter && item.record.sectionKey !== activeFilter)
    }
    if (selected && selected.node.hidden) clearSelection()
  }
  function refreshStructure() {
    hierarchy = outlineRows = undefined
    const { roots, children } = regionHierarchy()
    let order = 0
    const queue = roots.slice().reverse().map(item => ({ item, inFrame: false }))
    while (queue.length) {
      const { item, inFrame } = queue.pop()
      item.node.style.setProperty('--sketch-object-order', ++order)
      if (!isRegion(item.record.kind)) continue
      const frame = item.record.kind === 'frame'
      item.node.toggleAttribute('data-nested-frame', frame && inFrame)
      const members = children.get(item) ?? []
      for (let i = members.length - 1; i >= 0; i--) queue.push({ item: members[i], inFrame: inFrame || frame })
    }
    layer.style.setProperty('--sketch-draft-order', order + 1)
    syncFilterVisibility()
    syncPhotos()
    if (selected && picked.size === 1) paintSelection(selected)
    onOutline()
    onChange?.()
  }

  function placeObjects(items, { capture = false } = {}) {
    hierarchy = undefined
    const tree = regionHierarchy()
    const descendants = regionContents(items, regionHierarchy)
    const excluded = new Set([...items, ...descendants])
    for (const item of items) {
      if (descendants.has(item)) continue
      item.record.parentId = tree.containerFor(item, excluded)?.record.id ?? null
    }
    if (capture) {
      const placed = sketchRegions(selectableObjects())
      for (const item of items) {
        if (!isRegion(item.record.kind)) continue
        for (const sibling of placed.containedSiblings(item)) {
          if (!excluded.has(sibling)) sibling.record.parentId = item.record.id
        }
      }
    }
  }
  document.fonts.addEventListener('loadingdone', () => { if (objects.size) refreshStructure() })
  let selected, gesture, tool, editing, naming, suppressClick, hovered, cursor, followAfterGesture = false
  let revision, saving, dirty, conflict, pendingBody
  const failedUploads = new Map()
  let saveMessage = '', retrySave = false
  function updateNotice() {
    let message = saveMessage, canRetry = retrySave
    if (conflict) {
      message = 'The sketch changed in another tab. Saving is paused. Reloading discards this tab’s unsaved changes.'
      canRetry = false
    } else if (failedUploads.size) {
      message = 'Could not upload pasted image. Your preview is still on the canvas.'
      canRetry = true
    }
    status.textContent = message
    retry.hidden = !canRetry
    discardUpload.hidden = conflict || failedUploads.size === 0
    reload.hidden = !conflict
    saveNotice.hidden = !message
  }

  function announce(message, canRetry = false) {
    saveMessage = message
    retrySave = canRetry
    updateNotice()
  }

  async function save() {
    if (saving || conflict) return
    saving = true
    announce('Saving sketch…')
    try {
      while (dirty || pendingBody) {
        // Retry an unacknowledged snapshot before sending edits made since that request.
        if (!pendingBody) {
          pendingBody = JSON.stringify({ version: 1, revision, objects: savedRecords() })
          dirty = false
        }
        const response = await fetch(endpoint, {
          method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: pendingBody,
        })
        if (!response.ok) {
          conflict = response.status === 409
          pendingBody = null
          dirty = true
          throw Error((await response.json()).error)
        }
        revision = (await response.json()).revision
        pendingBody = null
      }
      announce('')
    } catch (error) {
      announce(error.message || 'Could not save the sketch.', !conflict)
    } finally { saving = false }
  }
  // Every saved sketch change passes here, so one user action is one session Undo step.
  // step: 'record' adds a step, 'discard' takes back the last one, 'rebase' follows an Undo.
  function commit(keepGrouping = false, step = 'record') {
    if (grouping && !keepGrouping) {
      grouping = null
      background.refreshGeometry()
    }
    history[step](snapshot())
    undoRoute.touchSketch()
    dirty = true
    void save()
  }
  retry.addEventListener('click', () => {
    for (const [upload] of [...failedUploads]) {
      failedUploads.delete(upload)
      void upload()
    }
    if (dirty || pendingBody) void save()
    updateNotice()
  })
  discardUpload.addEventListener('click', () => {
    for (const [upload, discard] of [...failedUploads]) {
      failedUploads.delete(upload)
      discard()
    }
    updateNotice()
  })

  let undoNotice, noticeBeforeUndo
  function announceNothingToUndo() {
    const message = 'Nothing left to undo on the sketch.'
    if (saveMessage !== message) noticeBeforeUndo = [saveMessage, retrySave]
    announce(message)
    clearTimeout(undoNotice)
    undoNotice = setTimeout(() => { if (saveMessage === message) announce(...noticeBeforeUndo) }, 3000)
  }

  // Rebuild the saved sketch from an Undo step. IDs and callsigns come back unchanged,
  // and whatever the step changed becomes the selection so the result is visible.
  function restore(records) {
    const before = new Map(savedRecords().map(record => [record.id, JSON.stringify(record)]))
    const active = document.activeElement
    const focusCanvas = !active || active === document.body || layer.contains(active)
    grouping = null
    markHover(undefined)
    selectObjects(new Set())
    const pending = [...objects.values()].filter(item => item.pending)
    for (const item of [...objects.values()]) {
      if (item.pending) continue
      item.node.remove()
      objects.delete(item.record.id)
    }
    layout.reset()
    const changedIds = new Set(records.filter(record => before.get(record.id) !== JSON.stringify(record)).map(record => record.id))
    const restored = records.map(record => add(record))
    for (const item of objects.values()) if (item.record.kind === 'stack') layout.mount(item)
    for (const item of restored) if (anchors.fromSaved(item)) render(item)
    for (const item of pending) {
      objects.delete(item.record.id)
      objects.set(item.record.id, item)
      layer.append(item.node)
    }
    refreshStructure()
    const changed = new Set([...changedIds].map(id => objects.get(id)).filter(item => item && !item.node.hidden))
    for (const item of [...changed]) if (changed.has(layout.parent(item))) changed.delete(item)
    for (const child of regionContents(changed, regionHierarchy)) changed.delete(child)
    if (!changed.size || !selectCanvas()) return
    selectObjects(changed)
    if (focusCanvas) selected.node.focus({ preventScroll: true })
  }

  function undoSketch() {
    // A two-tab conflict already explains that saving is paused; Undo would only add unsaved changes.
    if (gesture || editing || naming || conflict || revision === undefined) return
    undoRoute.touchSketch()
    if (grouping && selected === grouping.item) {
      ungroup(selected, true)
      return
    }
    const step = history.undo()
    if (step === null) {
      announceNothingToUndo()
      return
    }
    restore(JSON.parse(step))
    commit(false, 'rebase')
  }

  function captureSection(item) {
    hierarchy = undefined
    for (const sibling of regionHierarchy().containedSiblings(item)) sibling.record.parentId = item.record.id
  }

  function add(record, pending = false) {
    const node = createSketchNode(record)
    const item = { node, record, pending }
    node.toggleAttribute('data-draft', pending)
    item.surface = {
      element: node, key: 'sketch:' + record.id, kind: kindLabel(record.kind),
      color: () => record.paint.color,
      readPaint: () => record.paint,
      render: color => renderPaint(node, record.kind, color),
      getGeometry: () => ({ ...item.preview ?? record, sketch: {
        count: picked.size, canGroup: picked.size > 1 && [...picked].every(canGroup),
        order: layout.actions(item), canUndoGrouping: grouping?.item === item,
      } }),
      savePaint(paint) {
        const color = sketchColor(paint.color)
        if (!color) return announce('Enter a supported solid sketch color.')
        record.paint = { color, opacity: paint.opacity, visible: paint.visible, ...(paint.variable ? { variable: paint.variable } : {}) }
        commit()
      },
      saveGeometry(changes) {
        if (record.kind === 'stack') {
          if (!applyStackLayout(record, changes)) return
          render(item)
          refreshStructure()
          commit()
          return
        }
        if (Object.hasOwn(record, 'stroke') && Object.hasOwn(changes, 'stroke')) {
          const stroke = sketchColor(changes.stroke)
          if (!stroke) return announce('Enter a supported solid sketch stroke color.')
          record.stroke = stroke
        }
        const fields = record.kind === 'text' ? { fontSize: [1, 2000], fontWeight: [1, 1000] }
          : { width: [1, maxSize], height: [1, maxSize], radius: [0, maxSize], weight: [0, maxSize] }
        for (const [key, [min, max]] of Object.entries(fields)) {
          const value = changes[key]
          if (Object.hasOwn(record, key) && Number.isFinite(value) && value >= min && value <= max) record[key] = value
        }
        if (record.kind === 'text') {
          if (changes.typography) {
            const { name, family, lineHeight, letterSpacing } = changes.typography
            if (/^--[a-zA-Z_][a-zA-Z0-9_-]{0,78}$/.test(name) && CSS.supports('font-family', family) &&
                CSS.supports('line-height', lineHeight) && CSS.supports('letter-spacing', letterSpacing))
              record.typography = { name, family, lineHeight, letterSpacing }
          } else if (record.typography && (changes.detachTextStyle || changes.fontSize !== undefined || changes.fontWeight !== undefined)) {
            delete record.typography.name
          }
        }
        render(item)
        if (record.kind === 'section' && (changes.width !== undefined || changes.height !== undefined)) captureSection(item)
        refreshStructure()
        commit()
      },
    }
    if (!objects.size) {
      const view = getCamera()
      projectLayer(view, false)
      syncScale(view.scale)
    }
    objects.set(record.id, item)
    draw(record, node)
    if (record.callsign) {
      const tag = document.createElement('span')
      tag.className = 'sketch-callsign-tag'
      tag.textContent = record.callsign
      node.append(tag)
    }
    if (activeFilter && record.sectionKey !== activeFilter) node.hidden = true
    layer.append(node)
    // Option-drag creates the copy before positioning it in this frame.
    if (pending && record.asset) requestAnimationFrame(() => syncPhotos([item]))
    return item
  }

  function paintSelection(item, record = item.record) {
    const { node } = item
    const position = layout.parent(item) ? layout.readCanvasPosition()(item) : record
    positionSelection(selection, record, objectBounds({ ...record, ...position }, node))
    selection.toggleAttribute('data-no-handles', record.kind === 'stack' || node.hasAttribute('data-editing'))
    selection.toggleAttribute('data-typing', node.hasAttribute('data-editing'))
    selection.toggleAttribute('data-text-caret', node.matches('[data-editing][data-empty-text]:not([data-fixed-text])'))
  }

  function render(item, record = item.record) {
    draw(record, item.node)
    if (selected === item && picked.size === 1) paintSelection(item, record)
  }

  function renderSelection(next, primary) {
    for (const item of picked) {
      if (next.has(item)) continue
      item.node.removeAttribute('data-selected')
      item.node.removeAttribute('data-in-multiselect')
    }
    picked = next
    selected = primary
    selection.remove()
    selectionBounds.remove()
    for (const candidate of picked) {
      candidate.node.setAttribute('data-selected', '')
      candidate.node.toggleAttribute('data-in-multiselect', picked.size > 1)
    }
    if (picked.size === 1) {
      layer.append(selection)
      paintSelection(selected)
    }
    if (picked.size > 1) showSelectionBounds(selectionBounds, layer, picked)
    onSelectionChange?.(picked.size > 0)
  }

  function clearSelection() {
    if (!picked.size) return
    renderSelection(new Set())
    onOutline()
  }

  function selectObjects(next, primary = [...next].at(-1)) {
    renderSelection(next, primary)
    background.select(selected?.surface ?? null)
    background.refreshGeometry()
    onOutline()
  }

  function select(item, extend = false) {
    if (!extend && selected === item && picked.size === 1) return true
    if (!extend || !selected) {
      if (!selectCanvas()) return false
      selectObjects(new Set([item]), item)
      return true
    }
    const next = new Set(picked)
    if (next.has(item)) next.delete(item)
    else next.add(item)
    for (const child of regionContents(next, regionHierarchy)) next.delete(child)
    selectObjects(next, next.has(item) ? item : undefined)
    return true
  }

  function inspectSketch(item) {
    if (!select(item)) return
    const host = dock.firstElementChild
    if (host) host.dispatchEvent(new CustomEvent('open-workspace-inspector', { detail: { design: true, floating: true } }))
    else if (!dock.hasAttribute('data-inspector-open')) dock.setAttribute('data-inspector-floating', '')
    item.node.focus({ preventScroll: true })
  }

  function selectMarquee(hits, extend) {
    const next = extend ? new Set([...picked, ...hits]) : hits
    for (const child of regionContents(next, regionHierarchy)) next.delete(child)
    if (selectCanvas()) selectObjects(next)
  }

  function forget(item) {
    if (!objects.has(item.record.id)) return
    const stack = layout.unlink(item)
    if (item.record.kind === 'stack') {
      for (const id of item.record.children.splice(0)) {
        const child = objects.get(id)
        child.node.remove()
        objects.delete(id)
        layout.unlink(child)
      }
    }
    item.node.remove()
    objects.delete(item.record.id)
    if (stack && !stack.record.children.length) forget(stack)
  }

  function remove(item) {
    if (picked.has(item)) selectObjects(new Set())
    forget(item)
    refreshStructure()
  }

  function deleteSelection() {
    const members = new Set([...picked, ...regionContents(picked, regionHierarchy)])
    selectObjects(new Set())
    for (const item of members) forget(item)
    refreshStructure()
    commit()
  }

  function makeStack(axis) {
    const items = [...picked]
    if (items.length < 2 || !items.every(canGroup)) return
    const stack = add(stackRecord(items, axis))
    grouping = { item: stack, positions: new Map(items.map(({ record }) =>
      [record.id, { x: record.x, y: record.y, parentId: record.parentId }])) }
    const parentId = items[0].record.parentId
    stack.record.parentId = items.every(item => item.record.parentId === parentId) ? parentId : null
    for (const item of items) delete item.record.parentId
    layout.mount(stack)
    refreshStructure()
    select(stack)
    commit(true)
  }

  function ungroup(stack, undo = false) {
    const children = layout.release(stack, undo ? grouping?.positions : undefined)
    stack.record.children.length = 0
    remove(stack)
    for (const child of children) {
      if (!undo) child.record.parentId = stack.record.parentId ?? null
      render(child)
    }
    refreshStructure()
    children.forEach((child, index) => select(child, index > 0))
    commit(false, undo ? 'discard' : 'record')
  }

  function edit(item, isNew = false) {
    const { node, record } = item
    if (node.hasAttribute('data-editing') || !select(item)) return
    editing = editSketchText(node, record, value => {
      editing = null
      if (isNew && !value.trim()) {
        remove(item)
        return
      }
      const changed = value !== record.text
      record.text = value
      item.pending = false
      node.removeAttribute('data-draft')
      render(item)
      if (changed || isNew) {
        refreshStructure()
        commit()
      }
    }, () => paintSelection(item))
    paintSelection(item)
  }

  function saveName(item, value) {
    if (!item || item.pending || !namedSketch(item.record.kind)) return
    const name = value.trim()
    if (!name || name.length > 120 || /[\r\n]/.test(name) || name === sketchLabel(item.record)) return
    item.record.name = name
    render(item)
    if (item === selected) background.refreshGeometry()
    refreshStructure()
    commit()
  }

  function rename(item) {
    if (!namedSketch(item.record.kind) || naming || !select(item)) return
    const label = item.node.firstElementChild
    const field = document.createElement('input')
    field.className = 'sketch-name-editor'
    field.setAttribute('aria-label', 'Layer name')
    field.value = sketchLabel(item.record)
    field.maxLength = 120
    label.hidden = true
    item.node.append(field)
    naming = field
    let cancelled = false
    field.addEventListener('keydown', event => {
      if (event.isComposing) return
      if (event.key !== 'Escape' && event.key !== 'Enter') return
      event.preventDefault()
      event.stopPropagation()
      cancelled = event.key === 'Escape'
      field.blur()
      item.node.focus({ preventScroll: true })
    })
    field.addEventListener('blur', () => {
      naming = null
      label.hidden = false
      field.remove()
      if (!cancelled) saveName(item, field.value)
    }, { once: true })
    field.focus({ preventScroll: true })
    field.select()
  }

  function openOutline(id, { extend } = {}) {
    editing?.blur()
    naming?.blur()
    const item = objects.get(id)
    if (!item || item.pending || !select(item, extend)) return null
    const { x, y, width, height } = item.node.getBoundingClientRect()
    return { x: x + width / 2, y: y + height / 2 }
  }

  dock.addEventListener('sketch-inspector-action', event => {
    if (!selected || event.target !== dock.firstElementChild) return
    const { key, action } = event.detail ?? {}
    if (key !== selected.surface.key) return
    if (action === 'rename') rename(selected)
    if (action === 'row' || action === 'column') makeStack(action)
    if (action === 'ungroup' && selected.record.kind === 'stack') ungroup(selected)
    if (action === 'undo-group' && grouping?.item === selected) ungroup(selected, true)
    if ((action === 'earlier' || action === 'later') && layout.reorder(selected, action === 'earlier' ? -1 : 1)) {
      background.refreshGeometry()
      refreshStructure()
      commit()
    }
    if (action === 'copy' && !selected.pending) {
      const url = new URL(location.href)
      const hash = new URLSearchParams(url.hash.slice(1))
      hash.set('view', 'canvas')
      hash.set('sketch', selected.record.id)
      url.hash = hash
      void navigator.clipboard.writeText(url.href).catch(() => announce('Could not copy the sketch link.'))
    }
  }, true)

  function markHover(item, fromLayer = false) {
    if (hovered === item) return
    hovered?.node.removeAttribute('data-sketch-hover')
    hovered = item
    hovered?.node.setAttribute('data-sketch-hover', '')
    if (!fromLayer) onHover(hovered?.surface.key)
  }

  function canvasHit(event) {
    if (event.target.closest('[data-sketch-handle]')) return selected
    const hit = objects.get(event.target.closest('[data-sketch-id]')?.dataset.sketchId)
    if (!hit || event.metaKey || event.ctrlKey || event.target.closest('.sketch-region-label')) return hit
    return frameSelection(hit, selected, regionHierarchy().parents)
  }

  function updateHover(event) {
    if (tool || gesture || event.pointerType === 'touch' || !document.body.matches('[data-expanded]:not([data-variant-review])')) return
    cursor = event
    markHover(canvasHit(event))
  }

  function setTool(next) {
    tool = next
    markHover(undefined)
    if (tool) viewport.dataset.sketchTool = tool
    else delete viewport.dataset.sketchTool
    toolbar.setActive(tool)
    onToolChange?.(tool)
  }

  function pointer(event) {
    suppressClick = false
    if (gesture || event.button !== 0 || !document.body.matches('[data-expanded]:not([data-variant-review])') ||
        event.target.closest('#workspace-toolbar, #sketch-toolbar, #localhost-inspector-dock, #variant-properties, #sketch-save, .variant-section-focus, .variant-focus-bar, .vr-lens-pill, .vr-feedback-rail, .vr-reaction-strip, .vr-comment-box, .vr-page-comment-badge, .canvas-mark-host .variant-review-box, .canvas-mark-host .vr-pin-mark, .canvas-mark-host .vr-vector-mark, .canvas-mark-host .vr-vector-tag, .canvas-mark-host .vr-text-mark, textarea, input')) return
    if (tool && onScreenToolPointerDown?.(tool, event)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    // Comment only attaches to a screen; it never draws a free canvas sketch.
    // Guardrail: see docs/decisions/comment-vs-design-tools.md
    if (tool === 'comment') return
    const hit = tool ? undefined : canvasHit(event)
    if ((event.metaKey || event.ctrlKey) && !hit) return
    const inspect = !tool && event.metaKey && !event.shiftKey && !event.altKey
    const stack = hit && layout.parent(hit)
    const item = !tool && !inspect && !event.shiftKey && picked.size > 1 && picked.has(stack) ? stack : hit
    const blankFrame = item?.record.kind === 'frame' && event.target.matches('.sketch-frame')
    if (!tool && (!item || blankFrame)) {
      if (!objects.size || event.pointerType === 'touch' || event.altKey ||
          (!blankFrame && event.target !== viewport && event.target.id !== 'map')) return
      gesture = { id: event.pointerId, isMarquee: true, clientX: event.clientX, clientY: event.clientY,
        extend: event.shiftKey, frame: blankFrame ? item : undefined, inspect }
      viewport.setPointerCapture(event.pointerId)
      return
    }
    event.preventDefault()
    event.stopPropagation()
    editing?.blur()
    const handle = !tool && event.target.closest('[data-sketch-handle]')?.dataset.sketchHandle
    if (!tool && event.shiftKey && !handle) {
      select(item, true)
      return
    }
    const view = getCamera()
    const box = viewport.getBoundingClientRect()
    const x = Math.round((event.clientX - box.left - view.x) / view.scale)
    const y = Math.round((event.clientY - box.top - view.y) / view.scale)
    const creating = Boolean(tool)
    let nextRecord = null
    if (creating) {
      nextRecord = createRecord(tool, x, y)
      const filterKey = getActiveFilter?.() ?? activeFilter
      if (filterKey) {
        nextRecord.sectionKey = filterKey
        const callsign = getNextCallsign?.()
        if (callsign) nextRecord.callsign = callsign
      }
    }
    const target = creating ? add(nextRecord, true) : item
    if (!picked.has(target) && !select(target)) { if (creating) remove(target); return }
    if (creating) {
      target.node.setAttribute('data-drawing', '')
      target.node.setAttribute('data-awaiting-drag', '')
      selection.setAttribute('data-drawing', '')
      selection.setAttribute('data-awaiting-drag', '')
    }
    target.node.focus({ preventScroll: true })
    markHover(undefined)
    gesture = { id: event.pointerId, item: target, creating, scale: view.scale, clientX: event.clientX, clientY: event.clientY,
      moved: false, handle, inspect, duplicateRequested: !creating && !handle && event.altKey,
      bounds: handle ? objectBounds(target.record, target.node) : null,
    }
    if (handle) viewport.dataset.sketchDrag = handle
    if (creating || handle) viewport.setPointerCapture(event.pointerId)
  }

  function move(event) {
    if (gesture?.id !== event.pointerId) {
      updateHover(event)
      return
    }
    gesture.pointer = event
    const { item, creating, handle, bounds, clientX, clientY, scale, isMarquee, extend } = gesture
    if (!gesture.moved && Math.hypot(event.clientX - clientX, event.clientY - clientY) < 3) return
    if (isMarquee) {
      gesture.moved = true
      marquee.update(clientX, clientY, event.clientX, event.clientY, extend)
      return
    }
    const dx = Math.round((event.clientX - clientX) / scale)
    const dy = Math.round((event.clientY - clientY) / scale)
    if (creating || handle) {
      gesture.moved = true
      item.node.removeAttribute('data-awaiting-drag')
      selection.removeAttribute('data-awaiting-drag')
      const geometry = creating ? drawGeometry(item.record, dx, dy, event)
        : resizeGeometry(item.record, bounds, handle, dx, dy, event)
      item.preview = { ...item.record, ...geometry }
      render(item, item.preview)
    } else {
      const duplicate = gesture.duplicateRequested || event.altKey
      if (!gesture.movement) {
        if (layout.parent(item) && !duplicate) return
        gesture.movement = createSketchMove(picked, { regionHierarchy, layout, objects, add, getNextCallsign })
        if (event.type === 'pointermove') viewport.setPointerCapture(event.pointerId)
      }
      gesture.moved = true
      viewport.dataset.sketchDrag = gesture.movement.update(dx, dy, duplicate) ? 'copy' : 'move'
      const box = picked.size > 1 ? selectionBounds : selection
      box.style.transform = `translate(${dx}px, ${dy}px)`
    }
  }
  // The board moved its screens: sketches near a screen move with it. A drag in progress waits.
  function followScreens() {
    if (gesture) { followAfterGesture = true; return }
    followAfterGesture = false
    const moved = anchors.follow(objects.values())
    if (!moved.length) return
    hierarchy = undefined
    for (const item of moved) render(item)
    if (picked.size > 1) showSelectionBounds(selectionBounds, layer, picked)
  }

  function finish(cancelled) {
    if (!gesture) return
    const { id, item, creating, moved, isMarquee, extend, movement, frame, inspect } = gesture
    gesture = null
    if (followAfterGesture) queueMicrotask(() => { if (!gesture && followAfterGesture) followScreens() })
    delete viewport.dataset.sketchDrag
    if (viewport.hasPointerCapture(id)) viewport.releasePointerCapture(id)
    if (isMarquee) {
      const hits = marquee.finish()
      suppressClick = moved || Boolean(frame)
      if (moved && !cancelled) selectMarquee(hits, extend)
      else if (frame && !cancelled) {
        if (inspect) inspectSketch(frame)
        else if (select(frame, extend)) frame.node.focus({ preventScroll: true })
      }
      return
    }
    suppressClick = creating || moved
    if (inspect && !moved && !cancelled) {
      suppressClick = true
      inspectSketch(item)
      return
    }
    if (movement) {
      selection.style.transform = selectionBounds.style.transform = ''
      if (cancelled) {
        for (const copy of movement.cancel()) forget(copy)
        return
      }
      const copies = movement.commit()
      placeObjects(copies ?? picked)
      for (const target of copies ?? picked) if (target.record.kind === 'section') captureSection(target)
      if (copies) {
        selectObjects(copies)
        selected.node.focus({ preventScroll: true })
      } else if (picked.size > 1) showSelectionBounds(selectionBounds, layer, picked)
      refreshStructure()
      commit()
      return
    }
    if (creating) {
      item.node.removeAttribute('data-drawing')
      item.node.removeAttribute('data-awaiting-drag')
      selection.removeAttribute('data-drawing')
      selection.removeAttribute('data-awaiting-drag')
      setTool(null)
    }
    if (cancelled) {
      if (creating) remove(item)
      else render(item)
    } else if (creating || moved) {
      if (item.preview) Object.assign(item.record, item.preview)
      if (creating && item.record.kind === 'text') {
        const { x, y, width } = item.record
        if (width === undefined) item.record.parentId = regionHierarchy().regionAt(x, y)?.record.id ?? null
        else placeObjects(new Set([item]))
        edit(item, true)
      } else {
        item.pending = false
        item.node.removeAttribute('data-draft')
        if (creating) placeObjects(new Set([item]), { capture: true })
        else if (item.record.kind === 'section') captureSection(item)
        refreshStructure()
        commit()
      }
    }
    delete item.preview
  }
  window.addEventListener('click', event => {
    if (!suppressClick) return
    suppressClick = false
    if (!viewport.contains(event.target) || event.target.closest('#workspace-toolbar, #sketch-toolbar, #localhost-inspector-dock, #sketch-save')) return
    event.preventDefault()
    event.stopPropagation()
  }, true)
  viewport.addEventListener('pointerdown', pointer)
  viewport.addEventListener('pointermove', move)
  viewport.addEventListener('pointerleave', () => {
    cursor = undefined
    markHover(undefined)
  })
  viewport.addEventListener('pointerup', event => {
    if (event.pointerId !== gesture?.id) return
    move(event)
    finish(false)
  })
  viewport.addEventListener('lostpointercapture', event => { if (event.pointerId === gesture?.id) finish(true) })
  viewport.addEventListener('pointercancel', event => { if (event.pointerId === gesture?.id) finish(true) })
  viewport.addEventListener('dblclick', event => {
    if (!document.body.matches('[data-expanded]:not([data-variant-review])') || tool || gesture || event.metaKey ||
        event.target.closest('input, textarea, #workspace-toolbar, #sketch-toolbar, #localhost-inspector-dock, #variant-properties, #sketch-save, .variant-focus-bar, .vr-lens-pill, .vr-feedback-rail')) return
    const item = objects.get(event.target.closest('[data-sketch-id]')?.dataset.sketchId)
    if (item) {
      const child = childUnder(item, selected, regionHierarchy().parents)
      if (event.target.closest('.sketch-region-label')) rename(item)
      else if (child) {
        select(child)
        child.node.focus({ preventScroll: true })
      } else if (item.record.kind === 'text') edit(item)
      return
    }
    if (event.target.closest('.flow-frame, .linked-frame, .variant-section-surface, iframe, button')) return
    const view = getCamera()
    const box = viewport.getBoundingClientRect()
    const region = regionHierarchy().regionAt((event.clientX - box.left - view.x) / view.scale,
      (event.clientY - box.top - view.y) / view.scale)
    if (region) rename(region)
  })
  function updateModifiers(event) {
    const { key, shiftKey, altKey, metaKey, ctrlKey } = event
    const pointer = gesture?.pointer
    if (pointer && (gesture.creating || gesture.handle) && (key === 'Shift' || key === 'Alt')) {
      const { pointerId, clientX, clientY } = pointer
      move({ pointerId, clientX, clientY, shiftKey, altKey })
    } else if (cursor && (key === 'Meta' || key === 'Control')) {
      updateHover({ target: cursor.target, metaKey, ctrlKey })
    }
  }
  window.addEventListener('keyup', updateModifiers, true)
  window.addEventListener('blur', () => {
    cursor = undefined
    markHover(undefined)
    finish(true)
  })
  window.addEventListener('keydown', event => {
    if (!document.body.matches('[data-expanded]:not([data-variant-review])') || isSketchShortcutExcluded(event)) return
    if (event.key === 'Escape' && !toolbar.menuOpen && (gesture || tool)) {
      event.preventDefault()
      finish(true)
      setTool(null)
      return
    }
    updateModifiers(event)
    if (gesture || toolbar.menuOpen) return
    if (picked.size && !event.metaKey && !event.ctrlKey && !event.altKey && (event.key === 'Delete' || event.key === 'Backspace')) {
      event.preventDefault()
      event.stopPropagation()
      deleteSelection()
      return
    }
    if (event.key.toLowerCase() === 'a' && event.shiftKey && !event.metaKey && !event.altKey && !event.ctrlKey && picked.size > 1) {
      event.preventDefault()
      makeStack('column')
      return
    }
    if (undoRoute.isUndoKey(event) && !event.repeat) {
      event.preventDefault()
      if (!undoRoute.routeToApp()) undoSketch()
    }
  }, true)
  let lastPointer = null
  viewport.addEventListener('pointermove', event => {
    if (event.pointerType !== 'touch') lastPointer = { clientX: event.clientX, clientY: event.clientY }
  }, { passive: true })

  function decodePastedImage(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file)
      const img = new Image()
      img.onload = async () => {
        const width = img.naturalWidth || 320
        const height = img.naturalHeight || 240
        try {
          let blob = file
          let type = file.type?.toLowerCase() || ''
          if (!/^image\/(png|jpeg|webp|gif)$/.test(type)) {
            const offscreen = document.createElement('canvas')
            offscreen.width = width
            offscreen.height = height
            offscreen.getContext('2d')?.drawImage(img, 0, 0)
            blob = await new Promise((done, fail) => offscreen.toBlob(b => b ? done(b) : fail(Error('Could not encode image.')), 'image/png'))
            type = 'image/png'
          }
          resolve({ width, height, blob, type })
        } catch (error) { reject(error) }
        finally { URL.revokeObjectURL(url) }
      }
      img.onerror = () => { URL.revokeObjectURL(url); reject(Error('Could not read pasted image.')) }
      img.src = url
    })
  }
  const isTextInputEvent = event => event.composedPath().some(node => node.isContentEditable ||
    node.matches?.('input, textarea, select, [role="textbox"]'))
  const pasteCatcher = document.createElement('div')
  pasteCatcher.contentEditable = 'true'
  pasteCatcher.tabIndex = -1
  pasteCatcher.setAttribute('aria-hidden', 'true')
  pasteCatcher.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;overflow:hidden'
  document.body.append(pasteCatcher)

  async function pasteImageFile(file) {
    if (!file) return
    const view = getCamera()
    const box = viewport.getBoundingClientRect()
    const pt = lastPointer ?? cursor
    const x = ((pt?.clientX ?? box.left + box.width / 2) - box.left - view.x) / view.scale
    const y = ((pt?.clientY ?? box.top + box.height / 2) - box.top - view.y) / view.scale
    const filterKey = getActiveFilter?.() ?? activeFilter
    const priorSelection = selected
    try {
      const decoded = await decodePastedImage(file)
      const scale = Math.min(1, 640 / Math.max(decoded.width, decoded.height))
      const width = Math.max(24, Math.round(decoded.width * scale))
      const height = Math.max(24, Math.round(decoded.height * scale))
      const record = {
        id: crypto.randomUUID(), kind: 'image', x: Math.round(x - width / 2), y: Math.round(y - height / 2),
        width, height, radius: 0, stroke: '#23252D', weight: 0, parentId: null,
        paint: { color: '#FFFFFF', opacity: 0, visible: false },
      }
      if (filterKey) {
        record.sectionKey = filterKey
        const callsign = getNextCallsign?.()
        if (callsign) record.callsign = callsign
      }
      const localSrc = URL.createObjectURL(decoded.blob)
      const item = add(record, true)
      item.localSrc = localSrc
      item.node.inert = true
      syncPhotos([item])
      const thumbnail = makeThumbnail(decoded).catch(() => null)
      const discardDraft = () => {
        objects.delete(record.id)
        item.node.remove()
        delete item.localSrc
        URL.revokeObjectURL(localSrc)
        refreshStructure()
      }
      async function upload() {
        try {
          const response = await fetch('./sketch-assets', { method: 'POST', headers: { 'content-type': decoded.type }, body: decoded.blob })
          if (!response.ok) {
            const detail = await response.json().catch(() => null)
            const err = Error(detail?.error || 'Could not upload pasted image.')
            err.permanent = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429
            throw err
          }
          const { asset } = await response.json()
          if (typeof asset !== 'string' || !asset) throw Error('Missing uploaded image.')
          record.asset = asset
        } catch (error) {
          if (error?.permanent) {
            discardDraft()
            announce(error.message || 'Could not upload pasted image.')
            return
          }
          failedUploads.set(upload, discardDraft)
          updateNotice()
          return
        }
        record.parentId = regionHierarchy().regionAt(x, y, filterKey)?.record.id ?? null
        item.pending = false
        item.node.inert = false
        item.node.removeAttribute('data-draft')
        refreshStructure()
        if (!item.node.hidden && !gesture && !tool && selected === priorSelection &&
            document.body.matches('[data-expanded]:not([data-variant-review])') && select(item)) {
          item.node.focus({ preventScroll: true })
        }
        commit()
        // The original is durable. Thumbnail failure only changes what the mip URL serves.
        try {
          const mip = await thumbnail
          if (mip) await fetch('./sketch-assets?mipFor=' + record.asset, { method: 'POST', body: mip })
        } catch { /* The server falls back to the original. */ }
        finally {
          delete item.localSrc
          if (item.node.isConnected) syncPhotos([item])
          URL.revokeObjectURL(localSrc)
        }
      }
      await upload()
    } catch (error) {
      announce(error.message || 'Could not paste image onto the canvas.')
    }
  }
  async function handlePaste(event) {
    const fromCatcher = event.target instanceof Node && pasteCatcher.contains(event.target)
    if (fromCatcher) {
      event.preventDefault()
      pasteCatcher.replaceChildren()
    }
    if (!document.body.matches('[data-expanded]:not([data-variant-review])')) return
    if (!fromCatcher && isTextInputEvent(event)) return
    const items = Array.from(event.clipboardData?.items ?? [])
    const imageItem = items.find(item => item.kind === 'file' && item.type.startsWith('image/'))
    const file = imageItem?.getAsFile() ?? Array.from(event.clipboardData?.files ?? [])
      .find(f => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|tiff?|avif)$/i.test(f.name || ''))
    if (!file) return
    event.preventDefault()
    event.stopPropagation()
    await pasteImageFile(file)
  }
  window.addEventListener('paste', handlePaste, true)
  function armPasteCatcher(event) {
    if (!document.body.matches('[data-expanded]:not([data-variant-review])') || isTextInputEvent(event)) return
    if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'v') return
    const prior = document.activeElement
    pasteCatcher.replaceChildren()
    pasteCatcher.focus({ preventScroll: true })
    setTimeout(() => {
      pasteCatcher.replaceChildren()
      if (document.activeElement === pasteCatcher && prior instanceof HTMLElement && prior.isConnected) {
        prior.focus({ preventScroll: true })
      }
    }, 80)
  }
  window.addEventListener('keydown', armPasteCatcher, true)
  layer.addEventListener('focusin', event => {
    const item = objects.get(event.target.dataset.sketchId)
    if (item && !picked.has(item)) select(item)
  })
  layer.addEventListener('keydown', event => {
    if (event.target !== selected?.node) return
    if (event.key === 'F2' && namedSketch(selected.record.kind)) {
      event.preventDefault()
      rename(selected)
    } else if (event.key === 'Enter') {
      const { parents, children } = regionHierarchy()
      const relative = event.shiftKey ? layout.parent(selected) ?? parents.get(selected)
        : children.get(selected)?.at(-1) ?? objects.get(selected.record.children?.at(-1))
      if (relative) {
        event.preventDefault()
        select(relative)
        relative.node.focus({ preventScroll: true })
      } else if (!event.shiftKey && selected.record.kind === 'text') {
        event.preventDefault()
        edit(selected)
      }
    }
  })

  const ready = (sketchesPromise ?? fetch(endpoint)).then(async response => {
    if (!response.ok) throw Error()
    const document = await response.json()
    revision = document.revision
    const loaded = document.objects.map(record => add(record))
    for (const item of objects.values()) if (item.record.kind === 'stack') layout.mount(item)
    for (const item of loaded) if (anchors.fromSaved(item)) render(item)
    const { parents } = regionHierarchy()
    for (const item of selectableObjects()) {
      if (item.record.parentId === undefined) item.record.parentId = parents.get(item)?.record.id ?? null
    }
    toolbar.show()
    refreshStructure()
    history.reset(snapshot())
  }).catch(() => announce('Could not load the canvas sketch. Reload to try again.'))

  return {
    clearSelection,
    setTool,
    setAnnotationsVisible: visible => toolbar.setAnnotationsVisible(visible),
    get activeTool() { return tool },
    get hasSelection() { return picked.size > 0 },
    setFilter(sectionKey) {
      const next = sectionKey ?? null
      if (next === activeFilter) return
      activeFilter = next
      refreshStructure()
    },
    callsigns() {
      return [...objects.values()].filter(item => !item.pending && item.record.callsign).map(item => item.record.callsign)
    },
    forSection(sectionKey) {
      if (!sectionKey) return []
      return [...objects.values()]
        .filter(item => !item.pending && item.record.sectionKey === sectionKey && !layout.parent(item))
        .map(({ record }) => ({
          id: record.id, callsign: record.callsign ?? null, kind: record.kind,
          label: sketchLabel(record), text: record.kind === 'text' ? record.text : '',
        }))
    },
    pasteImage: handlePaste,
    armPaste: armPasteCatcher,
    setPointer(clientX, clientY) { lastPointer = { clientX, clientY } },
    ready,
    openOutline,
    hoverOutline(id) {
      if (!tool && !gesture) markHover(objects.get(id), true)
    },
    renameOutline(id, name) { saveName(objects.get(id), name) },
    outline(filterKey = activeFilter) {
      if (!filterKey && outlineRows) return outlineRows
      const { roots, children } = regionHierarchy()
      function row(item) {
        const { record } = item
        const members = record.children ? record.children.map(id => objects.get(id)) : children.get(item) ?? []
        const base = sketchLabel(record)
        const label = record.callsign && base !== record.callsign ? `${record.callsign} · ${base}` : base
        return { key: 'sketch:' + record.id, label, kind: record.kind,
          rename: namedSketch(record.kind), children: members.map(row) }
      }
      const matching = filterKey ? roots.filter(item => item.record.sectionKey === filterKey) : roots
      const rows = matching.map(row)
      if (!filterKey) outlineRows = rows
      return rows
    },
    get primaryKey() { return selected?.pending ? undefined : selected?.surface.key },
    get selectedKeys() { return new Set([...picked].map(item => item.surface.key)) },
    project(view) {
      if (!objects.size) return
      projectLayer(view, false)
      if (map?.hasAttribute('data-gesturing')) return
      // Preset changes are discrete and their hit targets must resize immediately.
      if (map) syncScale(view.scale)
      scheduleSettle(view.scale)
    },
    get dragging() { return Boolean(gesture) },
    followScreens,
    leave() {
      editing?.blur()
      naming?.blur()
      finish(true)
      setTool(null)
      toolbar.close()
      if (selected) background.select(null)
      clearSelection()
    },
    bounds: () => [...objects.values()].filter(item => !layout.parent(item)).map(({ node, record }) => {
      const bounds = objectBounds(record, node)
      const labelHeight = namedSketch(record.kind) && !node.hasAttribute('data-nested-frame')
        ? node.firstElementChild.offsetHeight + 5 / selectionScale : 0
      return { ...bounds, y: bounds.y - labelHeight, labelHeight }
    }),
  }
}
