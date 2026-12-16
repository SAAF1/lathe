import { positionOnCanvas } from './render-frames.mjs'

export const sectionColumns = 3
export const sectionPadding = 40
export const sectionBounds = new WeakMap()
// Vertical space a top-level section reserves under its title for its summary.
const summarySpaces = new WeakMap()
const summaryGap = 12
const summaryLine = 35

export function sectionSummarySpace(section) {
  return summarySpaces.get(section) ?? 0
}

// One quiet plain-English line under a top-level title. Returns true when the
// text changed, so the caller can lay the board out again.
function syncSummary(section, text) {
  const surface = section.firstElementChild
  let summary = surface.querySelector(':scope > .variant-section-summary')
  if (!text) {
    if (!summary) return false
    summary.remove()
    summarySpaces.delete(section)
    return true
  }
  if (summary?.textContent === text) return false
  if (!summary) {
    summary = document.createElement('p')
    summary.className = 'variant-section-summary'
    surface.querySelector(':scope > h2').after(summary)
  }
  summary.textContent = text
  // An estimate until the first layout measures it at the section's width.
  summarySpaces.set(section, Math.ceil(text.length / 55) * summaryLine + summaryGap)
  return true
}

function summaryText(summaryOf, name) {
  const problem = summaryOf?.(name)?.problem
  return typeof problem === 'string' ? problem.trim() : ''
}

export function variantSectionName(item, frame) {
  return item.section || (frame.label || 'Screen') + ' variants'
}

export function variantFocusButton(name, open) {
  const button = window.LocalhostInspector.action('Focus ' + name + ' on canvas', 'openOccurrences', event => {
    event.stopPropagation()
    open()
  })
  button.classList.add('variant-section-focus')
  button.title = button.getAttribute('aria-label')
  return button
}

// A single unusually wide or tall section can itself exceed CSS layout
// limits. Only draw the part around the camera, retaining the full model box.
function sectionExtent(style, side, size, axis, start, end) {
  if (end - start <= 2 ** 23) {
    style[size] = end - start + 'px'
    return
  }
  const local = value => 'clamp(-8388608, ' + value + ' - var(--canvas-origin-' + axis + ', 0), 8388608)'
  style[side] = 'calc(' + local(start) + ' * 1px)'
  style[size] = 'calc((' + local(end) + ' - ' + local(start) + ') * 1px)'
}

export function mountVariantSections(map, definitions, framesById, mount, selectSection, relayout, focusSection, summaryOf) {
  const groups = new Map()
  for (const item of definitions) {
    if (!framesById.has(item?.anchor)) continue
    const name = variantSectionName(item, framesById.get(item.anchor))
    const key = JSON.stringify([item.anchor, name])
    if (!groups.has(key)) groups.set(key, { name, items: [] })
    groups.get(key).items.push(item)
  }

  const existing = new Map(Array.from(map.querySelectorAll('.variant-section'), section => [section.dataset.sectionKey, section]))
  const sections = []
  function mountGroup(parent, path, items, depth) {
    const name = path.at(-1)
    const key = 'section:' + JSON.stringify([items[0].anchor, ...path])
    let section = existing.get(key)
    existing.delete(key)
    if (!section) {
      section = document.createElement('section')
      section.className = 'variant-section'
      section.dataset.fill = depth % 2 ? 'inset' : 'base'
      section.setAttribute('aria-label', name)
      section.dataset.sectionKey = key
      section.dataset.anchor = items[0].anchor
      const surface = document.createElement('div')
      surface.className = 'variant-section-surface'
      const heading = document.createElement('h2')
      heading.setAttribute('aria-label', name)
      const title = document.createElement('button')
      title.type = 'button'
      title.textContent = name
      title.setAttribute('aria-pressed', 'false')
      heading.append(title)
      surface.addEventListener('click', () => selectSection?.(section.dataset.sectionKey))
      surface.append(heading)
      section.append(surface)
      parent.append(section)
    }
    const surface = section.firstElementChild
    const branches = Map.groupBy(items, item => item.sectionPath?.[depth])
    const canFold = items.length > sectionColumns || branches.size > 1
    let toggle = surface.querySelector('.section-disclosure')
    if (canFold && !toggle) {
      toggle = document.createElement('button')
      toggle.type = 'button'
      toggle.className = 'section-disclosure'
      const sync = () => {
        const collapsed = section.hasAttribute('data-collapsed')
        toggle.setAttribute('aria-expanded', String(!collapsed))
        toggle.setAttribute('aria-label', (collapsed ? 'Expand ' : 'Collapse ') + name + ' rows')
        toggle.textContent = collapsed ? '▸' : '▾'
      }
      toggle.onclick = event => {
        event.stopPropagation()
        section.toggleAttribute('data-collapsed')
        sync()
        relayout()
      }
      sync()
      surface.firstElementChild.insertBefore(toggle, surface.querySelector('.variant-section-focus'))
    } else if (!canFold) {
      toggle?.remove()
      section.removeAttribute('data-collapsed')
    }
    if (!depth && !surface.querySelector('.variant-section-focus')) {
      surface.firstElementChild.append(variantFocusButton(name, () => focusSection(key.slice('section:'.length))))
    }
    if (!depth) syncSummary(section, summaryText(summaryOf, name))
    const frames = []
    const children = []
    for (const [child, entries] of branches) {
      if (child) {
        const group = mountGroup(section, [...path, child], entries, depth + 1)
        if (group) children.push(group)
      } else {
        for (const item of entries) {
          const frame = mount(section, item)
          if (frame) frames.push(frame)
        }
      }
    }
    if (!frames.length && !children.length) {
      section.remove()
      return
    }
    const group = { surface, frames, children, section: depth ? null : section, name }
    sections.push(group)
    return group
  }
  for (const { name, items } of groups.values()) {
    if (items.length === 1 && !items[0].section) mount(map, items[0])
    else mountGroup(map, [name], items, 0)
  }
  for (const section of existing.values()) section.remove()
  // The groups stay in document order for Layers and keyboard navigation.
  // Only draw section chrome near the camera on a large board.
  map.toggleAttribute('data-window-sections', sections.length >= 100)
  let covered
  function updateVisibility(view, width, height) {
    if (sections.length < 100 || width <= 0 || height <= 0) return
    const w = width / view.scale, h = height / view.scale
    const left = -view.x / view.scale, top = -view.y / view.scale
    const right = left + w, bottom = top + h
    if (covered && left >= covered.left && top >= covered.top &&
        right <= covered.right && bottom <= covered.bottom && w >= covered.width / 2) return
    // Keep another viewport ready for panning, fast pinches and clipped rows.
    covered = { left: left - w / 2, top: top - h / 2, right: right + w / 2, bottom: bottom + h / 2, width: w }
    for (const group of sections) {
      const b = group.bounds
      const visible = Boolean(b && b.right >= left - w && b.left <= right + w &&
        b.bottom >= top - h && b.top - 60 <= bottom + h)
      if (group.inView === visible) continue
      group.inView = visible
      group.surface.toggleAttribute('data-in-view', visible)
    }
  }
  let measuring = false
  function layout() {
    covered = undefined
    // Children come first. Read each caption and review once, then write all
    // surfaces together so a section never forces layout to measure its neighbor.
    for (const group of sections) {
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
      for (const frame of group.frames) {
        if (frame.hidden) continue
        const bounds = frame.bounds
        const y = bounds.y + bounds.labelHeight
        left = Math.min(left, bounds.x)
        right = Math.max(right, bounds.x + bounds.width)
        top = Math.min(top, y - Math.max(52, frame.captionHeight))
        bottom = Math.max(bottom, y + bounds.height + frame.reviewHeight)
      }
      for (const child of group.children) {
        if (!child.bounds) continue
        left = Math.min(left, child.bounds.left)
        top = Math.min(top, child.bounds.top - 60)
        right = Math.max(right, child.bounds.right)
        bottom = Math.max(bottom, child.bounds.bottom)
      }
      const padding = sectionPadding
      if (group.section) top -= sectionSummarySpace(group.section)
      group.bounds = left === Infinity ? null : {
        left: left - padding, top: top - padding,
        right: right + padding, bottom: bottom + padding,
      }
    }
    for (const { surface, bounds } of sections) {
      sectionBounds.set(surface, bounds)
      surface.hidden = !bounds
      if (!bounds) continue
      positionOnCanvas(surface, bounds.left, bounds.top)
      sectionExtent(surface.style, 'left', 'width', 'x', bounds.left, bounds.right)
      sectionExtent(surface.style, 'top', 'height', 'y', bounds.top, bounds.bottom)
    }
    // Measure each summary at its drawn width; a changed height moves the
    // section's cards once more. Off-screen chrome keeps its last height.
    let changed = false
    for (const { section } of sections) {
      const summary = section?.firstElementChild.querySelector(':scope > .variant-section-summary')
      const height = summary?.offsetHeight
      if (!height) continue
      const space = height + summaryGap
      if (space !== summarySpaces.get(section)) {
        summarySpaces.set(section, space)
        changed = true
      }
    }
    if (changed && !measuring) {
      measuring = true
      try { relayout() } finally { measuring = false }
    }
  }
  // Review context arrives after the board; true when any summary changed.
  function syncSummaries() {
    let changed = false
    for (const { section, name } of sections) {
      if (section?.isConnected && syncSummary(section, summaryText(summaryOf, name))) changed = true
    }
    return changed
  }
  return Object.assign(layout, { updateVisibility, syncSummaries })
}
