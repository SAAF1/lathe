// A gathered screen on the Canvas: the map's own photo of a real app screen,
// filed under a section. It owns no app document. Opening it asks the
// workspace to move its one live #app-preview over this card, where regular
// clicks stay blocked exactly as on the map.
// Guardrail: see docs/decisions/gathered-live-screens.md
import { positionOnCanvas } from './render-frames.mjs'
import { variantFocusButton } from './variant-sections.mjs'

const photoName = /^frame-\d+[\w-]*\.(?:webp|png)$/
export const gatheredStatus = {
  live: 'Live screen · edits real app',
  photo: 'Photo only',
  missing: 'Screen no longer in this map',
  opening: 'Opening live screen…',
  failed: 'Could not reopen · showing photo',
}

function photoSource(photo) {
  const name = [photo?.sharpFile, photo?.midFile, photo?.file].find(file => photoName.test(file ?? ''))
  return name && './' + name + (photo.rev ? '?v=' + encodeURIComponent(photo.rev) : '')
}

// `sourceSize()` reads the source map card, so a gathered card matches the
// screen it shows rather than its anchor. `isPhotoOnly(item)` mirrors the
// workspace's own screenshot-only rule for the source frame.
export function addGatheredFrame(map, item, { gap, sourceSize, open, isPhotoOnly, focusSection }) {
  let definition = item
  const wrapper = document.createElement('section')
  wrapper.className = 'linked-frame gathered-frame'
  wrapper.dataset.variant = item.id
  const caption = document.createElement('header')
  caption.className = 'frame-caption'
  const title = document.createElement('h2')
  title.textContent = item.label
  if (focusSection) title.append(variantFocusButton(item.label, focusSection))
  const status = document.createElement('p')
  status.className = 'gathered-status'
  status.setAttribute('role', 'status')
  caption.append(title)
  if (typeof item.note === 'string' && item.note.trim()) {
    const note = document.createElement('p')
    note.textContent = item.note
    caption.append(note)
  }
  caption.append(status)
  const picture = new Image()
  picture.className = 'variant-picture gathered-photo'
  picture.alt = ''
  picture.loading = 'lazy'
  picture.decoding = 'async'
  const empty = document.createElement('p')
  empty.className = 'gathered-empty'
  empty.textContent = 'Photo unavailable'
  const cover = document.createElement('button')
  cover.type = 'button'
  cover.addEventListener('click', event => open(handle, event))
  wrapper.append(caption, picture, empty, cover)
  if (typeof item.reviewNote === 'string' && item.reviewNote.trim()) {
    const review = document.createElement('aside')
    review.className = 'frame-review'
    review.setAttribute('aria-label', 'Review note for ' + item.label)
    review.textContent = item.reviewNote
    wrapper.append(review)
  }
  map.append(wrapper)
  let transient = null

  function restingStatus() {
    if (definition.sourceMissing) return gatheredStatus.missing
    return isPhotoOnly(definition) ? gatheredStatus.photo : gatheredStatus.live
  }
  function sync() {
    status.textContent = transient ?? restingStatus()
    wrapper.toggleAttribute('data-source-missing', Boolean(definition.sourceMissing))
    const unavailable = Boolean(definition.sourceMissing) || isPhotoOnly(definition)
    cover.setAttribute('aria-label', (unavailable ? 'Show photo of ' : 'Open live screen: ') + definition.label)
    cover.setAttribute('aria-disabled', String(Boolean(definition.sourceMissing)))
    const source = photoSource(definition.photo)
    if (source && picture.getAttribute('src') !== source) picture.src = source
    else if (!source) picture.removeAttribute('src')
    empty.hidden = Boolean(source)
  }
  picture.addEventListener('error', () => { empty.hidden = false })
  sync()

  const handle = {
    id: item.anchor,
    variant: item.id,
    label: item.label,
    wrapper,
    paintSurface: null,
    bounds: null,
    get definition() { return definition },
    get status() { return transient },
    get photoElement() { return picture.isConnected && !picture.hidden ? picture : wrapper },
    get hidden() { return wrapper.hidden },
    get section() { return wrapper.closest('.variant-section') },
    get customWidth() { return sourceSize()?.width },
    get reviewHeight() { return wrapper.querySelector('.frame-review')?.offsetHeight ?? 0 },
    get captionHeight() { return caption.offsetHeight },
    get hasPicture() { return false },
    get needsLivePreview() { return false },
    open(event) { open(handle, event) },
    setStatus(text) { transient = text; sync() },
    setLive(live) { wrapper.toggleAttribute('data-live', live) },
    markSurface(selected) { wrapper.toggleAttribute('data-paint-selected', selected) },
    setPreviewOrigin() {},
    updateSnapshot(next) {
      definition = next
      sync()
    },
    placeIn(parent) {
      if (wrapper.parentElement !== parent) parent.moveBefore(wrapper, null)
    },
    place(card, column, rowOffset = 0, hidden = false, slotWidth = card.width) {
      wrapper.hidden = hidden
      const size = sourceSize() ?? { width: definition.photo?.width ?? card.width, height: definition.photo?.height ?? card.height }
      const x = card.x + card.width + gap + (slotWidth + gap) * (column - 1)
      const y = card.y + rowOffset
      this.bounds = { ...card, x, y, width: size.width, height: size.height }
      positionOnCanvas(wrapper, x, y + card.labelHeight)
      Object.assign(wrapper.style, { width: size.width + 'px', height: size.height + 'px' })
    },
    remove() { wrapper.remove() },
  }
  return handle
}
