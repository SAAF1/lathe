// Balanced 2D shelves for Canvas mode: frames in a sub-section, sub-sections in a board and
// boards on the plane each wrap at a width near the square root of their area, so the canvas
// grows left to right as well as down. Widths are measured only when the visible frames change
// and are reused on every other render, so a verdict or selection never moves a frame.
const aspect = 1.6
// Small groups read best on one row up to this width; larger groups balance by area.
const wideLimits = { cards: 1320, subs: 2400 }

function target(container, wideLimit) {
  const style = getComputedStyle(container)
  const gap = Number.parseFloat(style.columnGap) || 0
  // Shelf widths are border-box widths, so the container's own padding is added once.
  const padding = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
  let widest = 0, sum = 0, area = 0
  for (const child of container.children) {
    if (child.hidden) continue
    const width = child.offsetWidth + gap, height = child.offsetHeight + gap
    widest = Math.max(widest, width)
    sum += width
    area += width * height
  }
  return Math.ceil(padding + Math.max(widest, Math.sqrt(area * aspect), Math.min(sum, wideLimit)))
}

export function createShelves() {
  const widths = new Map()
  let measured = null

  function setWidth(container) {
    const width = widths.get(container.dataset.shelf)
    if (width) container.style.setProperty('--ds-shelf', width + 'px')
    else container.style.removeProperty('--ds-shelf')
  }

  // Bottom-up: each level is measured on one line once its children have their final widths.
  function measureLevel(containers, wideLimit) {
    for (const container of containers) {
      container.style.removeProperty('--ds-shelf')
      container.toggleAttribute('data-measuring', true)
    }
    const results = containers.map(container => [container.dataset.shelf, target(container, wideLimit)])
    for (const container of containers) container.removeAttribute('data-measuring')
    for (const [key, width] of results) widths.set(key, width)
    for (const container of containers) setWidth(container)
  }

  return {
    // signature names every visible frame; canvas is false in Grid mode, which ignores shelf widths.
    apply(plane, signature, { canvas, viewportWidth }) {
      plane.dataset.shelf = 'plane'
      const all = [...plane.querySelectorAll('[data-shelf]')]
      if (measured === signature || !canvas) {
        for (const container of all) setWidth(container)
        setWidth(plane)
        return
      }
      widths.clear()
      measureLevel(all.filter(node => node.classList.contains('ds-cards')), wideLimits.cards)
      measureLevel(all.filter(node => node.classList.contains('ds-subs')), wideLimits.subs)
      measureLevel([plane], Math.max(1800, viewportWidth * 2.5))
      measured = signature
    },
    reset() { measured = null },
  }
}
