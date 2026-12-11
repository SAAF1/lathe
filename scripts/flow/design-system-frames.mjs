// Live preview iframes of the Design System Sheet. Each frame survives re-renders, and Vite
// specimen pages measure their own content ({ frameKey, width, height }) so the frame fits it
// exactly: no fixed height clamp, no inner scrollbars. Specimens measure a max-content root,
// so resizing the frame never changes the measurement and no resize loop can start.
const ui = window.LocalhostInspector
const frames = new Map()
const minWidth = 256
let nextKey = 0
let savedAppHost = null
let activeDock = null
// Same-origin pages that size themselves and accept Command-click inspection: Vite specimens and the
// generated component sheet (#lathe-component=<Name>), which loads through Proxy-Canvas on this origin.
const liveSources = new Set(['vite', 'components'])
// Live frames mount only near the visible stage; above this total cap, off-screen frames unload back to sized placeholders.
export const MAX_LIVE_IFRAMES = 8
const nearMargin = '250px'
const visibleKeys = new Set()
const lastSeen = new Map()
const slotByKey = new Map()
let seenClock = 0
let observer = null
let observerRoot
const frameUrl = (url, source, key) => source === 'vite' ? url + '#li-frame=' + key : source === 'components' ? url + '&li-frame=' + key : url

export const provenance = { storybook: 'Storybook', components: 'Component sheet', vite: 'Vite live', capture: 'In-app photo', none: 'No preview' }

export function resetEmptyPreviews() {
  for (const frame of frames.values()) delete frame.dataset.empty
}

function showDesignTab(host) {
  const tab = host?.shadowRoot?.getElementById('design-tab')
  const view = host?.shadowRoot?.getElementById('design-view')
  if (tab && view?.hidden) tab.click()
}

function selectInSpecimen(frame, target, dock) {
  const host = frame._specimenHost
  if (!host || !target?.isConnected) return false
  if (dock.firstElementChild !== host) dock.replaceChildren(host)
  target.dispatchEvent(new CustomEvent('select-inspector-variable-use', {
    bubbles: true, composed: true, cancelable: true, detail: { floating: false },
  }))
  showDesignTab(host)
  return true
}

// Mounts the Inspector inside any same-origin frame of the sheet (a specimen or a live photo card) and
// selects target there. Every caller shares savedAppHost, so the app's own Inspector always comes back.
export function inspectLiveFrameTarget(frame, target, dock = activeDock, { onMounted } = {}) {
  const doc = frame?.contentDocument
  if (!doc || !target || !dock || target.ownerDocument !== doc || target === doc.documentElement || target === doc.body) return false
  if (!savedAppHost && dock.firstElementChild && !dock.firstElementChild.dataset.specimenInspector) {
    savedAppHost = dock.firstElementChild
  }
  if (frame._specimenHost) return selectInSpecimen(frame, target, dock)
  frame._pendingTarget = target
  if (frame._mountingInspector) return true
  frame._mountingInspector = true
  doc.addEventListener('workspace-inspector-listening', () => {
    frame._mountingInspector = false
    frame._specimenHost = dock.firstElementChild
    onMounted?.(frame._specimenHost)
    selectInSpecimen(frame, frame._pendingTarget, dock)
  }, { once: true })
  const script = doc.createElement('script')
  script.type = 'module'
  script.src = '/__inspector-flow/specimen-editor.mjs'
  script.onerror = () => { frame._mountingInspector = false }
  doc.head.append(script)
  return true
}

export function inspectSpecimenTarget(frame, target, dock = activeDock) {
  return Boolean(frame && liveSources.has(frame.dataset.previewSource)) && inspectLiveFrameTarget(frame, target, dock)
}

export function inspectSpecimenAt(frame, clientX, clientY, dock) {
  const doc = frame?.contentDocument
  if (!doc) return false
  const rect = frame.getBoundingClientRect()
  const sx = rect.width / (frame.offsetWidth || rect.width || 1)
  const sy = rect.height / (frame.offsetHeight || rect.height || 1)
  const target = doc.elementFromPoint((clientX - rect.left) / sx, (clientY - rect.top) / sy)
  return inspectSpecimenTarget(frame, target, dock)
}

export function restoreAppInspector(dock = activeDock) {
  if (!savedAppHost || !dock) return
  if (dock.firstElementChild !== savedAppHost) dock.replaceChildren(savedAppHost)
  savedAppHost = null
}

// The preview of one frame: the family's parts page when there is one, else the item's own frames.
export function previewBlock(item, { family = false, onOpenFrame } = {}) {
  if (item?.preview?.source === 'capture') {
    const { imageUrl, width, height, frameId, frameLabel } = item.preview
    const block = ui.element('div', 'ds-preview ds-photo')
    // Command-click turns this photo into the live component in place (design-system-live-photo.mjs).
    block.dataset.previewSource = 'capture'
    block.dataset.photoItemId = item.id
    const image = ui.element('img')
    image.loading = 'lazy'
    image.decoding = 'async'
    image.alt = item.name
    image.width = width
    image.height = height
    image.onerror = () => hideEmptyPreview(block)
    image.src = imageUrl
    const link = ui.element('button', 'ds-uses')
    link.type = 'button'
    link.textContent = 'Seen on ' + frameLabel
    link.onclick = event => {
      event.stopPropagation()
      onOpenFrame(frameId)
    }
    block.append(image, link)
    return block
  }
  if (!item?.preview?.frames?.length) return null
  const shown = family && item.preview.family ? [item.preview.family] : item.preview.frames
  const keys = shown.map(frame => item.id + '\n' + frame.url)
  // A specimen that rendered nothing falls back to No preview on every later render too.
  if (keys.every(key => frames.get(key)?.dataset.empty === 'true')) return null
  const block = ui.element('div', 'ds-preview')
  block.dataset.previewSource = item.preview.source
  shown.forEach((frame, index) => {
    const slot = ui.element('div', 'ds-preview-frame')
    slot.dataset.previewKey = keys[index]
    slot.dataset.previewUrl = frame.url
    slot.dataset.previewLabel = item.name + ' · ' + frame.label
    if (frames.get(keys[index])?.dataset.empty === 'true') slot.hidden = true
    block.append(slot)
  })
  // Story names label Storybook frames; a Vite specimen labels its own rows and states.
  if (item.preview.source === 'storybook') block.append(ui.element('p', 'ds-preview-caption', shown.map(frame => frame.label).join(', ')))
  return block
}

function previewFrame(slot, source) {
  let frame = frames.get(slot.dataset.previewKey)
  if (frame) return frame
  frame = ui.element('iframe', 'ds-preview-iframe')
  frame.title = 'Preview of ' + slot.dataset.previewLabel
  // Live frames mount only near the view (placePreviews), so they load at once; Storybook frames stay browser-lazy.
  if (!liveSources.has(source)) frame.loading = 'lazy'
  frame.referrerPolicy = 'no-referrer'
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin')
  frame.dataset.frameKey = String(++nextKey)
  frame.dataset.previewSource = source
  // Live pages read their key from the hash; Storybook URLs stay exactly as Storybook lists them.
  frame.src = frameUrl(slot.dataset.previewUrl, source, frame.dataset.frameKey)
  frame.style.width = minWidth + 'px'
  if (liveSources.has(source)) {
    frame.addEventListener('load', () => {
      try {
        const win = frame.contentWindow
        const stopPress = event => {
          if (!(event.metaKey || event.ctrlKey)) return
          event.preventDefault()
          event.stopImmediatePropagation()
        }
        win?.addEventListener('pointerdown', stopPress, true)
        win?.addEventListener('mousedown', stopPress, true)
        win?.addEventListener('click', event => {
          if (!(event.metaKey || event.ctrlKey)) return
          event.preventDefault()
          event.stopImmediatePropagation()
          inspectSpecimenTarget(frame, event.target)
        }, true)
      } catch { /* Ignore cross-origin or navigated frames. */ }
    })
  }
  frames.set(slot.dataset.previewKey, frame)
  return frame
}

function place(slot, frame) {
  delete slot.dataset.placeholder
  slot.style.width = slot.style.height = ''
  if (frame.parentNode === slot) return
  try {
    if (frame.isConnected && typeof slot.moveBefore === 'function') { slot.moveBefore(frame, null); return }
  } catch { /* Fall back to a plain insert. */ }
  slot.append(frame)
}

// An unmounted live slot keeps the size its frame last had (or the default frame size), so the
// card never shifts when a frame mounts or is unloaded.
function holdPlace(slot, frame) {
  slot.dataset.placeholder = 'true'
  slot.style.width = frame?.style.width ?? ''
  slot.style.height = frame?.style.height ?? ''
}

function unload(frame) {
  const slot = frame.parentNode
  if (slot) holdPlace(slot, frame)
  if (slot && frame.offsetWidth) {
    slot.style.width = frame.offsetWidth + 'px'
    slot.style.height = frame.offsetHeight + 'px'
  }
  frame.remove()
  delete frame.dataset.measured
}

// Unloads the least recently seen off-screen live frames past the cap. Visible frames and a frame
// with an open specimen Inspector always stay.
function enforceCap() {
  const live = [...frames].filter(([, frame]) => frame.isConnected && liveSources.has(frame.dataset.previewSource))
  const excess = live.length - MAX_LIVE_IFRAMES
  if (excess <= 0) return
  live.filter(([key, frame]) => !visibleKeys.has(key) && !frame._specimenHost && !frame._mountingInspector)
    .sort(([a], [b]) => (lastSeen.get(a) ?? 0) - (lastSeen.get(b) ?? 0))
    .slice(0, excess).forEach(([, frame]) => unload(frame))
}

function onIntersect(entries) {
  for (const entry of entries) {
    const slot = entry.target, key = slot.dataset.previewKey
    if (slotByKey.get(key) !== slot) continue
    lastSeen.set(key, ++seenClock)
    if (!entry.isIntersecting) { visibleKeys.delete(key); continue }
    visibleKeys.add(key)
    place(slot, previewFrame(slot, slot.closest('[data-preview-source]')?.dataset.previewSource))
  }
  enforceCap()
}

// IntersectionObserver measures transformed rects, so Canvas pan and zoom count as well as Grid scrolling.
function nearObserver(scrollRoot) {
  if (observer && observerRoot === scrollRoot) return observer
  observer?.disconnect()
  observerRoot = scrollRoot
  observer = new IntersectionObserver(onIntersect, { root: scrollRoot, rootMargin: nearMargin })
  return observer
}

// Fills preview slots under root. While old and new boards are both attached, moveBefore keeps
// each live iframe loaded; browsers without it reload the frame instead. Storybook frames load at
// once; live frames wait until their slot comes near scrollRoot's visible area.
export function placePreviews(root, dock, { scrollRoot = null } = {}) {
  if (dock) activeDock = dock
  const near = nearObserver(scrollRoot)
  for (const [key, slot] of slotByKey) {
    if (slot.isConnected) continue
    near.unobserve(slot)
    slotByKey.delete(key)
    visibleKeys.delete(key)
  }
  for (const slot of root.querySelectorAll('.ds-preview-frame')) {
    const source = slot.closest('[data-preview-source]')?.dataset.previewSource
    if (!liveSources.has(source)) { place(slot, previewFrame(slot, source)); continue }
    const key = slot.dataset.previewKey
    const old = slotByKey.get(key)
    if (old && old !== slot) near.unobserve(old)
    slotByKey.set(key, slot)
    const frame = frames.get(key)
    if (frame?.isConnected) place(slot, frame)
    else holdPlace(slot, frame)
    near.observe(slot)
  }
}

// A specimen with nothing to show turns its card into a clean No preview card in place.
function markEmpty(frame) {
  frame.dataset.empty = 'true'
  const slot = frame.parentNode
  if (slot) slot.hidden = true
  const block = slot?.closest('.ds-preview')
  if (!block || [...block.querySelectorAll('.ds-preview-frame')].some(other => !other.hidden)) return
  hideEmptyPreview(block)
}

function hideEmptyPreview(block) {
  block.hidden = true
  const card = block.closest('.ds-frame')
  card?.setAttribute('data-preview', 'none')
  const chip = card?.querySelector('.ds-provenance')
  if (chip) chip.textContent = provenance.none
}

window.addEventListener('message', event => {
  const data = event.data
  if (data?.type !== 'inspector-specimen-size' || data.frameKey == null) return
  // Only the live frames this sheet created, from their own expected origin, can resize themselves.
  const frame = [...frames.values()].find(entry => {
    if (!liveSources.has(entry.dataset.previewSource) || entry.contentWindow !== event.source) return false
    if (String(data.frameKey) !== entry.dataset.frameKey) return false
    try { return event.origin === new URL(entry.src, location.href).origin } catch { return false }
  })
  if (!frame) return
  if (data.empty) { markEmpty(frame); return }
  const width = Number(data.width), height = Number(data.height)
  if (!Number.isFinite(width) || !Number.isFinite(height)) return
  frame.style.width = Math.min(1600, Math.max(minWidth, Math.ceil(width))) + 'px'
  frame.style.height = Math.min(4000, Math.max(24, Math.ceil(height))) + 'px'
  frame.dataset.measured = 'true'
})
