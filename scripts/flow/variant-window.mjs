// Saved pictures can leave the document. A running app, keyboard focus, or a
// selected frame surface remains mounted until its normal lifecycle ends.
export const overviewMinimum = 32

// Until the real caption is mounted, allow for wrapping and explicit review lines.
function textLines(value, columns) {
  if (typeof value !== 'string' || !value.trim()) return 0
  return value.split('\n').reduce((total, line) => total + Math.max(1, Math.ceil(line.length / columns)), 0)
}

export class WindowedVariant {
  estimatedCaption = 52
  estimatedReview = 0

  constructor(parent, item, gap, create, mounted, overview, measure) {
    this.parent = parent
    this.item = item
    this.id = item.anchor
    this.variant = item.id
    this.label = item.label
    this.gap = gap
    this.create = create
    this.mounted = mounted
    this.overview = overview
    this.measure = measure
    this.frame = null
    this.hidden = false
  }

  mount() {
    if (!this.frame) {
      this.frame = this.create(this.parent, this.item)
      this.overview?.uncover(this)
      this.mounted.add(this)
      if (this.placement) this.frame.place(...this.placement)
      if (!this.measured) this.measure?.(this)
    }
    return this.frame
  }

  release() {
    if (this.frame?.canRelease) this.remove()
  }

  remove() {
    this.frame?.remove()
    this.frame = null
    this.mounted.delete(this)
  }

  get section() { return this.parent.classList.contains('variant-section') ? this.parent : null }
  get customWidth() { return this.frame?.customWidth }
  get reviewHeight() { return this.measured?.review ?? this.estimatedReview }
  get captionHeight() { return this.measured?.caption ?? this.estimatedCaption }

  measureText() {
    if (!this.frame || this.hidden) return false
    const caption = this.frame.captionHeight, review = this.frame.reviewHeight
    if (!caption) return false
    const changed = caption !== this.captionHeight || review !== this.reviewHeight
    this.measured = { caption, review }
    return changed
  }
  get paintSurface() { return this.mount().paintSurface }
  open(event) { this.mount().open(event) }
  markSurface(selected) { this.frame?.markSurface(selected) }

  captionAtWidth(width) {
    if (this.textWidth !== width) {
      this.textWidth = width
      this.measured = null
      const { label, note, reviewNote, snapshot } = this.item
      const lines = textLines(reviewNote, Math.max(1, Math.min(80, Math.floor(width / 12))))
      this.estimatedReview = lines ? 18 + 29 * lines : 0
      this.estimatedCaption = 12 + 33 * textLines(label, Math.max(1, Math.floor(width / 16))) +
        (note ? 4 + 27 * textLines(note, Math.max(1, Math.floor(width / 12))) : 0) +
        (snapshot?.baseline ? 31 : 0)
    }
    return this.captionHeight
  }

  place(card, column, offset, hidden, slotWidth) {
    this.captionAtWidth(this.customWidth ?? card.width)
    this.placement = [card, column, offset, hidden, slotWidth]
    this.hidden = hidden
    if (this.frame) {
      this.frame.place(...this.placement)
      if (!hidden && !this.measured) this.measure?.(this)
    }
    this.bounds = this.frame?.bounds ?? {
      x: card.x + card.width + this.gap + (slotWidth + this.gap) * (column - 1),
      y: card.y + offset, width: card.width, height: card.height, labelHeight: card.labelHeight,
    }
  }

  placeIn(parent) {
    this.parent = parent
    this.frame?.placeIn(parent)
  }

  updateSnapshot(item) {
    if (this.item.label !== item.label || this.item.note !== item.note ||
        this.item.reviewNote !== item.reviewNote || this.item.snapshot?.baseline !== item.snapshot?.baseline) this.textWidth = null
    this.item = item
    this.frame?.updateSnapshot(item)
  }

  setPreviewOrigin(origin) {
    this.item.origin = origin
    this.frame?.setPreviewOrigin(origin)
  }
}

// Positions are in canvas coordinates. Rebuild on layout changes, then look up
// just the intersecting cells on camera moves. A desktop frame spans a few cells.
export class VariantWindow {
  mounted = new Set()
  cells = new Map()
  eager = []

  rebuild(frames) {
    this.overview?.invalidate()
    this.maxWidth = 0
    this.count = 0
    this.cells.clear()
    this.eager = []
    for (const frame of frames) {
      if (!(frame instanceof WindowedVariant)) {
        this.eager.push(frame)
        continue
      }
      this.count++
      if (frame.hidden) continue
      const { x, y, width, height, labelHeight } = frame.bounds
      this.maxWidth = Math.max(this.maxWidth, width)
      this.cellsIn(x, y + labelHeight - frame.captionHeight, x + width, y + height + labelHeight + frame.reviewHeight, key => {
        let bucket = this.cells.get(key)
        if (!bucket) this.cells.set(key, bucket = [])
        bucket.push(frame)
      })
    }
    if (this.count >= overviewMinimum) this.overview?.prepare()
    else this.overview?.clear()
  }

  cellsIn(left, top, right, bottom, visit) {
    const size = 2048
    for (let x = Math.floor(left / size); x <= Math.floor(right / size); x++) {
      for (let y = Math.floor(top / size); y <= Math.floor(bottom / size); y++) visit(x + ',' + y)
    }
  }

  intersect(left, top, right, bottom) {
    const frames = new Set()
    this.cellsIn(left, top, right, bottom, key => {
      for (const frame of this.cells.get(key) ?? []) {
        const b = frame.bounds
        if (b.x <= right && b.x + b.width >= left && b.y + b.labelHeight - frame.captionHeight <= bottom &&
            b.y + b.labelHeight + b.height + frame.reviewHeight >= top) frames.add(frame)
      }
    })
    return frames
  }

  pictures(view, width, height, expanded, prior, lookahead) {
    if (!this.cells.size && !this.mounted.size) {
      this.overview?.clear()
      return this.eager
    }
    const overview = this.overview
    const pixelWidth = this.maxWidth * view.scale * (globalThis.devicePixelRatio || 1)
    if (expanded && overview && this.count >= overviewMinimum && pixelWidth <= (overview.region ? 340 : 280) &&
        overview.render(view, width, height, this)) {
      return this.eager.concat(Array.from(this.mounted, handle => handle.frame))
    }
    let wanted = new Set()
    if (expanded) {
      const marginX = Math.min(1800, width / view.scale)
      const marginY = Math.min(1200, height / view.scale)
      let left = -view.x / view.scale
      let top = -view.y / view.scale
      let right = (width - view.x) / view.scale
      let bottom = (height - view.y) / view.scale
      if (lookahead > 0) {
        const maxX = (right - left) * 0.35
        const maxY = (bottom - top) * 0.35
        left -= Math.min(maxX, Math.max(0, -prior.x / prior.scale - left) * lookahead)
        top -= Math.min(maxY, Math.max(0, -prior.y / prior.scale - top) * lookahead)
        right += Math.min(maxX, Math.max(0, right - (width - prior.x) / prior.scale) * lookahead)
        bottom += Math.min(maxY, Math.max(0, bottom - (height - prior.y) / prior.scale) * lookahead)
      }
      left -= marginX
      top -= marginY
      right += marginX
      bottom += marginY
      wanted = this.intersect(left, top, right, bottom)
    }
    for (const frame of this.mounted) if (!wanted.has(frame)) frame.release()
    // The enlarged overview remains under incoming cards during a pinch.
    // Give a big change in detail several paints without delaying a small
    // close-up or keyboard traversal.
    const promoteInBatches = overview?.canvas.isConnected
    const deadline = promoteInBatches ? performance.now() + 3 : Infinity
    let mountedOne = false
    let pending = false
    for (const frame of wanted) {
      if (frame.frame) continue
      if (mountedOne && promoteInBatches && performance.now() >= deadline) { pending = true; break }
      frame.mount()
      mountedOne = true
    }
    if (pending) {
      overview.promoting = true
      overview.update()
    } else if (overview?.canvas.isConnected) overview.clear()
    return this.eager.concat(Array.from(this.mounted, handle => handle.frame))
  }
}
