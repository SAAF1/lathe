// biome-ignore-all lint/style/noExcessiveLinesPerFile: The existing browser entry point also exports the review UI controls.
import { pickNextCallsign } from './mark-callsigns.mjs'
import { createCommentButton, createSplitToolControl } from './sketch-toolbar.mjs'

const isScreenId = id => typeof id === 'string' && id.startsWith('screen:')

export function createReviewStore({ getExtraCallsigns } = {}) {
  let sections = new Map()
  let queueState = new Map()
  const variants = new Map()
  const usedCallsigns = new Set()
  let pendingWrite = Promise.resolve()
  let epoch = 0

  const loadedSections = new Map()
  const sectionById = new Map()
  const pending = new Map()
  let started = false
  let allLoaded = false

  function invalidate() {
    epoch++
    pending.clear()
    loadedSections.clear()
    allLoaded = false
  }

  function load(query, sectionKey, requestedIds) {
    if (pending.has(query)) return pending.get(query)
    const current = epoch
    async function read() {
      const response = await fetch('./review-context' + query, { cache: 'no-store' })
      if (!response.ok) return false
      const payload = await response.json()
      if (!payload?.ok || !payload.value || current !== epoch) return false
      const value = payload.value
      sections = new Map((value.sections ?? []).map(item => [item.section, item]))
      queueState = new Map(Object.entries(value.queueState ?? {}))
      if (!query) {
        variants.clear()
        allLoaded = true
        sectionById.clear()
      }
      if (sectionKey !== undefined) {
        for (const [id, key] of sectionById) {
          if (key !== sectionKey) continue
          variants.delete(id)
          sectionById.delete(id)
        }
        loadedSections.set(sectionKey, new Set(requestedIds))
      }
      for (const item of value.variants ?? []) {
        variants.set(item.id, item)
        if (sectionKey !== undefined) sectionById.set(item.id, sectionKey)
        for (const mark of item.marks ?? []) if (mark.callsign) usedCallsigns.add(mark.callsign)
      }
      // Official screens (`screen:<frameId>`) arrive whole with the summary and the full read.
      if (Array.isArray(value.screens)) {
        for (const id of [...variants.keys()]) if (isScreenId(id)) variants.delete(id)
        for (const item of value.screens) {
          variants.set(item.id, item)
          for (const mark of item.marks ?? []) if (mark.callsign) usedCallsigns.add(mark.callsign)
        }
      }
      for (const name of value.usedCallsigns ?? []) usedCallsigns.add(name)
      for (const name of getExtraCallsigns?.() ?? []) if (name) usedCallsigns.add(name)
      return true
    }
    const request = read().catch(() => false).finally(() => {
      if (pending.get(query) === request) pending.delete(query)
    })
    pending.set(query, request)
    return request
  }

  function refresh() {
    started = true
    invalidate()
    return load('?summary=1')
  }

  function ensureAllLoaded() {
    if (allLoaded) return Promise.resolve(true)
    if (!pending.has('')) invalidate()
    return load('')
  }

  async function ensureSectionLoaded(key, ids = []) {
    const query = '?section=' + encodeURIComponent(key)
    const current = epoch
    // A publish may reach this tab while the preceding membership is being read.
    const reading = pending.get('') ?? pending.get(query)
    if (reading && (!await reading || current !== epoch)) return false
    const attempted = loadedSections.get(key)
    if ((allLoaded || attempted) && ids.every(id => variants.has(id) || attempted?.has(id))) return true
    return load(query, key, ids)
  }

  // Older views use loadAll for both workspace boot and explicit review refreshes.
  function loadAll() {
    if (!started) return refresh()
    if (!pending.has('')) invalidate()
    return load('')
  }

  // `label` names the target (a screen's real title) until the next full read replaces it.
  async function postMark(body, { label } = {}) {
    const response = await fetch('./marks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const payload = await response.json().catch(() => ({ ok: false, error: 'Failed to save feedback.' }))
    if (!response.ok || !payload?.ok) throw Error(payload?.error || 'Failed to save feedback.')
    const { variantId, action } = body
    if (action === 'focus' || action === 'selectElement') return { value: payload.value }
    invalidate()
    if (action === 'settleSection') {
      const key = payload.value?.sectionKey ?? body.sectionKey ?? payload.value?.section ?? body.section
      const name = payload.value?.section ?? body.section ?? key
      const settledAt = payload.value?.settledAt ?? null
      if (settledAt) queueState.set(key, { settledAt })
      else {
        queueState.delete(key)
        if (name && name !== key) queueState.delete(name)
      }
      if (name && sections.has(name)) sections.set(name, { ...sections.get(name), settledAt })
      return { value: payload.value }
    }
    const state = payload.value?.state ?? payload.value
    if (payload.value?.mark?.callsign) usedCallsigns.add(payload.value.mark.callsign)
    if (state && Array.isArray(state.marks)) {
      const existing = variants.get(variantId) ??
        { id: variantId, label: label || variantId, ...(isScreenId(variantId) && { kind: 'screen' }), marks: [], comments: [], disposition: null }
      variants.set(variantId, {
        ...existing,
        marks: state.marks ?? [],
        comments: state.comments ?? existing.comments ?? [],
        disposition: state.disposition ?? null,
      })
    }
    return { value: payload.value }
  }

  return {
    loadAll, refresh, ensureSectionLoaded, ensureAllLoaded,
    mutateMark(body, options) {
      // A rapid selection and its follow-up mark must reach the trail in gesture order.
      const write = pendingWrite.then(() => postMark(body, options))
      pendingWrite = write.catch(() => {})
      return write
    },
    nextCallsign() {
      const name = pickNextCallsign(usedCallsigns)
      if (name) usedCallsigns.add(name)
      return name
    },
    claimCallsign: name => { if (name) usedCallsigns.add(name) },
    section: name => sections.get(name),
    settledAt: (key, name) => queueState.get(key)?.settledAt ?? queueState.get(name)?.settledAt ?? sections.get(name)?.settledAt ?? null,
    variant: id => variants.get(id),
    screens: () => [...variants.values()].filter(item => isScreenId(item.id)),
    marksOf: id => variants.get(id)?.marks ?? [],
    commentsOf: id => variants.get(id)?.comments ?? [],
  }
}

export function buildOrientationNode(ui, orientation) {
  if (!orientation?.problem) return null
  const orient = ui.element('div', 'variant-review-orientation')
  orient.append(ui.element('p', '', orientation.problem))
  return orient
}

const COMMENT_BADGE_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.5h10a1.5 1.5 0 0 1 1.5 1.5v5.2A1.5 1.5 0 0 1 13 11.7H7.3l-2.8 2.2a.4.4 0 0 1-.65-.31V11.7H3A1.5 1.5 0 0 1 1.5 10.2V5A1.5 1.5 0 0 1 3 3.5z"/></svg>'
const TEXT_TOOL_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 6h14m-7 0v13m-3 0h6"/></svg>'

export function countPageComments(meta) {
  const comments = meta?.comments ?? []
  const pageRoots = comments.filter(c => !c.parentId && !c.markId).length
  return pageRoots || (!comments.length && meta?.question ? 1 : 0)
}

export function syncCardBadge(ui, groups, variantId, count, handlers) {
  const top = groups.querySelector(`.variant-review-card[data-variant-id="${CSS.escape(variantId)}"] .variant-review-card-top`)
  if (!top) return
  const existing = top.querySelector('.vr-page-comment-badge')
  if (!count) { existing?.remove(); return }
  const next = createPageCommentBadge(ui, variantId, count, handlers)
  if (existing) existing.replaceWith(next)
  else top.append(next)
}


export function createPageCommentBadge(ui, variantId, count, { onClick, onHover } = {}) {
  const badge = ui.element('button', 'vr-page-comment-badge')
  badge.type = 'button'
  badge.dataset.variantId = variantId
  const label = `${count} page ${count === 1 ? 'comment' : 'comments'}`
  badge.setAttribute('aria-label', label)
  badge.title = label
  badge.innerHTML = COMMENT_BADGE_SVG
  badge.append(ui.element('span', '', String(count)))
  badge.addEventListener('pointerenter', () => onHover?.(variantId))
  badge.addEventListener('pointerleave', () => onHover?.(null))
  badge.addEventListener('click', event => { event.stopPropagation(); onClick?.(variantId) })
  return badge
}

export function buildGlassCardHead(ui, item, { focused = false, pageCommentCount = 0, onClickPageComments, onHoverPageComments } = {}) {
  const head = ui.element('div', 'variant-review-card-head')
  const top = ui.element('div', 'variant-review-card-top')
  const titleWrap = ui.element('div', 'variant-review-card-title')
  if (focused) titleWrap.append(ui.element('span', 'variant-review-focus-dot'))
  titleWrap.append(ui.element('span', 'variant-review-label', item.label))
  top.append(titleWrap)
  if (pageCommentCount > 0) {
    top.append(createPageCommentBadge(ui, item.id, pageCommentCount, { onClick: onClickPageComments, onHover: onHoverPageComments }))
  }
  head.append(top)
  if (item.note) head.append(ui.element('p', 'variant-review-card-sub', item.note))
  return head
}

const DIGEST = /^[a-f0-9]{64}$/

const MAP_PHOTO = /^frame-\d+[\w-]*\.(?:webp|png)$/

// A gathered screen's photo is the map's own file (see gathered-steps.mjs).
function buildMapPhoto(ui, preview, fallback, photo) {
  const img = ui.element('img')
  img.alt = ''
  img.loading = 'lazy'
  img.decoding = 'async'
  fallback.textContent = 'Loading preview…'
  img.addEventListener('load', () => { fallback.hidden = true })
  img.onerror = () => {
    img.remove()
    fallback.textContent = 'Preview unavailable'
    fallback.hidden = false
  }
  const best = [photo.midFile, photo.file, photo.sharpFile].find(name => MAP_PHOTO.test(name ?? ''))
  img.src = './' + best + (photo.rev ? '?v=' + encodeURIComponent(photo.rev) : '')
  preview.append(img)
  return preview
}

export function buildPreviewSurface(ui, snapshot) {
  const preview = ui.element('span', 'variant-review-preview')
  const fallback = ui.element('span', 'variant-review-fallback', 'Preview unavailable')
  preview.append(fallback)
  if (MAP_PHOTO.test(snapshot?.file ?? '')) return buildMapPhoto(ui, preview, fallback, snapshot)
  const picture = snapshot?.small
  if (DIGEST.test(picture)) {
    const img = ui.element('img')
    img.alt = ''
    img.loading = 'lazy'
    img.decoding = 'async'
    fallback.textContent = 'Loading preview…'
    img.addEventListener('load', () => { fallback.hidden = true })
    if (snapshot.sharp !== picture && DIGEST.test(snapshot.sharp) && Number.isSafeInteger(snapshot.width)) {
      img.sizes = 'auto, 320px'
      img.srcset = './variant-previews/' + picture + '.webp ' + Math.min(256, snapshot.width) + 'w, ./variant-previews/' +
        snapshot.sharp + '.webp ' + snapshot.width * 2 + 'w'
    }
    img.onerror = () => {
      if (img.hasAttribute('srcset')) { img.removeAttribute('srcset'); return }
      img.remove()
      fallback.textContent = 'Preview unavailable'
      fallback.hidden = false
    }
    img.src = './variant-previews/' + picture + '.webp'
    preview.append(img)
  }
  return preview
}

export function createBottomDock(ui, { editable, onToggleMarks, onChooseTool }) {
  const dock = ui.element('div', 'vr-bottom-dock')
  dock.setAttribute('role', 'toolbar')
  dock.setAttribute('aria-label', 'Annotation tools')

  const eyeBtn = ui.element('button', 'vr-dock-icon-btn vr-marks-eye')
  eyeBtn.type = 'button'
  function setMarksVisible(visible) {
    const label = visible ? 'Hide annotations' : 'Show annotations'
    eyeBtn.setAttribute('aria-pressed', String(visible))
    eyeBtn.setAttribute('aria-label', label)
    eyeBtn.title = label
    eyeBtn.replaceChildren(ui.icon(visible ? 'eye' : 'eyeClosed'))
  }
  setMarksVisible(true)
  eyeBtn.addEventListener('click', () => onToggleMarks?.())
  dock.append(eyeBtn)

  let annotateControl = { close() {}, setActive() {}, get menuOpen() { return false } }
  let textBtn = null, commentBtn = null
  if (editable) {
    dock.append(ui.element('span', 'vr-dock-sep'))
    commentBtn = createCommentButton('vr-dock-icon-btn vr-comment-tool')
    commentBtn.addEventListener('click', () => {
      annotateControl.close()
      onChooseTool(commentBtn.getAttribute('aria-pressed') === 'true' ? null : 'comment')
    })
    dock.append(commentBtn, ui.element('span', 'vr-dock-sep'))
    annotateControl = createSplitToolControl(dock, {
      label: 'Annotation tools', choices: ['rectangle', 'arrow', 'line'],
      idPrefix: 'vr-annotate-', overrides: { rectangle: ['Box', 'Draw box'] }, below: false,
      onChoose: onChooseTool,
    })
    textBtn = ui.element('button', 'vr-dock-icon-btn vr-text-tool')
    textBtn.type = 'button'
    textBtn.setAttribute('aria-label', 'Add text')
    textBtn.setAttribute('aria-keyshortcuts', 'T')
    textBtn.setAttribute('aria-pressed', 'false')
    textBtn.title = 'Add text (T)'
    textBtn.innerHTML = TEXT_TOOL_SVG
    textBtn.addEventListener('click', () => {
      annotateControl.close()
      onChooseTool(textBtn.getAttribute('aria-pressed') === 'true' ? null : 'text')
    })
    dock.append(textBtn)
  }

  return {
    dock,
    annotateControl,
    setMarksVisible,
    setActiveTool(tool) {
      annotateControl.setActive(tool === 'rectangle' || tool === 'arrow' || tool === 'line' ? tool : null)
      textBtn?.setAttribute('aria-pressed', String(tool === 'text'))
      commentBtn?.setAttribute('aria-pressed', String(tool === 'comment'))
    },
  }
}
