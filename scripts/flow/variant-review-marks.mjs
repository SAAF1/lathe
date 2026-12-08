// biome-ignore-all lint/style/noExcessiveLinesPerFile: Drawing, draft ownership and observer cleanup share one overlay lifecycle.
import { formatSpokenRef } from './mark-callsigns.mjs'

export const REACTION_GLYPHS = { up: '👍', down: '👎', heart: '❤️' }
export const REACTION_LABELS = { up: 'Thumbs up', down: 'Thumbs down', heart: 'Love' }
export const CORE_REACTIONS = ['up', 'down', 'heart']
const MIN_BOX = 0.02
const MIN_SEGMENT = 0.025
const SVG_NS = 'http://www.w3.org/2000/svg'
const round4 = n => Math.round(n * 10000) / 10000

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
  return node
}

function computeImageRect(cw, ch, img) {
  const nw = img?.naturalWidth || 0, nh = img?.naturalHeight || 0
  if (!cw || !ch || !nw || !nh) return { left: 0, top: 0, width: cw, height: ch }
  const scale = Math.min(cw / nw, ch / nh), width = nw * scale, height = nh * scale
  return { left: (cw - width) / 2, top: (ch - height) / 2, width, height }
}

function arrowHeadPoints(x1, y1, x2, y2, size = 9) {
  const angle = Math.atan2(y2 - y1, x2 - x1), a1 = angle - Math.PI / 6, a2 = angle + Math.PI / 6
  return `${x2},${y2} ${x2 - size * Math.cos(a1)},${y2 - size * Math.sin(a1)} ${x2 - size * Math.cos(a2)},${y2 - size * Math.sin(a2)}`
}

export function createMarkOverlay(preview, variantId, {
  editable, variantLabel = '', getMarks, getNextCallsign, getActiveTool, getActiveMarkId,
  onSelectMark, onHoverMark, onSaveMark, onUpdateMark, onDeleteMark, onError,
}) {
  const ui = window.LocalhostInspector
  const layer = ui.element('div', 'variant-review-marks')
  preview.append(layer)

  let layerSize = { width: 0, height: 0 }
  let drag = null, draftEl = null, draftSvg = null, textDraft = null

  const img = preview.getElementsByTagName('img')[0]
  let observer

  function measureBounds() {
    const box = computeImageRect(preview.clientWidth, preview.clientHeight, img?.parentNode === preview ? img : null)
    Object.assign(layer.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` })
    const changed = Math.abs(box.width - layerSize.width) > 0.5 || Math.abs(box.height - layerSize.height) > 0.5
    layerSize = { width: box.width, height: box.height }
    return changed
  }

  function syncBounds() {
    if (preview.isConnected && getMarks().length && measureBounds()) render()
  }

  img?.addEventListener('load', syncBounds)

  function clearDraft() {
    drag = null; draftEl?.remove(); draftEl = null; draftSvg?.remove(); draftSvg = null; textDraft?.remove(); textDraft = null
  }

  function styleRect(node, [x, y, w, h]) {
    Object.assign(node.style, {
      left: `${(x * 100).toFixed(2)}%`, top: `${(y * 100).toFixed(2)}%`,
      width: `${(w * 100).toFixed(2)}%`, height: `${(h * 100).toFixed(2)}%`,
    })
  }

  function bindMarkEvents(node, markId) {
    node.addEventListener('pointerenter', () => onHoverMark(variantId, markId))
    node.addEventListener('pointerleave', () => onHoverMark(variantId, null))
    node.addEventListener('click', event => { event.stopPropagation(); onSelectMark(variantId, markId) })
  }

  function buildReactionStrip(mark) {
    const strip = ui.element('div', 'vr-reaction-strip')
    strip.setAttribute('role', 'group')
    strip.setAttribute('aria-label', mark.callsign ? `Reactions for ${mark.callsign}` : 'Mark reactions')
    if (mark.callsign) {
      const nameTag = ui.element('span', 'vr-strip-callsign', mark.callsign)
      nameTag.title = mark.spokenRef || formatSpokenRef(variantLabel, mark.callsign)
      strip.append(nameTag, ui.element('span', 'vr-react-sep'))
    }
    for (const key of CORE_REACTIONS) {
      const btn = ui.element('button', 'vr-react-emoji-btn')
      btn.type = 'button'; btn.setAttribute('aria-label', REACTION_LABELS[key]); btn.setAttribute('aria-pressed', String(mark.reaction === key))
      btn.append(ui.element('span', 'vr-emoji', REACTION_GLYPHS[key]))
      btn.addEventListener('click', event => {
        event.stopPropagation()
        void Promise.resolve(onUpdateMark(variantId, mark.id, { reaction: mark.reaction === key ? null : key })).catch(err => onError?.(err.message))
      })
      strip.append(btn)
    }
    strip.append(ui.element('span', 'vr-react-sep'))
    const delBtn = ui.element('button', 'vr-react-del-btn')
    delBtn.type = 'button'; delBtn.setAttribute('aria-label', 'Delete mark')
    delBtn.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7m0-7-7 7"/></svg>'
    delBtn.addEventListener('click', event => {
      event.stopPropagation()
      void Promise.resolve(onDeleteMark(variantId, mark.id)).catch(err => onError?.(err.message))
    })
    strip.append(delBtn)
    strip.addEventListener('pointerdown', event => event.stopPropagation())

    const [x, y, w, h] = mark.rect
    const anchorBottom = mark.shape === 'text' ? Math.min(y + 0.08, 0.96) : y + h
    strip.style.left = `${Math.min(Math.max((x + w / 2) * 100, 18), 82).toFixed(1)}%`
    strip.style.transform = 'translateX(-50%)'
    if (anchorBottom > 0.78) strip.style.bottom = `${((1 - y) * 100 + 3).toFixed(1)}%`
    else strip.style.top = `${(anchorBottom * 100 + 3).toFixed(1)}%`
    return strip
  }

  function renderVectorMarks(vectorMarks, activeId) {
    if (!vectorMarks.length) return null
    const w = layerSize.width || layer.clientWidth || 100
    const h = layerSize.height || layer.clientHeight || 100
    const svg = svgEl('svg', { class: 'vr-vector-layer', viewBox: `0 0 ${w} ${h}` })
    for (const mark of vectorMarks) {
      const [x1, y1, x2, y2] = mark.points
      const px1 = x1 * w, py1 = y1 * h, px2 = x2 * w, py2 = y2 * h
      const group = svgEl('g', { class: 'vr-vector-mark', 'data-mark-id': mark.id })
      if (activeId === mark.id) group.setAttribute('data-active', 'true')
      group.append(
        svgEl('line', { class: 'vr-vector-hit', x1: px1, y1: py1, x2: px2, y2: py2 }),
        svgEl('line', { class: 'vr-vector-stroke', x1: px1, y1: py1, x2: px2, y2: py2 }),
      )
      if (mark.shape === 'arrow') group.append(svgEl('polygon', { class: 'vr-vector-head', points: arrowHeadPoints(px1, py1, px2, py2) }))
      if (activeId === mark.id) {
        group.append(svgEl('circle', { class: 'vr-vector-dot', cx: px1, cy: py1, r: 3.5 }), svgEl('circle', { class: 'vr-vector-dot', cx: px2, cy: py2, r: 3.5 }))
      }
      bindMarkEvents(group, mark.id)
      svg.append(group)
    }
    return svg
  }

  function render() {
    const activeId = getActiveMarkId()
    const marks = getMarks().filter(mark => mark.rect && !mark.snapshotStale)
    if (marks.length && preview.isConnected) {
      if (!observer && typeof ResizeObserver === 'function') {
        observer = new ResizeObserver(syncBounds)
        observer.observe(preview)
        measureBounds()
      } else if (!observer) measureBounds()
    } else if (observer) {
      observer.disconnect()
      observer = null
    }
    const nodes = [], vectorMarks = []
    let activeMark = null

    for (const mark of marks) {
      const isVector = (mark.shape === 'arrow' || mark.shape === 'line') && Array.isArray(mark.points)
      const isActive = activeId === mark.id
      if (isActive) activeMark = mark
      const spoken = mark.spokenRef || (mark.callsign ? formatSpokenRef(variantLabel, mark.callsign) : '')
      const prefix = mark.reaction ? (REACTION_LABELS[mark.reaction] ?? 'Mark') : (mark.shape === 'arrow' ? 'Arrow' : mark.shape === 'line' ? 'Line' : mark.shape === 'text' ? 'Note' : 'Mark')
      const desc = `${prefix}${spoken ? ` (${spoken})` : ''}${mark.note ? `: ${mark.note}` : ''}`

      if (isVector) {
        vectorMarks.push(mark)
        if (!isActive || !editable) {
          const tag = ui.element('button', 'variant-review-mark-tag vr-vector-tag', mark.callsign || 'Mark')
          tag.type = 'button'; tag.dataset.markId = mark.id
          if (isActive) tag.dataset.active = 'true'
          tag.setAttribute('aria-label', desc); tag.title = desc
          tag.style.left = `${(mark.points[0] * 100).toFixed(2)}%`; tag.style.top = `${(mark.points[1] * 100).toFixed(2)}%`
          bindMarkEvents(tag, mark.id)
          nodes.push(tag)
        }
        continue
      }

      if (mark.shape === 'text') {
        const pin = ui.element('button', mark.rect[0] > 0.72 ? 'vr-text-mark is-right-aligned' : 'vr-text-mark')
        pin.type = 'button'; pin.dataset.markId = mark.id
        if (isActive) pin.dataset.active = 'true'
        pin.style.left = `${(mark.rect[0] * 100).toFixed(2)}%`; pin.style.top = `${(mark.rect[1] * 100).toFixed(2)}%`
        pin.setAttribute('aria-label', desc); pin.title = desc
        pin.append(ui.element('span', 'vr-text-mark-body', mark.note || mark.callsign || 'Note'))
        if (mark.callsign && (!isActive || !editable)) pin.append(ui.element('span', 'vr-text-mark-tag', mark.callsign))
        bindMarkEvents(pin, mark.id)
        nodes.push(pin)
        continue
      }

      const box = ui.element('button', 'variant-review-box')
      box.type = 'button'; box.dataset.markId = mark.id; box.dataset.kind = mark.kind
      if (isActive) box.dataset.active = 'true'
      styleRect(box, mark.rect); box.setAttribute('aria-label', desc); box.title = desc
      if (mark.callsign && (!isActive || !editable)) box.append(ui.element('span', 'variant-review-mark-tag', mark.callsign))
      if (isActive) for (const corner of ['tl', 'tr', 'bl', 'br']) box.append(ui.element('span', `variant-review-handle ${corner}`))
      bindMarkEvents(box, mark.id)
      nodes.push(box)
    }

    const svgNode = renderVectorMarks(vectorMarks, activeId)
    if (svgNode) nodes.unshift(svgNode)
    if (activeMark && editable) nodes.push(buildReactionStrip(activeMark))
    if (draftEl) nodes.push(draftEl)
    if (draftSvg) nodes.push(draftSvg)
    // Removing a focused note fires its blur-to-save handler, even if the same
    // input is immediately reinserted by a resize or a mark update.
    if (textDraft) {
      for (const child of [...layer.children]) if (child !== textDraft) child.remove()
      textDraft.before(...nodes)
    } else layer.replaceChildren(...nodes)
  }

  function normalizePoint(event) {
    const bounds = layer.getBoundingClientRect()
    if (!bounds.width || !bounds.height) return null
    return {
      x: Math.min(Math.max((event.clientX - bounds.left) / bounds.width, 0), 1),
      y: Math.min(Math.max((event.clientY - bounds.top) / bounds.height, 0), 1),
    }
  }

  function drawVectorDraft(shape, x1, y1, x2, y2) {
    const w = layerSize.width || layer.clientWidth || 100, h = layerSize.height || layer.clientHeight || 100
    if (!draftSvg) { draftSvg = svgEl('svg', { class: 'vr-vector-layer vr-vector-draft', viewBox: `0 0 ${w} ${h}` }); layer.append(draftSvg) }
    draftSvg.setAttribute('viewBox', `0 0 ${w} ${h}`)
    const px1 = x1 * w, py1 = y1 * h, px2 = x2 * w, py2 = y2 * h
    const children = [svgEl('line', { class: 'vr-vector-stroke', x1: px1, y1: py1, x2: px2, y2: py2 })]
    if (shape === 'arrow' && Math.hypot(px2 - px1, py2 - py1) > 6) {
      children.push(svgEl('polygon', { class: 'vr-vector-head', points: arrowHeadPoints(px1, py1, px2, py2) }))
    }
    draftSvg.replaceChildren(...children)
  }

  function openTextDraft(point) {
    const input = ui.element('input', point.x > 0.72 ? 'vr-text-input is-right-aligned' : 'vr-text-input')
    input.type = 'text'; input.placeholder = 'Add note…'; input.maxLength = 220
    input.setAttribute('aria-label', 'Text annotation')
    input.style.left = `${(point.x * 100).toFixed(2)}%`; input.style.top = `${(point.y * 100).toFixed(2)}%`
    let settled = false
    function finish(save) {
      if (settled) return
      settled = true
      const text = input.value.trim()
      if (textDraft === input) textDraft = null
      input.remove()
      if (!save || !text) return
      const callsign = getNextCallsign?.() ?? undefined
      const payload = { shape: 'text', rect: [Math.min(point.x, 0.98), Math.min(point.y, 0.98), 0.02, 0.02].map(round4), note: text, ...(callsign ? { callsign } : {}) }
      void Promise.resolve(onSaveMark(variantId, payload)).catch(err => onError?.(err.message))
    }
    input.addEventListener('pointerdown', event => event.stopPropagation())
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true) }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false) }
    })
    input.addEventListener('blur', () => finish(true))
    textDraft = input; layer.append(input); input.focus()
  }

  function beginDrag(event, { tool: toolOverride = null, capture = true } = {}) {
    const tool = editable ? (toolOverride ?? getActiveTool()) : null
    if (!tool || event.button !== 0) return false
    if (event.target?.closest?.('.vr-reaction-strip, .variant-review-box, .vr-vector-mark, .vr-vector-tag, .vr-text-mark, .vr-text-input')) return false
    if (getMarks().length) {
      measureBounds()
    } else {
      // The first gesture needs image geometry before any mark is observed.
      // Percentages stay correct under the canvas transform.
      const bounds = preview.getBoundingClientRect()
      if (!bounds.width || !bounds.height) return false
      const box = computeImageRect(bounds.width, bounds.height, img?.parentNode === preview ? img : null)
      Object.assign(layer.style, { left: box.left / bounds.width * 100 + '%', top: box.top / bounds.height * 100 + '%',
        width: box.width / bounds.width * 100 + '%', height: box.height / bounds.height * 100 + '%' })
      layerSize = { width: box.width, height: box.height }
    }
    const point = normalizePoint(event)
    if (!point) return false
    event.preventDefault?.(); event.stopPropagation?.(); clearDraft()
    if (tool === 'text') { openTextDraft(point); return true }
    const shape = tool === 'arrow' ? 'arrow' : tool === 'line' ? 'line' : 'box'
    drag = { shape, start: point, current: point, pointerId: event.pointerId, captured: Boolean(capture) }
    if (shape === 'box') {
      draftEl = ui.element('div', 'variant-review-draft')
      for (const corner of ['tl', 'tr', 'bl', 'br']) draftEl.append(ui.element('span', `variant-review-handle ${corner}`))
      styleRect(draftEl, [point.x, point.y, 0, 0]); layer.append(draftEl)
    } else drawVectorDraft(shape, point.x, point.y, point.x, point.y)
    if (capture) preview.setPointerCapture?.(event.pointerId)
    return true
  }

  function moveDrag(event) {
    if (!drag) return
    const point = normalizePoint(event)
    if (!point) return
    drag.current = point
    if (drag.shape === 'box' && draftEl) {
      styleRect(draftEl, [Math.min(drag.start.x, point.x), Math.min(drag.start.y, point.y), Math.abs(point.x - drag.start.x), Math.abs(point.y - drag.start.y)])
    } else drawVectorDraft(drag.shape, drag.start.x, drag.start.y, point.x, point.y)
  }

  function cancelDrag() {
    if (!drag) return
    if (drag.captured && drag.pointerId !== undefined) preview.releasePointerCapture?.(drag.pointerId)
    clearDraft()
  }

  function finishDrag(event) {
    if (!drag) return
    if (drag.captured) preview.releasePointerCapture?.(event?.pointerId ?? drag.pointerId)
    const { shape, start, current } = drag
    clearDraft()
    const callsign = getNextCallsign?.() ?? undefined
    let payload = null
    if (shape === 'box') {
      const x = Math.min(start.x, current.x), y = Math.min(start.y, current.y)
      const w = Math.abs(current.x - start.x), h = Math.abs(current.y - start.y)
      if (w < MIN_BOX || h < MIN_BOX) return
      payload = { shape: 'box', rect: [x, y, Math.min(w, 1 - x), Math.min(h, 1 - y)].map(round4), ...(callsign ? { callsign } : {}) }
    } else {
      if (Math.hypot(current.x - start.x, current.y - start.y) < MIN_SEGMENT) return
      payload = { shape, points: [start.x, start.y, current.x, current.y].map(round4), ...(callsign ? { callsign } : {}) }
    }
    void Promise.resolve(onSaveMark(variantId, payload)).catch(err => onError?.(err.message))
  }

  const pointerDown = event => { beginDrag(event) }
  preview.addEventListener('pointerdown', pointerDown)
  preview.addEventListener('pointermove', moveDrag)
  preview.addEventListener('pointerup', finishDrag)
  preview.addEventListener('pointercancel', cancelDrag)

  return {
    render, syncBounds, beginDrag, moveDrag, finishDrag, cancelDrag,
    syncActive() { render() },
    syncHover(hoveredId) {
      for (const node of layer.querySelectorAll('[data-mark-id]')) {
        if (node.dataset.markId === hoveredId) node.dataset.hover = 'true'
        else delete node.dataset.hover
      }
    },
    clearDraft, hasDraft: () => Boolean(drag || textDraft),
    destroy() {
      observer?.disconnect()
      img?.removeEventListener('load', syncBounds)
      preview.removeEventListener('pointerdown', pointerDown)
      preview.removeEventListener('pointermove', moveDrag)
      preview.removeEventListener('pointerup', finishDrag)
      preview.removeEventListener('pointercancel', cancelDrag)
      layer.remove()
    },
  }
}
