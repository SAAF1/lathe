// biome-ignore-all lint/style/noExcessiveLinesPerFile: The existing frame lifecycle shares its DOM and selection state here.
import { canvasResidency as residency, fetchPreviewOrigin, holdOrigin, releaseOrigin } from './live-residency.mjs'
import { allowWarmup, finishWarmup } from './variant-warmup.mjs'
import { positionOnCanvas } from './render-frames.mjs'
import { variantFocusButton } from './variant-sections.mjs'

// A proposal runs on its own loopback origin. Its app and Inspector stay in the
// same origin as each other while review and Undo remain separate from the original.
export function proposalEntry(data, query) {
  const hash = new URLSearchParams(location.hash.slice(1))
  const params = hash.get('context') === '1' ? hash : new URLSearchParams(query)
  const id = params.get('frame')
  const page = params.get('page')
  if (!data.comparison && !id) return null
  if (!id && !page) return null
  const frame = resolveProposalFrame(data.frames, id, page, location.origin)
  if (!frame) return { unavailable: true, expanded: params.get('view') === 'canvas', isComparison: Boolean(data.comparison) }
  return { frame: { ...frame, route: page || frame.route }, expanded: params.get('view') === 'canvas' }
}

export function resolveProposalFrame(frames, id, page, origin) {
  if (id) {
    const frame = frames.find(item => item.id === id)
    return frame && (!page || compatiblePage(frame.route, page, origin)) ? frame : null
  }
  const candidates = frames.filter(item => !item.steps?.length && compatiblePage(item.route, page, origin))
  const exact = candidates.filter(item => item.route === page)
  const matches = exact.length ? exact : candidates
  return matches.length === 1 ? matches[0] : null
}

function compatiblePage(route, page, origin = location.origin) {
  if (!page?.startsWith('/')) return false
  const basis = new URL(route, origin)
  const target = new URL(page, origin)
  if (target.origin !== origin || target.pathname !== basis.pathname) return false
  const [baseHash, baseQuery] = basis.hash.split('?')
  const [targetHash, targetQuery] = target.hash.split('?')
  const includesQuery = (next, prior) => [...prior].every(([name, value]) => next.getAll(name).includes(value))
  return targetHash === baseHash && includesQuery(target.searchParams, basis.searchParams) &&
    includesQuery(new URLSearchParams(targetQuery), new URLSearchParams(baseQuery))
}

function contextAddress(origin, { frame, route, expanded, variant }) {
  if (!frame || !compatiblePage(frame.route, route)) return null
  const destination = new URL(location.pathname, origin)
  // Keep app filters in the fragment so a workspace request does not log them.
  const context = new URLSearchParams({ context: '1', frame: frame.id, page: route })
  if (expanded) context.set('view', 'canvas')
  if (expanded && variant) context.set('variant', variant)
  destination.hash = context.toString()
  return destination
}

// Keep the address usable by the coding agent, including when normal in-app
// navigation or a same-route dialog changes the active scenario.
export function trackContext(frame, read) {
  const doc = frame.contentDocument
  if (doc.URL === 'about:blank') return
  const win = doc.defaultView
  let timer
  const syncAddress = () => {
    if (!frame.isConnected || frame.contentDocument !== doc) return
    const state = read()
    if (state?.pending) return
    const address = contextAddress(location.origin, state)
    if (address && address.href !== location.href) history.replaceState(history.state, '', address)
    else if (!address && location.hash.startsWith('#context=')) history.replaceState(history.state, '', location.pathname)
  }
  const update = () => {
    clearTimeout(timer)
    timer = setTimeout(syncAddress, 80)
  }
  const surfaces = 'dialog, [role=dialog], [role=alertdialog], [role=menu], [role=listbox], [role=tabpanel], h1, h2'
  const observer = new win.MutationObserver(changes => {
    if (changes.some(change => change.type === 'attributes' ||
        [...change.addedNodes, ...change.removedNodes].some(node => node.matches?.(surfaces) || node.querySelector?.(surfaces)))) update()
  })
  observer.observe(doc, { subtree: true, childList: true, attributes: true,
    attributeFilter: ['open', 'aria-selected', 'aria-expanded', 'data-state'] })
  const viewObserver = new MutationObserver(syncAddress)
  viewObserver.observe(document.body, { attributes: true, attributeFilter: ['data-expanded'] })
  win.navigation?.addEventListener('currententrychange', update)
  win.addEventListener('pageshow', update)
  update()
  return () => {
    clearTimeout(timer)
    observer.disconnect()
    viewObserver.disconnect()
    win.navigation?.removeEventListener('currententrychange', update)
    win.removeEventListener('pageshow', update)
  }
}

export function addLinkedFrame(map, comparison, frame, route, gap, selectComparison) {
  const name = comparison.role === 'proposal' ? 'Original' : 'Proposal'
  const url = new URL('./linked-frame.html', new URL(location.pathname, comparison.otherOrigin))
  url.hash = new URLSearchParams({ context: '1', frame: frame.id, page: route })
  return previewFrame(map, frame.id, frame.label + ' · ' + name, name, url, gap, null, null, null, selectComparison)
}

export function localPreviewUrl(route, origin) {
  if (typeof route !== 'string' || !route.startsWith('/') || typeof origin !== 'string') return
  let url
  try { url = new URL(route, origin) } catch { return }
  if (url.origin === origin && ['http:', 'https:'].includes(url.protocol) &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return url
}

export function variantPreviewUrl(route, origin) {
  if (origin !== location.origin) return localPreviewUrl(route, origin)
}

let opened

export function addVariantFrame(map, variant, gap, inspect, relayout, focusSection) {
  if (!variant.id || !variant.label) return
  const url = variantPreviewUrl(variant.route, variant.origin)
  if (!url && !(variant.deferredOrigin && localPreviewUrl(variant.route, location.origin))) return
  return previewFrame(map, variant.anchor, variant.label, variant.label, url, gap, variant.id, inspect, variant, null, relayout, focusSection)
}

function previewFrame(map, anchor, label, name, url, gap, variant, inspect, definition, selectComparison, relayout, focusSection) {
  const wrapper = document.createElement('section')
  if (variant) wrapper.dataset.variant = variant
  wrapper.className = 'linked-frame'
  const title = document.createElement('h2')
  title.textContent = label
  const caption = document.createElement('header')
  caption.className = 'frame-caption'
  caption.append(title)
  if (typeof definition?.note === 'string' && definition.note.trim()) {
    const note = document.createElement('p')
    note.textContent = definition.note
    caption.append(note)
  }
  const app = document.createElement('iframe')
  const frameTheme = definition?.theme === 'dark' ? 'dark' : 'light'
  app.name = 'li-frame-theme:' + frameTheme
  app.style.colorScheme = frameTheme
  app.title = name + ' preview'
  app.inert = true
  app.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-modals')
  let ready = false
  let restored = false
  let point
  let interacted = false
  let awaitingPark = false
  let parkToken = 0
  const managed = Boolean(definition?.editable || definition?.deferredOrigin)
  let demoted = false
  const inspection = variant && { variant, app, origin: url?.origin, label, editable: definition?.editable === true, stop: () => stop(false) }
  if (variant) app.loading = 'lazy'
  function connectPreview() {
    if (!url) return
    app.contentWindow?.postMessage(picture && inspection.editable
      ? { type: 'connect-canvas-wheel', prepareEditor: true } : 'connect-canvas-wheel', url.origin)
  }
  if (variant) app.addEventListener('load', connectPreview)
  if (url) app.src = url.href
  const cover = document.createElement('button')
  cover.type = 'button'
  cover.setAttribute('aria-label', 'Interact with ' + name)
  let snapshot = definition?.snapshot
  const limitNote = document.createElement('p')
  limitNote.setAttribute('role', 'status')
  const previewNote = document.createElement('p')
  previewNote.textContent = 'Current app preview · session edits saved in history'
  function updatePreviewNote(capture) {
    if (capture?.baseline) caption.append(previewNote)
    else previewNote.remove()
  }
  updatePreviewNote(snapshot)
  let needsLivePreview = !snapshot && !url
  let picture
  let standbyPicture
  let failedSmall
  let detail
  let failedDetail
  function clearDetail() {
    if (!detail) return
    detail.remove()
    detail.removeAttribute('src')
    detail = undefined
  }
  let revealTimer
  let speculative = false
  let waitingForColdPoint = false
  let openedByCommand = false
  let pendingStart = false
  function removePicture() {
    speculative = false
    waitingForColdPoint = false
    finishWarmup(cover, true)
    clearTimeout(revealTimer)
    wrapper.removeAttribute('aria-busy')
    clearDetail()
    if (picture?.naturalWidth) standbyPicture = picture
    picture?.remove()
    picture = null
  }
  let originRequest
  async function resolveOrigin() {
    if (originRequest || url) return
    const request = new AbortController()
    originRequest = request
    try {
      const response = await fetchPreviewOrigin(variant)
      if (!response.ok) throw Error('Preview unavailable')
      const result = await response.json()
      const next = result.id === variant && variantPreviewUrl(definition.route, result.origin)
      if (!next) throw Error('Invalid preview origin')
      if (request.signal.aborted) return
      url = next
      demoted = false
      definition.origin = next.origin
      inspection.origin = next.origin
      app.src = next.href
      if (!managed && app.isConnected && !app.inert) inspect?.(inspection, 'start', { command: openedByCommand })
    } catch {
      if (request.signal.aborted || !app.isConnected) return
      waitingForColdPoint = false
      stop(false)
      if (managed && residency.unregister(variant)) releaseOrigin(variant)
      app.remove()
      unlisten()
      clearTimeout(revealTimer)
      wrapper.removeAttribute('aria-busy')
      cover.hidden = false
      cover.title = 'Preview unavailable. Click to retry.'
    } finally {
      if (originRequest === request) originRequest = undefined
    }
  }
  function mountLive(interactive = false) {
    if (managed && !residency.admit(variant, handle).admitted) {
      const message = 'Live preview limit reached. Close a pinned preview to open this one.'
      cover.title = message
      if (interactive) {
        const closeBtn = document.createElement('button')
        closeBtn.type = 'button'
        closeBtn.textContent = 'Close oldest preview'
        closeBtn.style.marginLeft = '8px'
        closeBtn.addEventListener('click', event => {
          event.stopPropagation()
          if (residency.discardOldestPinned?.(variant)) {
            limitNote.remove()
            mountLive(true)
          }
        })
        limitNote.replaceChildren(document.createTextNode(message), closeBtn)
        caption.append(limitNote)
      }
      return false
    }
    if (managed) holdOrigin(variant)
    if (limitNote.isConnected) limitNote.remove()
    if (app.isConnected) return true
    cover.textContent = ''
    needsLivePreview = false
    if (interactive) app.loading = 'eager'
    // A saved catalog can contain a port that another tab has since released.
    if (managed && Number.isSafeInteger(definition.revision) && url) {
      url = inspection.origin = undefined
      app.removeAttribute('src')
    }
    if (picture) app.style.cssText = picture.style.cssText
    cover.before(app)
    listen()
    if (!url) void resolveOrigin()
    return true
  }
  function createPicture() {
    const source = './variant-previews/' + snapshot.small + '.webp'
    picture = standbyPicture?.getAttribute('src') === source ? standbyPicture : new Image()
    standbyPicture = undefined
    picture.className = 'variant-picture'
    picture.alt = ''
    picture.loading = 'lazy'
    picture.decoding = 'async'
    if (picture.getAttribute('src') !== source) picture.src = source
    allowWarmup(cover, () => {
      if (!picture || app.isConnected) return
      speculative = true
      if (!mountLive(true)) { speculative = false; return }
      return () => {
        if (!speculative) return
        if (managed) {
          if (demoteToSnapshot()) {
            residency.unregister(variant)
            releaseOrigin(variant)
          }
        } else {
          inspect?.(inspection, 'dispose')
          app.remove()
          speculative = restored = ready = false
          unlisten()
        }
      }
    })
    picture.onerror = event => {
      if (!wrapper.isConnected || event.target !== picture) return
      failedSmall = snapshot.small
      if (mountLive()) removePicture()
    }
  }
  if (snapshot) createPicture()
  // An uncaptured step on a large canvas has no live origin until the card
  // is readable in the viewport or the user opens it directly.
  wrapper.append(caption)
  if (picture) wrapper.append(picture)
  wrapper.append(cover)
  let review
  if (typeof definition?.reviewNote === 'string' && definition.reviewNote.trim()) {
    review = document.createElement('aside')
    review.className = 'frame-review'
    review.setAttribute('aria-label', 'Review note for ' + name)
    review.textContent = definition.reviewNote
    wrapper.append(review)
  }
  map.append(wrapper)

  function stop(focus) {
    pendingStart = openedByCommand = false
    if (opened === inspection) opened = undefined
    wrapper.removeAttribute('data-selected')
    wrapper.style.removeProperty('outline')
    if (!app.inert && variant) {
      if (url) {
        app.contentWindow.postMessage('stop-inspecting-variant', url.origin)
        if (managed) {
          awaitingPark = true
          inspection.parkToken = ++parkToken
          app.contentWindow.postMessage({ type: 'park-resident-editor', token: parkToken }, url.origin)
        }
        inspect?.(inspection, 'stop')
      }
    }
    if (!app.inert) selectComparison?.(false)
    point = undefined
    if (waitingForColdPoint) removePicture()
    app.inert = true
    cover.hidden = false
    if (focus) cover.focus({ preventScroll: true })
  }
  function showLiveState() {
    return ready && (!snapshot || snapshot.baseline || !definition.hasEdits || restored)
  }
  function sendPoint() {
    if (!url || app.inert || !showLiveState()) return
    app.contentWindow.postMessage({ type: 'inspect-canvas-variant', point, waitForContent: waitingForColdPoint }, url.origin)
    point = undefined
  }
  function open(event) {
    if (!mountLive(true)) return
    if (variant && opened !== inspection) opened?.stop()
    if (variant) opened = inspection
    if (event?.metaKey && variant) {
      wrapper.setAttribute('data-selected', '')
      wrapper.style.outline = '2px solid var(--li-active, #007be5)'
    }
    openedByCommand = Boolean(event?.metaKey)
    waitingForColdPoint = Boolean(picture && event?.metaKey && event.detail)
    speculative = false
    cover.removeAttribute('title')
    finishWarmup(cover, true)
    if (picture) {
      if (showLiveState() && !waitingForColdPoint) removePicture()
      else {
        wrapper.setAttribute('aria-busy', 'true')
        // Expose the actual document even if its Inspector handshake fails.
        clearTimeout(revealTimer)
        revealTimer = setTimeout(removePicture, 3000)
      }
    }
    selectComparison?.(true)
    if (variant) {
      const rect = app.getBoundingClientRect()
      point = event?.metaKey && event.detail ? {
        x: (event.clientX - rect.left) * app.offsetWidth / rect.width - app.clientLeft,
        y: (event.clientY - rect.top) * app.offsetHeight / rect.height - app.clientTop,
      } : undefined
      pendingStart = managed && !ready
      if (url && !pendingStart) inspect?.(inspection, 'start', { command: openedByCommand })
    }
    app.inert = false
    if (variant) sendPoint()
    cover.hidden = true
    app.focus({ preventScroll: true })
  }
  cover.onclick = open
  let frameFill = null
  let defaultFill = CSS.supports('color', snapshot?.background ?? '') ? snapshot.background : 'white'
  let customWidth
  let customHeight
  const paintSurface = variant && {
    get element() { return app.isConnected ? app : picture ?? app },
    resize(width, height) {
      customWidth = width ?? customWidth
      customHeight = height ?? customHeight
      relayout?.()
    },
    key: 'frame:' + variant, kind: 'Frame', color: () => defaultFill,
    render(color) {
      if (color && picture && mountLive()) removePicture()
      frameFill = color
      app.style.backgroundColor = color ?? ''
      if (ready) app.contentWindow.postMessage({ type: 'canvas-frame-backdrop', active: color !== null }, url.origin)
    },
  }
  if (variant) {
    const select = document.createElement('button')
    select.type = 'button'
    select.textContent = label
    select.setAttribute('aria-label', 'Select ' + label + ' frame')
    select.onclick = () => inspect?.(inspection, 'surface')
    title.setAttribute('aria-label', label)
    title.replaceChildren(select)
    if (focusSection) title.append(variantFocusButton(label, focusSection))
  }
  function exit(event) {
    if (!url || !app.isConnected || event.origin !== url.origin || event.source !== app.contentWindow) return
    if (managed && event.data === 'variant-residency-ready') {
      inspection.residentBridge = true
      if (awaitingPark && app.inert) app.contentWindow.postMessage({ type: 'park-resident-editor', token: parkToken }, url.origin)
      return
    }
    if (managed && event.data === 'variant-resident-interaction') { interacted = true; return }
    if (managed && event.data?.type === 'variant-resident-parked') {
      interacted ||= event.data.dirty
      if (event.data.token === parkToken) awaitingPark = false
      return
    }
    if (variant && event.data === 'variant-bridge-listening') {
      restored = ready = false
      connectPreview()
      return
    }
    if (variant && event.data?.type === 'canvas-frame-default') {
      const color = event.data.color
      if (typeof color === 'string' && CSS.supports('color', color)) defaultFill = color
      return
    }
    if (variant && event.data === 'variant-inspection-ready') {
      ready = true
      if (!app.inert && pendingStart) {
        pendingStart = false
        inspect?.(inspection, 'start', { command: openedByCommand })
      }
      if (!speculative && !waitingForColdPoint && showLiveState()) removePicture()
      if (frameFill !== null) paintSurface.render(frameFill)
      if (inspection.editable) inspect?.(inspection, definition.hasEdits ? 'restore' : 'ready')
      if (!app.inert) {
        inspect?.(inspection, 'reload')
        sendPoint()
      }
      return
    }
    if (variant && event.data === 'variant-edits-restored') {
      restored = true
      if (snapshot && definition.hasEdits) {
        if (!speculative && !waitingForColdPoint) removePicture()
        sendPoint()
      }
      return
    }
    if (app.inert) return
    if (variant && event.data?.type === 'variant-selection') {
      if (waitingForColdPoint && event.data.details && showLiveState()) removePicture()
      inspect?.(inspection, 'selection', event.data.details)
      return
    }
    if (variant && event.data?.type === 'focus-variant-layer') {
      const { x, y } = event.data
      if (Number.isFinite(x) && Number.isFinite(y)) inspect?.(inspection, 'focus-layer', { x, y })
      return
    }
    if (variant && event.data?.type === 'variant-pointerdown') {
      if (!event.data.metaKey) inspect?.(inspection, 'blur-floating')
      return
    }
    if (event.data === 'leave-linked-frame') { stop(true); return }
    const wheel = event.data
    if (wheel?.type !== 'canvas-preview-wheel' ||
        ![wheel.clientX, wheel.clientY, wheel.deltaX, wheel.deltaY].every(Number.isFinite)) return
    const rect = app.getBoundingClientRect()
    wrapper.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, deltaX: wheel.deltaX, deltaY: wheel.deltaY,
      ctrlKey: wheel.ctrlKey, metaKey: wheel.metaKey,
      clientX: rect.left + wheel.clientX * rect.width / app.offsetWidth,
      clientY: rect.top + wheel.clientY * rect.height / app.offsetHeight,
    }))
  }
  function outside(event) {
    if (!app.inert && !wrapper.contains(event.target) &&
        !(variant && event.composedPath().some(node => node.matches?.('#workspace-sidebar,#variant-properties,#localhost-inspector-dock,#inspector-toggle')))) stop(false)
  }
  // Inactive pictures cannot send app messages or own a selection.
  function listen() {
    window.addEventListener('message', exit)
    document.addEventListener('pointerdown', outside, true)
  }
  function unlisten() {
    window.removeEventListener('message', exit)
    document.removeEventListener('pointerdown', outside, true)
  }
  function isPinned() {
    return !app.inert || interacted || awaitingPark || wrapper.hasAttribute('data-paint-selected')
  }
  function canEvict() {
    return managed && !isPinned() && !frameFill && !customWidth && !customHeight
  }
  function demoteToSnapshot(force = false) {
    if (force) {
      if (!managed || !app.inert || awaitingPark) return false
      interacted = false
      wrapper.removeAttribute('data-paint-selected')
    } else if (!canEvict()) return false
    originRequest?.abort()
    originRequest = undefined
    if (url && app.isConnected) inspect?.(inspection, 'dispose')
    clearTimeout(revealTimer)
    const bounds = handle.bounds
    const fits = !bounds || (snapshot?.width === bounds.width && snapshot.height === bounds.height)
    if (!picture && snapshot && fits && failedSmall !== snapshot.small) {
      createPicture()
      picture.style.cssText = app.style.cssText
      cover.before(picture)
    }
    app.remove()
    app.removeAttribute('src')
    if (!picture) cover.textContent = 'Open live preview'
    demoted = true
    unlisten()
    ready = restored = speculative = waitingForColdPoint = false
    url = inspection.origin = definition.origin = undefined
    inspection.residentBridge = false
    definition.deferredOrigin = true
    wrapper.removeAttribute('aria-busy')
    cover.hidden = false
    return true
  }

  const handle = {
    isPinned, canEvict, demoteToSnapshot,
    discardToSnapshot: () => demoteToSnapshot(true),
    id: anchor,
    variant, label, open, paintSurface,
    get canRelease() {
      return Boolean(picture) && !app.isConnected && !wrapper.contains(document.activeElement) &&
        !wrapper.hasAttribute('data-paint-selected') && !paintSurface.savedGeometry &&
        !wrapper.querySelector('.vr-comment-box, .vr-text-input, .vr-comment-draft')
    },
    get needsLivePreview() { return needsLivePreview },
    showLivePreview: mountLive,
    get hasPicture() { return Boolean(picture) && !app.isConnected },
    useOverviewPlaceholder(src, slot) {
      if (!picture || picture.complete) return
      const target = picture
      target.style.setProperty('--overview-image', 'url("' + src + '")')
      target.style.setProperty('--overview-x', (slot % 16) / 15 * 100 + '%')
      target.style.setProperty('--overview-y', Math.floor(slot / 16) / 15 * 100 + '%')
      target.toggleAttribute('data-overview-slot', true)
      target.addEventListener('load', () => target.removeAttribute('data-overview-slot'), { once: true })
    },
    get canWarmOverview() { return Boolean(picture && !picture.complete && picture.loading === 'lazy') },
    warmOverview() {
      if (this.canWarmOverview) picture.loading = 'eager'
    },
    get hasDetail() { return Boolean(detail) },
    useSharpPicture(wanted, fade = true) {
      if (!wanted) { clearDetail(); return }
      if (!picture || !snapshot || detail || failedDetail === snapshot.sharp || app.isConnected) return
      const image = new Image()
      detail = image
      image.alt = ''
      image.className = fade ? 'variant-detail sharpen' : 'variant-detail'
      image.decoding = 'async'
      image.src = './variant-previews/' + snapshot.sharp + '.webp'
      void image.decode().then(() => {
        if (detail === image && picture?.isConnected) picture.after(image)
      }).catch(() => {
        if (detail !== image) return
        failedDetail = snapshot.sharp
        clearDetail()
      })
      return true
    },
    updateSnapshot(item) {
      definition = item
      if (demoted) { item.origin = undefined; item.deferredOrigin = true }
      updatePreviewNote(item.snapshot)
      const previous = snapshot
      snapshot = item.snapshot
      if (!picture) {
        if ((needsLivePreview || demoted) && !app.isConnected && snapshot && failedSmall !== snapshot.small && (!this.bounds ||
            (this.bounds.width === snapshot.width && this.bounds.height === snapshot.height))) {
          needsLivePreview = false
          createPicture()
          cover.textContent = ''
          cover.before(picture)
        }
        return
      }
      if (!snapshot || snapshot.width !== previous?.width || snapshot.height !== previous?.height) {
        if (mountLive()) removePicture()
      } else if (previous.small !== snapshot.small || previous.sharp !== snapshot.sharp) {
        clearDetail()
        picture.src = './variant-previews/' + snapshot.small + '.webp'
      }
    },
    get customWidth() { return customWidth },
    markSurface(selected) { wrapper.toggleAttribute('data-paint-selected', selected) },
    get section() { return wrapper.closest('.variant-section') },
    placeIn(parent) {
      if (wrapper.parentElement !== parent) parent.moveBefore(wrapper, null)
    },
    bounds: null,
    get reviewHeight() { return review?.offsetHeight ?? 0 },
    get captionHeight() { return caption.offsetHeight },
    setPreviewOrigin(origin) {
      if (!variant) return
      if (demoted && !app.isConnected) {
        definition.origin = undefined
        definition.deferredOrigin = true
        return
      }
      const next = variantPreviewUrl(definition.route, origin)
      if (origin != null && (!next || next.origin === url?.origin)) return
      originRequest?.abort()
      originRequest = undefined
      if (url && app.isConnected) {
        stop(false)
        inspect?.(inspection, 'dispose')
      }
      ready = restored = false
      awaitingPark = interacted = inspection.residentBridge = false
      url = next
      inspection.origin = next?.origin
      if (next) {
        app.src = next.href
        if (app.isConnected && !app.inert) inspect?.(inspection, 'start')
      } else if (app.isConnected) void resolveOrigin()
    },
    get hidden() { return wrapper.hidden },
    place(card, column, rowOffset = 0, hidden = false, slotWidth = card.width) {
      wrapper.hidden = hidden
      const x = card.x + card.width + gap + (slotWidth + gap) * (column - 1)
      const y = card.y + rowOffset
      this.bounds = { ...card, x, y, width: customWidth ?? card.width, height: customHeight ?? card.height }
      if (picture && (this.bounds.width !== snapshot?.width || this.bounds.height !== snapshot?.height)) {
        if (mountLive()) removePicture()
      }
      positionOnCanvas(wrapper, x, y + card.labelHeight)
      Object.assign(wrapper.style, { width: this.bounds.width + 'px', height: this.bounds.height + 'px' })
    },
    remove() {
      if (opened === inspection) opened = undefined
      if (managed && residency.unregister(variant)) releaseOrigin(variant)
      originRequest?.abort()
      if (url && inspection && app.isConnected) inspect?.(inspection, 'dispose')
      clearDetail()
      finishWarmup(cover, false)
      clearTimeout(revealTimer)
      unlisten()
      wrapper.remove()
    },
  }
  if (!picture && !needsLivePreview) mountLive()
  return handle
}
