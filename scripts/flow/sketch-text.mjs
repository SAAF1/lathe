export function showText(node, record) {
  const copy = node.firstElementChild
  if (!node.hasAttribute('data-editing')) {
    copy.textContent = textForLayout(record.text)
    node.toggleAttribute('data-empty-text', !record.text)
  }
  node.toggleAttribute('data-fixed-text', record.width !== undefined)
  node.setAttribute('aria-label', record.text.trim().slice(0, 90) || 'Canvas text')
  Object.assign(node.style, {
    width: record.width === undefined ? '' : record.width + 'px',
    height: record.height === undefined ? '' : record.height + 'px',
    fontSize: record.fontSize + 'px',
    fontWeight: record.fontWeight,
    fontFamily: record.typography?.family ?? '',
    lineHeight: record.typography?.lineHeight ?? '',
    letterSpacing: record.typography?.letterSpacing ?? '',
  })
}

function textForLayout(value) {
  return !value || value.endsWith('\n') ? value + '\u200b' : value
}

export function editSketchText(node, record, onFinish, onType) {
  const copy = node.firstElementChild
  const field = document.createElement('textarea')
  field.setAttribute('aria-label', 'Canvas text content')
  field.maxLength = 8000
  field.wrap = record.width === undefined ? 'off' : 'soft'
  field.value = record.text
  node.toggleAttribute('data-editing', true)
  node.append(field)
  let cancelled = false
  field.addEventListener('input', () => {
    copy.textContent = textForLayout(field.value)
    node.toggleAttribute('data-empty-text', !field.value)
    onType()
  })
  field.addEventListener('keydown', event => {
    if (event.isComposing) return
    if (event.key !== 'Escape' && !(event.key === 'Enter' && (event.metaKey || event.ctrlKey))) return
    event.preventDefault()
    event.stopPropagation()
    cancelled = event.key === 'Escape'
    field.blur()
    if (node.isConnected) node.focus({ preventScroll: true })
  })
  field.addEventListener('blur', () => {
    node.removeAttribute('data-editing')
    field.remove()
    onFinish(cancelled ? record.text : field.value)
  }, { once: true })
  field.focus({ preventScroll: true })
  field.setSelectionRange(field.value.length, field.value.length)
  return field
}
