// biome-ignore-all lint/style/noExcessiveLinesPerFile: Drawing, draft ownership and observer cleanup share one overlay lifecycle.
import { formatSpokenRef } from './mark-callsigns.mjs'
import { CORE_REACTIONS, REACTION_GLYPHS, REACTION_LABELS, createCommentBox } from './variant-review-comment-box.mjs'

export { CORE_REACTIONS, REACTION_GLYPHS, REACTION_LABELS }
const MIN_BOX = 0.02
// A Comment click saves a pin: a point stored as a rect smaller than any drawn box.
const PIN_SIZE = 0.01
const PENDING = Symbol('pending comment')
// Comment marks (C) open the 2-row comment box; drawn R/arrow/T marks keep the reaction strip.
// Guardrail: see docs/decisions/comment-vs-design-tools.md
export const isCommentMark = mark => mark?.shape === 'pin' || mark?.intent === 'comment'
// One unsent comment at a time across every overlay, so typed text is never silently dropped.
let draftOwner = null
// Unsent text typed into an existing mark's box survives clicking away, failed sends, and Grid redraws.
const unsentByMark = new Map()
const MIN_SEGMENT = 0.025
const SVG_NS = 'http://www.w3.org/2000/svg'
const round4 = n => Math.round(n * 10000) / 10000
// A mark drawn on an older photo stays visible (with its comments) and says so.
// Guardrail: see docs/decisions/gathered-live-screens.md
export const STALE_MARK_HINT = 'Photo changed — check this mark'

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
  onSelectMark, onHoverMark, onSaveMark, onUpdateMark, onDeleteMark, onComment, onError,
  onDraftSettled, onRecoverDraft, canAddMark = () => true,
}) {
  const ui = window.LocalhostInspector
  const layer = ui.element('div', 'variant-review-marks')
  preview.append(layer)

  let layerSize = { width: 0, height: 0 }
  let drag = null, draftEl = null, draftSvg = null, textDraft = null
  // commentDraft: an unsaved Comment mark ({ payload }); nothing is posted until a reaction or Enter.
  // commentUi: the one open comment box ({ key: 'draft' | markId, ctl }); collapsedId hides it after a send.
  let commentDraft = null, commentUi = null, collapsedId = null, saving = false, destroyed = false
  let api
  const textKey = markId => `${variantId}\0${markId}`
  const syncUnsent = (markId, raw) => {
    const trimmed = String(raw ?? '').trim()
    if (trimmed) unsentByMark.set(textKey(markId), raw)
    else unsentByMark.delete(textKey(markId))
  }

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

  function clearTransientDrag() {
    drag = null; draftEl?.remove(); draftEl = null; draftSvg?.remove(); draftSvg = null; textDraft?.remove(); textDraft = null
  }

  function clearDraft() {
    clearTransientDrag()
    const hadComment = Boolean(commentDraft)
    discardCommentDraft()
    if (hadComment && !destroyed) { render(); onDraftSettled?.() }
  }

  function closeCommentUi() {
    if (!commentUi) return
    if (commentUi.key !== 'draft') syncUnsent(commentUi.key, commentUi.ctl.input.value)
    commentUi.ctl.element.remove()
    commentUi = null
  }

  function onOutsidePointer(event) {
    if (!commentDraft || commentUi?.ctl.element.contains(event.target) || commentUi?.ctl.text) return
    discardCommentDraft()
    render()
    onDraftSettled?.()
  }

  // Removes the unsaved mark and its box. Makes no server request.
  function discardCommentDraft() {
    if (!commentDraft) return
    commentDraft = null
    if (commentUi?.key === 'draft') closeCommentUi()
    if (draftOwner === api) draftOwner = null
    document.removeEventListener('pointerdown', onOutsidePointer, true)
  }

  function openCommentDraft(payload, text = '', { focus = true } = {}) {
    if (destroyed) return
    if (draftOwner && draftOwner !== api) draftOwner.clearDraft()
    commentDraft = { payload }
    draftOwner = api
    document.addEventListener('pointerdown', onOutsidePointer, true)
    render()
    if (text) commentUi?.ctl.setText(text)
    if (focus) commentUi?.ctl.focus()
  }

  async function postComment(markId, text) {
    collapsedId = markId
    try {
      await onComment(variantId, { markId, body: text })
      unsentByMark.delete(textKey(markId))
      if (!destroyed) render()
    } catch (error) {
      unsentByMark.set(textKey(markId), text)
      collapsedId = null
      if (!destroyed) {
        render()
        commentUi?.ctl.setText(text)
      }
      onError?.(error.message)
    }
  }

  // Saves the draft as a real mark only now: on a reaction or on Enter.
  async function commitDraft({ reaction = null, text = '' }) {
    if (!commentDraft) return
    const { payload } = commentDraft
    if (text) collapsedId = PENDING
    discardCommentDraft()
    render()
    let markId
    saving = true
    try {
      markId = (await onSaveMark(variantId, { ...payload, ...(reaction ? { reaction } : {}) }))?.mark?.id
      if (text && markId) await postComment(markId, text)
      else if (reaction && markId && !destroyed) commentUi?.ctl.focus()
    } catch (error) {
      collapsedId = null
      if (destroyed) onRecoverDraft?.({ variantId, payload, text })
      else openCommentDraft(payload, text)
      onError?.(error.message)
    } finally {
      saving = false
      if (collapsedId === PENDING) collapsedId = null
      if (!commentDraft) onDraftSettled?.()
    }
  }

  function commentBoxFor(key) {
    if (commentUi?.key === key) return commentUi.ctl
    closeCommentUi()
    const draft = key === 'draft'
    const ctl = createCommentBox(ui, {
      onReact: reaction => {
        if (draft) { void commitDraft({ reaction, text: ctl.text }); return }
        const current = getMarks().find(item => item.id === key)
        if (!current) return
        void Promise.resolve(onUpdateMark(variantId, key, { reaction: current.reaction === reaction ? null : reaction }))
          .then(() => { if (!destroyed && commentUi?.key === key) ctl.focus() })
          .catch(err => onError?.(err.message))
      },
      onSubmit: text => {
        if (draft) { void commitDraft({ text }); return }
        unsentByMark.delete(textKey(key))
        ctl.setText('')
        void postComment(key, text)
      },
      onClose: () => {
        if (draft) { discardCommentDraft(); render(); onDraftSettled?.(); return }
        unsentByMark.delete(textKey(key))
        void Promise.resolve(onDeleteMark(variantId, key)).catch(err => onError?.(err.message))
      },
      onCancel: () => {
        if (draft) { discardCommentDraft(); render(); onDraftSettled?.(); return }
        collapsedId = key
        render()
      },
      onInput: value => {
        if (!draft) syncUnsent(key, value)
      },
    })
    if (!draft) {
      const saved = unsentByMark.get(textKey(key))
      if (saved) ctl.setText(saved)
    }
    commentUi = { key, ctl }
    return ctl
  }

  function styleRect(node, [x, y, w, h]) {
    Object.assign(node.style, {
      left: `${(x * 100).toFixed(2)}%`, top: `${(y * 100).toFixed(2)}%`,
      width: `${(w * 100).toFixed(2)}%`, height: `${(h * 100).toFixed(2)}%`,
    })
  }

  function bindMarkEvents(node, markId) {
    node.addEventListener('pointerenter', () => { if (!getActiveTool?.()) onHoverMark(variantId, markId) })
    node.addEventListener('pointerleave', () => onHoverMark(variantId, null))
    node.addEventListener('click', event => {
      if (getActiveTool?.()) return
      event.stopPropagation()
      // Clicking a collapsed comment tag opens its box again.
      const reopen = collapsedId === markId && getActiveMarkId() === markId
      if (collapsedId === markId) collapsedId = null
      onSelectMark(variantId, markId)
      if (reopen) render()
    })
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
      if (mark.snapshotStale === true) group.setAttribute('data-stale', 'true')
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
    const marks = getMarks().filter(mark => mark.rect)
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
      const boxOpen = isActive && editable && collapsedId !== mark.id && collapsedId !== PENDING
      const prefix = mark.reaction ? (REACTION_LABELS[mark.reaction] ?? 'Mark') : (isCommentMark(mark) ? 'Comment' : mark.shape === 'arrow' ? 'Arrow' : mark.shape === 'line' ? 'Line' : mark.shape === 'text' ? 'Note' : 'Mark')
      const stale = mark.snapshotStale === true
      const desc = `${prefix}${spoken ? ` (${spoken})` : ''}${mark.note ? `: ${mark.note}` : ''}${stale ? ` — ${STALE_MARK_HINT}` : ''}`

      if (isVector) {
        vectorMarks.push(mark)
        if (!isActive || !editable) {
          const tag = ui.element('button', 'variant-review-mark-tag vr-vector-tag', mark.callsign || 'Mark')
          tag.type = 'button'; tag.dataset.markId = mark.id
          if (isActive) tag.dataset.active = 'true'
          if (stale) tag.dataset.stale = 'true'
          tag.setAttribute('aria-label', desc); tag.title = desc
          tag.style.left = `${(mark.points[0] * 100).toFixed(2)}%`; tag.style.top = `${(mark.points[1] * 100).toFixed(2)}%`
          bindMarkEvents(tag, mark.id)
          nodes.push(tag)
        }
        continue
      }

      if (mark.shape === 'pin') {
        nodes.push(buildPin(mark, { isActive, stale, desc, showTag: !boxOpen }))
        continue
      }

      if (mark.shape === 'text') {
        const pin = ui.element('button', mark.rect[0] > 0.72 ? 'vr-text-mark is-right-aligned' : 'vr-text-mark')
        pin.type = 'button'; pin.dataset.markId = mark.id
        if (isActive) pin.dataset.active = 'true'
        if (stale) pin.dataset.stale = 'true'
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
      if (isCommentMark(mark)) box.dataset.comment = 'true'
      if (isActive) box.dataset.active = 'true'
      if (stale) box.dataset.stale = 'true'
      styleRect(box, mark.rect); box.setAttribute('aria-label', desc); box.title = desc
      if (mark.callsign && !boxOpen) box.append(ui.element('span', 'variant-review-mark-tag', mark.callsign))
      if (isActive) for (const corner of ['tl', 'tr', 'bl', 'br']) box.append(ui.element('span', `variant-review-handle ${corner}`))
      bindMarkEvents(box, mark.id)
      nodes.push(box)
    }

    const svgNode = renderVectorMarks(vectorMarks, activeId)
    if (svgNode) nodes.unshift(svgNode)
    // While any unsent comment is open, saved marks keep their tag so only one box shows.
    const openComment = activeMark && editable && isCommentMark(activeMark) && !draftOwner &&
      collapsedId !== activeMark.id && collapsedId !== PENDING ? activeMark : null
    if (activeMark && editable && !isCommentMark(activeMark)) nodes.push(buildReactionStrip(activeMark))
    if (draftEl) nodes.push(draftEl)
    if (draftSvg) nodes.push(draftSvg)
    let focusBox = false
    if (commentDraft) {
      const { payload } = commentDraft
      if (payload.shape === 'pin') nodes.push(buildPin(payload, { draft: true }))
      else {
        const box = ui.element('div', 'variant-review-draft vr-comment-draft')
        styleRect(box, payload.rect)
        nodes.push(box)
      }
      focusBox = commentUi?.key !== 'draft'
      const ctl = commentBoxFor('draft')
      ctl.update({ name: payload.callsign, reaction: null, saved: false })
      ctl.place(payload.rect, payload.shape === 'pin')
    } else if (openComment) {
      const ctl = commentBoxFor(openComment.id, openComment)
      ctl.update({ name: openComment.callsign, reaction: openComment.reaction ?? null, saved: true,
        spokenRef: openComment.spokenRef || formatSpokenRef(variantLabel, openComment.callsign) })
      ctl.place(openComment.rect, openComment.shape === 'pin')
    } else closeCommentUi()
    // Removing a focused note fires its blur-to-save handler, and removing the comment
    // box would drop its typed text, so both stay in place while the rest is redrawn.
    const kept = [textDraft, commentUi?.ctl.element].filter(Boolean)
    for (const child of [...layer.children]) if (!kept.includes(child)) child.remove()
    for (const node of kept) if (node.parentNode !== layer) layer.append(node)
    layer.prepend(...nodes)
    if (focusBox) commentUi?.ctl.focus()
  }

  // A comment pin: the callsign in a bubble whose pointed corner sits on the clicked point.
  function buildPin(mark, { isActive = false, stale = false, desc = '', showTag = true, draft = false }) {
    const [x, y] = mark.rect
    const pin = ui.element(draft ? 'span' : 'button', x > 0.82 ? 'vr-pin-mark is-flipped' : 'vr-pin-mark')
    if (draft) pin.dataset.draft = 'true'
    else {
      pin.type = 'button'; pin.dataset.markId = mark.id
      pin.setAttribute('aria-label', desc); pin.title = desc
      bindMarkEvents(pin, mark.id)
    }
    if (isActive) pin.dataset.active = 'true'
    if (stale) pin.dataset.stale = 'true'
    pin.style.left = `${(x * 100).toFixed(2)}%`; pin.style.top = `${(y * 100).toFixed(2)}%`
    if (showTag) pin.append(ui.element('span', 'vr-pin-tag', mark.callsign || 'Comment'))
    return pin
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
    if (event.target?.closest?.('.vr-reaction-strip, .vr-text-input, .vr-comment-box')) return false
    // Typed comment text is never dropped by a stray click or R/T drag: keep focus or tell the user where it lives.
    const owner = draftOwner
    if (owner?.hasCommentText()) {
      event.preventDefault?.(); event.stopPropagation?.()
      if (owner.isVisible()) owner.focusDraft()
      else onError?.(`Finish or cancel your open comment on ${owner.label} first.`)
      return false
    }
    if (tool === 'comment' && !canAddMark()) return false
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
    event.preventDefault?.(); event.stopPropagation?.(); clearTransientDrag(); discardCommentDraft()
    if (tool === 'text') { openTextDraft(point); return true }
    const shape = tool === 'arrow' ? 'arrow' : tool === 'line' ? 'line' : tool === 'comment' ? 'comment' : 'box'
    drag = { shape, start: point, current: point, pointerId: event.pointerId, captured: Boolean(capture) }
    if (shape === 'comment') {
      draftEl = ui.element('div', 'variant-review-draft vr-comment-draft')
      styleRect(draftEl, [point.x, point.y, 0, 0]); layer.append(draftEl)
    } else if (shape === 'box') {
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
    if ((drag.shape === 'box' || drag.shape === 'comment') && draftEl) {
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
    clearTransientDrag()
    if (shape === 'comment') {
      // Click = pin, drag = box. Nothing is saved until a reaction or Enter.
      const x = Math.min(start.x, current.x), y = Math.min(start.y, current.y)
      const w = Math.abs(current.x - start.x), h = Math.abs(current.y - start.y)
      const callsign = getNextCallsign?.() ?? undefined
      const base = { intent: 'comment', ...(callsign ? { callsign } : {}) }
      openCommentDraft(w < MIN_BOX || h < MIN_BOX
        ? { ...base, shape: 'pin', rect: [Math.min(start.x, 1 - PIN_SIZE), Math.min(start.y, 1 - PIN_SIZE), PIN_SIZE, PIN_SIZE].map(round4) }
        : { ...base, shape: 'box', rect: [x, y, Math.min(w, 1 - x), Math.min(h, 1 - y)].map(round4) })
      return
    }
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

  api = {
    render, syncBounds, beginDrag, moveDrag, finishDrag, cancelDrag,
    label: variantLabel || variantId,
    isVisible: () => {
      const inGrid = Boolean(layer.closest('.variant-review'))
      const gridOpen = document.body.hasAttribute('data-variant-review')
      return !destroyed && layer.isConnected && !layer.closest('[hidden]') && inGrid === gridOpen && layer.getClientRects().length > 0
    },
    hasCommentText: () => Boolean(commentDraft && commentUi?.ctl.text),
    focusDraft: () => commentUi?.ctl.focus(),
    exportDraft: () => commentDraft ? { variantId, payload: commentDraft.payload, text: commentUi?.ctl.input.value ?? '' } : null,
    restoreDraft: (draft, { focus = false } = {}) => { if (draft?.payload) openCommentDraft(draft.payload, draft.text ?? '', { focus }) },
    syncActive() { render() },
    syncHover(hoveredId) {
      for (const node of layer.querySelectorAll('[data-mark-id]')) {
        if (node.dataset.markId === hoveredId) node.dataset.hover = 'true'
        else delete node.dataset.hover
      }
    },
    clearDraft, hasDraft: () => Boolean(drag || textDraft || commentDraft || saving),
    destroy() {
      destroyed = true
      discardCommentDraft()
      closeCommentUi()
      observer?.disconnect()
      img?.removeEventListener('load', syncBounds)
      preview.removeEventListener('pointerdown', pointerDown)
      preview.removeEventListener('pointermove', moveDrag)
      preview.removeEventListener('pointerup', finishDrag)
      preview.removeEventListener('pointercancel', cancelDrag)
      layer.remove()
    },
  }
  return api
}
