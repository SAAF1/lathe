// Sketches remember which official screen they belong to (`anchorFrame`, or `null` for free space)
// and store coordinates against the reference layout (each URL group as one row, nothing between
// screens; see placeReference in render-frames.mjs). On the canvas, an anchored sketch moves by
// its screen's offset from reference, so row splits, exploration lanes and collapsed sections never
// strand or jump it. Legacy sketches without `anchorFrame` map once from the pre-split layout.
// Guardrail: see docs/decisions/canvas-three-zone-layout.md
import { frameGap } from './render-frames.mjs'

const reach = frameGap

function distance(box, rect) {
  const dx = Math.max(rect.x - (box.x + box.width), box.x - (rect.x + rect.width), 0)
  const dy = Math.max(rect.y - (box.y + box.height), box.y - (rect.y + rect.height), 0)
  return Math.hypot(dx, dy)
}

// Record geometry only: reading a text node's size here would force layout on every board change.
function recordBox({ x, y, dx = 0, dy = 0, width, height }) {
  return { x: x + Math.min(0, dx), y: y + Math.min(0, dy), width: width ?? Math.abs(dx), height: height ?? Math.abs(dy) }
}

const placed = card => ({ x: card.x, y: card.y, width: card.width, height: card.height + card.labelHeight })
const offsetOf = card => card?.reference ? { x: card.x - card.reference.x, y: card.y - card.reference.y } : { x: 0, y: 0 }

// `screens()` returns the board's cards; `isFree(item)` excludes stack children, which their stack places.
export function createSketchAnchors(screens, isFree) {
  const anchors = new WeakMap()

  function nearest(box, rectOf) {
    let best = null
    let bestDistance = reach
    for (const card of screens().values()) {
      const rect = rectOf(card)
      if (!rect) continue
      const gap = distance(box, rect)
      if (gap < bestDistance || (!best && gap === bestDistance)) { best = card; bestDistance = gap }
    }
    return best
  }

  function hasShifted() {
    for (const card of screens().values()) {
      if (card.reference && (card.x !== card.reference.x || card.y !== card.reference.y)) return true
      if (card.legacy && (card.x !== card.legacy.x || card.y !== card.legacy.y)) return true
    }
    return false
  }

  function remember(item, card) {
    anchors.set(item, { id: card?.id ?? null, offset: offsetOf(card), x: item.record.x, y: item.record.y })
  }

  // A sketch the user drew or moved keeps its place on screen and takes the screen it is now near.
  function current(item) {
    const anchor = anchors.get(item)
    if (anchor && anchor.x === item.record.x && anchor.y === item.record.y) return anchor
    if (!isFree(item)) return null
    remember(item, nearest(recordBox(item.record), card => card.reference && placed(card)))
    return anchors.get(item)
  }

  return {
    // Saved coordinates become canvas coordinates. True when the sketch moved.
    fromSaved(item) {
      if (!isFree(item)) return false
      if (Object.hasOwn(item.record, 'anchorFrame')) {
        const id = item.record.anchorFrame
        const card = typeof id === 'string' ? screens().get(id) ?? null : null
        const { x, y } = offsetOf(card)
        item.record.x += x
        item.record.y += y
        remember(item, card)
        return Boolean(x || y)
      }
      // Legacy pre-split sketch: resolve once against where each screen sat before lanes moved below.
      const card = nearest(recordBox(item.record), c => c.legacy ?? c.reference)
      const base = card?.legacy ?? card?.reference
      const x = card && base ? card.x - base.x : 0
      const y = card && base ? card.y - base.y : 0
      item.record.x += x
      item.record.y += y
      remember(item, card)
      return Boolean(x || y)
    },
    saved(item) {
      const anchor = current(item)
      if (!anchor) return item.record
      const shifted = anchor.offset.x || anchor.offset.y
      const persistAnchor = hasShifted() || Object.hasOwn(item.record, 'anchorFrame')
      if (!shifted && !persistAnchor) return item.record
      return {
        ...item.record,
        x: item.record.x - anchor.offset.x,
        y: item.record.y - anchor.offset.y,
        ...(persistAnchor ? { anchorFrame: anchor.id ?? null } : {}),
      }
    },
    // After a board layout: move each anchored sketch by its screen's change. Returns the moved items.
    follow(items) {
      const moved = []
      const cards = screens()
      for (const item of items) {
        if (item.pending) continue
        const anchor = current(item)
        const card = anchor?.id && cards.get(anchor.id)
        if (!card?.reference) continue
        const offset = offsetOf(card)
        const dx = offset.x - anchor.offset.x, dy = offset.y - anchor.offset.y
        if (!dx && !dy) continue
        item.record.x += dx
        item.record.y += dy
        Object.assign(anchor, { offset, x: item.record.x, y: item.record.y })
        moved.push(item)
      }
      return moved
    },
  }
}
