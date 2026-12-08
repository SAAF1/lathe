// The resizable divider between the sidebar's top pane and its Layers pane. File mode splits
// Variants from Layers; Variables mode splits the Design system sources from their Layers.
export function createPaneSplit(ui, { pane, top, label, storageKey, defaultHeight = 180 }) {
  const split = ui.element('div', 'variant-split')
  split.tabIndex = 0
  split.setAttribute('role', 'separator')
  split.setAttribute('aria-label', label)
  split.setAttribute('aria-orientation', 'horizontal')
  let height = defaultHeight
  try { height = Number(sessionStorage.getItem(storageKey)) || height } catch {}

  function resize(next, save = false) {
    const minimum = Math.min(80, Math.floor(pane.clientHeight / 3))
    const maximum = Math.max(minimum, pane.clientHeight - 180)
    const value = Math.round(Math.max(minimum, Math.min(next, maximum)))
    top.style.flex = 'none'
    top.style.height = value + 'px'
    split.setAttribute('aria-valuemin', String(minimum))
    split.setAttribute('aria-valuemax', String(maximum))
    split.setAttribute('aria-valuenow', String(value))
    if (save) {
      height = value
      try { sessionStorage.setItem(storageKey, String(value)) } catch {}
    }
  }

  let dragY = 0
  let startHeight = 0
  split.onpointerdown = event => {
    if (event.button !== 0) return
    dragY = event.clientY
    startHeight = top.offsetHeight
    split.setPointerCapture(event.pointerId)
    split.focus({ preventScroll: true })
    event.preventDefault()
  }
  split.onpointermove = event => {
    if (split.hasPointerCapture(event.pointerId)) resize(startHeight + event.clientY - dragY, true)
  }
  split.onkeydown = event => {
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
    event.preventDefault()
    resize(top.offsetHeight + (event.key === 'ArrowDown' ? 8 : -8), true)
  }
  new ResizeObserver(() => { if (pane.clientHeight && !split.hidden) resize(height) }).observe(pane)
  return { element: split, apply: () => resize(height) }
}
