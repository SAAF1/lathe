// At deep zoom, thousands of saved frames can fit in a few million screen pixels.
// Paint that region once and let the normal map transform move it between updates.
import { positionOnCanvas } from './render-frames.mjs'

export class VariantOverview {
  constructor(map, update) {
    this.map = map
    this.update = update
    this.images = new Map()
    this.failed = new Set()
    this.loading = new Set()
    this.smallImages = new Map()
    this.loadingSmall = new Set()
    this.smallJobs = new Map()
    this.visibleSmall = new Set()
    this.drawn = new Set()
    this.refined = new Set()
    this.canvas = document.createElement('canvas')
    this.canvas.className = 'variant-overview'
    this.canvas.setAttribute('aria-hidden', 'true')
  }

  prepare() {
    if (this.requested) return
    this.requested = true
    fetch('./variant-previews/overview.json').then(async response => {
      if (!response.ok) return
      const value = await response.json()
      if (value.version !== 1 || value.slot !== 64 || value.columns !== 16 || value.rows !== 16 ||
          !Array.isArray(value.sheets) || !value.sheets.every(s => /^[a-f0-9]{64}$/.test(s)) || !value.images) return
      this.atlas = value
      this.update()
    }).catch(() => {})
  }

  invalidate() {
    this.dirty = true
    this.jobs = null
    this.smallJobs.clear()
  }

  clear() {
    this.invalidate()
    this.region = null
    this.visibleSmall.clear()
    this.promoting = false
    this.drawn.clear()
    this.refined.clear()
    if (this.canvas.isConnected) {
      this.canvas.remove()
      this.canvas.width = this.canvas.height = 0
    }
  }

  load(sheet) {
    const image = new Image()
    this.loading.add(sheet)
    image.src = './variant-previews/' + this.atlas.sheets[sheet] + '.webp'
    image.decode().then(() => {
      if (image.naturalWidth !== 1024 || image.naturalHeight !== 1024) throw Error('Invalid overview sheet')
      if (!this.region) return
      this.images.set(sheet, image)
      if (this.images.size > 16) this.images.delete(this.images.keys().next().value)
      this.paint(sheet, image)
    }).catch(() => {
      this.failed.add(sheet)
      this.invalidate()
      this.update()
    }).finally(() => {
      this.loading.delete(sheet)
      this.pump()
    })
  }

  pump() {
    if (!this.jobs) return
    for (const sheet of this.jobs.keys()) {
      if (this.loading.size >= 2) break
      if (!this.loading.has(sheet) && !this.failed.has(sheet)) this.load(sheet)
    }
    // Bound both queues independently. A slow sheet must not block a visible
    // card's refinement, and changing the viewport replaces queued requests.
    for (const key of this.smallJobs.keys()) {
      if (this.loadingSmall.size >= 4) break
      if (!this.loadingSmall.has(key)) void this.loadSmall(key)
    }
  }

  async loadSmall(key) {
    this.loadingSmall.add(key)
    const image = new Image()
    image.src = './variant-previews/' + key + '.webp'
    try {
      await image.decode()
      const frames = this.smallJobs.get(key)
      if (frames) {
        this.paintSmall(image, frames)
        // A crowded viewport can use more than 128 pictures. Its painted
        // pixels survive even when there is no spare slot for the decoder.
        if (this.smallImages.size >= 128) {
          for (const cached of this.smallImages.keys()) {
            if (!this.visibleSmall.has(cached)) { this.smallImages.delete(cached); break }
          }
        }
        if (this.smallImages.size < 128) this.smallImages.set(key, image)
      }
    } catch {
      // A missing refinement leaves the atlas tile in place.
    } finally {
      this.loadingSmall.delete(key)
      this.smallJobs.delete(key)
      this.pump()
    }
  }

  paintSmall(image, frames) {
    const { left, top, sx, sy } = this.region
    const ctx = this.canvas.getContext('2d')
    for (const frame of frames) {
      if (!this.drawn.has(frame)) continue
      const b = frame.bounds
      ctx.drawImage(image, (b.x - left) * sx, (b.y + b.labelHeight - top) * sy, b.width * sx, b.height * sy)
      this.refined.add(frame)
    }
  }

  paint(sheet, image) {
    const frames = this.jobs?.get(sheet)
    if (!frames) return
    this.jobs.delete(sheet)
    const ctx = this.canvas.getContext('2d')
    const { left, top, sx, sy } = this.region
    for (const frame of frames) {
      const b = frame.bounds
      if (!this.drawn.has(frame) || this.refined.has(frame)) continue
      const key = frame.item.snapshot.small
      const slot = this.atlas.images[key][1]
      ctx.drawImage(image, (slot % 16) * 64, Math.floor(slot / 16) * 64, 64, 64,
        (b.x - left) * sx, (b.y + b.labelHeight - top) * sy, b.width * sx, b.height * sy)
    }
  }

  covers(view, width, height) {
    const r = this.region
    if (!r) return false
    const x = -view.x / view.scale, y = -view.y / view.scale
    return x >= r.left && y >= r.top && x + width / view.scale <= r.right &&
      y + height / view.scale <= r.bottom && view.scale >= r.scale * .7 && view.scale <= r.scale * 1.35
  }

  render(view, width, height, index) {
    if (!this.atlas || !width || !height) return false
    const pixelsPerUnit = view.scale * (globalThis.devicePixelRatio || 1)
    const prior = this.region
    const sameTier = prior && (pixelsPerUnit === prior.pixelsPerUnit ||
      Math.max(prior.pixelsPerUnit, pixelsPerUnit) * index.maxWidth <= 96)
    if (!this.dirty && !this.promoting && sameTier && this.covers(view, width, height)) return true
    this.promoting = false
    const s = view.scale
    const w = width * 1.4 / s, h = height * 1.4 / s
    const scale = Math.min(devicePixelRatio, 2, 4096 / Math.max(width * 1.4, height * 1.4))
    const canvas = this.canvas
    const pixelsX = Math.max(1, Math.ceil(width * 1.4 * scale))
    const pixelsY = Math.max(1, Math.ceil(height * 1.4 * scale))
    const sx = pixelsX / w, sy = pixelsY / h
    const left = Math.floor((-view.x - width * .2) / s * sx) / sx
    const top = Math.floor((-view.y - height * .2) / s * sy) / sy
    const scroll = !this.dirty && sameTier && prior.sx === sx && prior.sy === sy && canvas.width === pixelsX &&
      canvas.height === pixelsY && left < prior.right && left + w > prior.left &&
      top < prior.bottom && top + h > prior.top
    const previous = this.drawn
    const previousRefined = this.refined
    const frames = index.intersect(left, top, left + w, top + h)
    const jobs = new Map()
    const smallJobs = new Map()
    const cachedSmall = new Map()
    this.visibleSmall.clear()
    this.drawn = new Set()
    this.refined = new Set()
    const ordinary = new Set()
    for (const frame of frames) {
      const entry = this.atlas.images[frame.item.snapshot?.small]
      if (!entry || !Number.isInteger(entry[1]) || entry[1] < 0 || entry[1] >= 256 ||
          !this.atlas.sheets[entry[0]] || this.failed.has(entry[0]) || (frame.frame && !frame.frame.canRelease)) {
        ordinary.add(frame)
        continue
      }
      this.drawn.add(frame)
      const b = frame.bounds
      const copied = scroll && previous.has(frame) && !this.jobs?.has(entry[0]) && b.x >= prior.left &&
          b.y + b.labelHeight >= prior.top && b.x + b.width <= prior.right &&
          b.y + b.labelHeight + b.height <= prior.bottom
      if (pixelsPerUnit * b.width > 96) {
        const key = frame.item.snapshot.small
        const x = view.x + b.x * s, y = view.y + (b.y + b.labelHeight) * s
        if (x < width && x + b.width * s > 0 && y < height && y + b.height * s > 0) this.visibleSmall.add(key)
        if (copied && previousRefined.has(frame)) this.refined.add(frame)
        else {
          const targets = this.smallImages.has(key) ? cachedSmall : smallJobs
          if (!targets.has(key)) targets.set(key, [])
          targets.get(key).push(frame)
        }
      }
      if (copied) continue
      if (!jobs.has(entry[0])) jobs.set(entry[0], [])
      jobs.get(entry[0]).push(frame)
    }
    if (!this.drawn.size) return false
    // Keep live apps, focused surfaces and pictures missing from this atlas
    // on their ordinary path, including a single newly edited frame.
    for (const frame of index.mounted) if (!ordinary.has(frame)) frame.release()
    for (const frame of ordinary) frame.mount()
    // Reuse already-composited pixels on a pan. Align origins to a bitmap
    // pixel so a sequence of pans cannot repeatedly blur the old contents.
    if (scroll) {
      const ctx = canvas.getContext('2d')
      ctx.globalCompositeOperation = 'copy'
      ctx.drawImage(canvas, Math.round((prior.left - left) * sx), Math.round((prior.top - top) * sy))
      ctx.globalCompositeOperation = 'source-over'
    } else {
      canvas.width = pixelsX
      canvas.height = pixelsY
    }
    canvas.style.width = w + 'px'
    canvas.style.height = h + 'px'
    positionOnCanvas(canvas, left, top)
    if (!canvas.isConnected) this.map.append(canvas)
    this.region = { left, top, right: left + w, bottom: top + h, sx, sy, scale: s, pixelsPerUnit }
    this.dirty = false
    this.jobs = jobs
    this.smallJobs = smallJobs
    const ctx = canvas.getContext('2d')
    for (const [sheet, frames] of jobs) {
      const image = this.images.get(sheet)
      if (image) {
        this.images.delete(sheet)
        this.images.set(sheet, image)
        this.paint(sheet, image)
      } else {
        ctx.fillStyle = '#c9cdd2'
        for (const { bounds: b } of frames) ctx.fillRect((b.x - left) * sx, (b.y + b.labelHeight - top) * sy, b.width * sx, b.height * sy)
      }
    }
    for (const [key, frames] of cachedSmall) {
      const image = this.smallImages.get(key)
      this.smallImages.delete(key)
      this.smallImages.set(key, image)
      this.paintSmall(image, frames)
    }
    this.pump()
    return true
  }

  uncover(frame) {
    if (!this.region || !this.drawn.delete(frame)) return
    const r = this.region, b = frame.bounds
    // A pending sheet must also leave this frame's live surface uncovered.
    const entry = this.atlas.images[frame.item.snapshot?.small]
    if (entry) {
      const [sheet, slot] = entry
      frame.frame.useOverviewPlaceholder('./variant-previews/' + this.atlas.sheets[sheet] + '.webp', slot)
    }
    const x = (b.x - r.left) * r.sx, y = (b.y + b.labelHeight - r.top) * r.sy
    this.canvas.getContext('2d').clearRect(Math.floor(x), Math.floor(y), Math.ceil(b.width * r.sx) + 2, Math.ceil(b.height * r.sy) + 2)
  }
}
