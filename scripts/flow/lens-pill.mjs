// The top-right [Canvas | Grid] pill with its Grid-mode 1–3 column slider.
// Variant review and the Design System Sheet share it, so both look and behave alike.
const CANVAS_LENS_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="2.5" width="4.5" height="4" rx="1"/><rect x="9.5" y="9.5" width="4.5" height="4" rx="1"/><path d="M6.5 4.5H9a1.5 1.5 0 0 1 1.5 1.5v3.5"/></svg>'
const GRID_LENS_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="2.2" width="4.6" height="4.6" rx="1"/><rect x="9.2" y="2.2" width="4.6" height="4.6" rx="1"/><rect x="2.2" y="9.2" width="4.6" height="4.6" rx="1"/><rect x="9.2" y="9.2" width="4.6" height="4.6" rx="1"/></svg>'
const SINGLE_SVG = '<svg viewBox="0 0 14 14" aria-hidden="true"><rect x="2" y="2.5" width="10" height="9" rx="1.5"/></svg>'
const MULTI_SVG = '<svg viewBox="0 0 14 14" aria-hidden="true"><rect x="1.5" y="2.5" width="2.8" height="9" rx="0.8"/><rect x="5.6" y="2.5" width="2.8" height="9" rx="0.8"/><rect x="9.7" y="2.5" width="2.8" height="9" rx="0.8"/></svg>'

function iconButton(ui, className, label, svg) {
  const button = ui.element('button', className)
  button.type = 'button'
  button.setAttribute('aria-label', label)
  button.title = label
  button.innerHTML = svg
  return button
}

export function createColumnSlider(ui, element, { defaultColumns = 1, storageKey = 'inspectorVariantReviewColumns' } = {}) {
  const host = ui.element('div', 'vr-column-slider')
  const single = iconButton(ui, 'vr-col-icon', '1 column', SINGLE_SVG)
  const input = ui.element('input', 'li-color-slider vr-col-range')
  input.type = 'range'
  input.min = '1'
  input.max = '3'
  input.step = '1'
  input.setAttribute('aria-label', 'Grid columns')
  const multi = iconButton(ui, 'vr-col-icon', '3 columns', MULTI_SVG)
  host.append(single, input, multi)

  let columns = 1
  function setColumns(value, persist = false) {
    const parsed = Number(value)
    columns = Number.isFinite(parsed) ? Math.min(3, Math.max(1, Math.round(parsed))) : 1
    input.value = String(columns)
    input.setAttribute('aria-valuetext', columns === 1 ? '1 column' : `${columns} columns`)
    element.setAttribute('data-columns', String(columns))
    element.style.setProperty('--review-columns', String(columns))
    if (persist) {
      try { sessionStorage.setItem(storageKey, String(columns)) } catch { /* Keep active setting. */ }
    }
  }

  let saved = null
  try { saved = sessionStorage.getItem(storageKey) } catch { /* Ignore storage errors. */ }
  setColumns(saved && saved !== 'auto' ? saved : defaultColumns)

  input.addEventListener('input', () => setColumns(input.value, true))
  single.addEventListener('click', () => setColumns(1, true))
  multi.addEventListener('click', () => setColumns(3, true))

  return {
    host,
    get value() { return columns },
    setColumns: value => setColumns(value, true),
  }
}

export function createLensPill(ui, element, { onChooseLens, columns = {} }) {
  const pill = ui.element('div', 'vr-lens-pill')
  pill.hidden = true
  const seg = ui.element('div', 'vr-lens-seg')
  seg.setAttribute('role', 'group')
  seg.setAttribute('aria-label', 'View mode')
  const canvasBtn = iconButton(ui, 'vr-lens-btn', 'Canvas view', CANVAS_LENS_SVG)
  const gridBtn = iconButton(ui, 'vr-lens-btn', 'Grid view', GRID_LENS_SVG)
  seg.append(canvasBtn, gridBtn)
  const sep = ui.element('span', 'vr-lens-sep')
  const columnSlider = createColumnSlider(ui, element, columns)
  pill.append(seg, sep, columnSlider.host)
  let currentLens = 'canvas'
  function setLens(lens) {
    currentLens = lens === 'grid' ? 'grid' : 'canvas'
    canvasBtn.setAttribute('aria-pressed', String(currentLens === 'canvas'))
    gridBtn.setAttribute('aria-pressed', String(currentLens === 'grid'))
    sep.hidden = columnSlider.host.hidden = currentLens !== 'grid'
  }
  setLens('canvas')
  canvasBtn.addEventListener('click', () => { if (currentLens !== 'canvas') onChooseLens('canvas') })
  gridBtn.addEventListener('click', () => { if (currentLens !== 'grid') onChooseLens('grid') })
  return { pill, columnSlider, setLens, setVisible(visible) { pill.hidden = !visible }, get lens() { return currentLens } }
}
