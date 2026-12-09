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

export function inspectSpecimenTarget(frame, target, dock = activeDock) {
  if (!frame || !target || !dock || !liveSources.has(frame.dataset.previewSource)) return false
  const doc = frame.contentDocument
  if (!doc || target === doc.documentElement || target === doc.body) return false
  if (!savedAppHost && dock.firstElementChild && !dock.firstElementChild.dataset.specimenInspector) {
    savedAppHost = dock.firstElementChild
  }
  if (frame._specimenHost) return selectInSpecimen(frame, target, dock)
  if (frame._mountingInspector) return true
  frame._mountingInspector = true
  doc.addEventListener('workspace-inspector-listening', () => {
    frame._mountingInspector = false
    frame._specimenHost = dock.firstElementChild
    selectInSpecimen(frame, target, dock)
  }, { once: true })
  const script = doc.createElement('script')
  script.type = 'module'
  script.src = '/__inspector-flow/specimen-editor.mjs'
  script.onerror = () => { frame._mountingInspector = false }
  doc.head.append(script)
  return true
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

export function restoreAppInspector(dock) {
  if (!savedAppHost) return
  if (dock.firstElementChild !== savedAppHost) dock.replaceChildren(savedAppHost)
  savedAppHost = null
}

// The preview of one frame: the family's parts page when there is one, else the item's own frames.
export function previewBlock(item, { family = false, onOpenFrame } = {}) {
  if (item?.preview?.source === 'capture') {
    const { imageUrl, width, height, frameId, frameLabel } = item.preview
    const block = ui.element('div', 'ds-preview ds-photo')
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
  frame.loading = 'lazy'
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

// Fills preview slots under root. While old and new boards are both attached, moveBefore keeps
// each live iframe loaded; browsers without it reload the frame instead.
export function placePreviews(root, dock) {
  if (dock) activeDock = dock
  for (const slot of root.querySelectorAll('.ds-preview-frame')) {
    const frame = previewFrame(slot, slot.closest('[data-preview-source]')?.dataset.previewSource)
    if (frame.parentNode === slot) continue
    try {
      if (frame.isConnected && typeof slot.moveBefore === 'function') { slot.moveBefore(frame, null); continue }
    } catch { /* Fall back to a plain insert. */ }
    slot.append(frame)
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
