// Canvas mode of the Design System Sheet: drag or scroll to pan, pinch or Command/Control-scroll
// to zoom, sharing the workspace's #zoom-preset readout in the Inspector header. Grid mode scrolls natively.
const minScale = 0.01
const maxScale = 2
const pinchSensitivity = 0.0225
const interactive = 'button, input, select, textarea, a, label, [contenteditable]'

export function createSheetCanvas({ stage, plane, zoomSelect, onPanStart }) {
  const camera = { x: 0, y: 0, scale: 1 }
  const presetScales = new Set(Array.from(zoomSelect?.options ?? [], option => option.value))
  let active = false
  let enabled = false

  function syncZoom() {
    if (!active || !enabled || !zoomSelect) return
    const percent = Math.round(camera.scale * 100) + '%'
    if (zoomSelect.options[0] && zoomSelect.options[0].textContent !== percent) zoomSelect.options[0].textContent = percent
    const preset = presetScales.has(String(camera.scale)) ? String(camera.scale) : 'current'
    if (zoomSelect.value !== preset) zoomSelect.value = preset
  }

  let glide = 0
  function apply(gliding = false) {
    clearTimeout(glide)
    plane.toggleAttribute('data-gliding', gliding)
    if (gliding) glide = setTimeout(() => plane.removeAttribute('data-gliding'), 360)
    plane.style.transform = enabled ? `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})` : ''
    stage.style.setProperty('--ds-zoom', String(camera.scale))
    syncZoom()
  }

  function zoomAt(scale, x, y) {
    const next = Math.min(maxScale, Math.max(minScale, scale))
    camera.x = x - (x - camera.x) * (next / camera.scale)
    camera.y = y - (y - camera.y) * (next / camera.scale)
    camera.scale = next
    apply()
  }

  function fit() {
    const width = plane.offsetWidth, height = plane.offsetHeight
    if (!width || !height) return
    const scale = Math.min(1, Math.max(minScale, Math.min((stage.clientWidth - 32) / width, (stage.clientHeight - 32) / height)))
    Object.assign(camera, { scale, x: Math.max(16, (stage.clientWidth - width * scale) / 2), y: 16 })
    apply()
  }

  zoomSelect?.addEventListener('change', () => {
    if (!active || !enabled) return
    if (zoomSelect.value === 'fit') fit()
    else zoomAt(Number(zoomSelect.value), stage.clientWidth / 2, stage.clientHeight / 2)
  })

  stage.addEventListener('wheel', event => {
    if (!enabled) {
      // Grid mode scrolls the stage; a pinch must not zoom the whole page instead.
      if (event.ctrlKey) event.preventDefault()
      return
    }
    event.preventDefault()
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientHeight : 1
    const rect = stage.getBoundingClientRect()
    if (event.ctrlKey || event.metaKey) {
      const delta = Math.max(-24, Math.min(24, event.deltaY * unit))
      zoomAt(camera.scale * Math.exp(-delta * pinchSensitivity), event.clientX - rect.left, event.clientY - rect.top)
      return
    }
    onPanStart?.()
    camera.x -= event.deltaX * unit
    camera.y -= event.deltaY * unit
    apply()
  }, { passive: false })

  // Drag empty space, a board or a card to pan. A short press still clicks.
  stage.addEventListener('pointerdown', event => {
    if (!enabled || !(event.button === 0 || event.button === 1)) return
    if (event.button === 0 && event.target.closest?.(interactive)) return
    const start = { x: event.clientX, y: event.clientY, cx: camera.x, cy: camera.y }
    let panning = false
    function move(next) {
      if (next.pointerId !== event.pointerId) return
      const dx = next.clientX - start.x, dy = next.clientY - start.y
      if (!panning && Math.hypot(dx, dy) < 4) return
      if (!panning) {
        panning = true
        stage.setPointerCapture(event.pointerId)
        stage.toggleAttribute('data-panning', true)
        onPanStart?.()
      }
      camera.x = start.cx + dx
      camera.y = start.cy + dy
      apply()
    }
    function end(next) {
      if (next.pointerId !== event.pointerId) return
      stage.removeEventListener('pointermove', move)
      stage.removeEventListener('pointerup', end)
      stage.removeEventListener('pointercancel', end)
      stage.removeAttribute('data-panning')
      if (!panning) return
      // The click that ends a drag must not select a card; drop the guard if no click follows.
      const swallow = click => click.stopPropagation()
      stage.addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => stage.removeEventListener('click', swallow, { capture: true }))
    }
    stage.addEventListener('pointermove', move)
    stage.addEventListener('pointerup', end)
    stage.addEventListener('pointercancel', end)
    if (event.button === 1) event.preventDefault()
  })

  // Keyboard focus on a control outside the stage (above or left too, which no scroll reaches) pans to it.
  stage.addEventListener('focusin', event => {
    if (!enabled) return
    const box = event.target.getBoundingClientRect(), view = stage.getBoundingClientRect(), margin = 24
    const shift = (start, end, low, high) => start < low ? low - start + margin : end > high ? high - end - margin : 0
    const dx = shift(box.left, box.right, view.left, view.right), dy = shift(box.top, box.bottom, view.top, view.bottom)
    if (!dx && !dy) return
    camera.x += dx
    camera.y += dy
    apply()
  })

  // Keyboard focus can scroll the clipped stage; move the camera instead so the plane stays put.
  stage.addEventListener('scroll', () => {
    if (!enabled || (!stage.scrollLeft && !stage.scrollTop)) return
    camera.x -= stage.scrollLeft
    camera.y -= stage.scrollTop
    stage.scrollLeft = stage.scrollTop = 0
    apply()
  })

  // Glides to a plane-space box unless it is already visible inside the stage.
  function reveal(box) {
    if (!enabled) return
    const x1 = camera.x + box.x * camera.scale, y1 = camera.y + box.y * camera.scale
    const x2 = x1 + box.width * camera.scale, y2 = y1 + box.height * camera.scale
    if (x1 >= 0 && y1 >= 0 && x2 <= stage.clientWidth && y2 <= stage.clientHeight) return
    const margin = 32, width = stage.clientWidth - margin * 2, height = stage.clientHeight - margin * 2
    camera.scale = Math.max(minScale, Math.min(camera.scale, width / box.width, height / box.height))
    camera.x = margin + (width - box.width * camera.scale) / 2 - box.x * camera.scale
    camera.y = margin + (height - box.height * camera.scale) / 2 - box.y * camera.scale
    apply(true)
  }

  apply()
  function syncMode() {
    document.body.toggleAttribute('data-design-system-canvas', active && enabled)
    apply()
  }
  return {
    fit,
    reveal,
    get camera() { return { ...camera } },
    setActive(on) {
      active = on
      syncMode()
    },
    setEnabled(on) {
      enabled = on
      if (on) stage.scrollLeft = stage.scrollTop = 0
      syncMode()
    },
  }
}
