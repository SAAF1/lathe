(() => {
  const ui = window.LocalhostInspector
  const inspectedTargets = new WeakMap()
  const handlers = ['onclick', 'onkeydown', 'oninput', 'onchange', 'onfocus', 'onblur', 'onpointerdown', 'onmouseup']
  const validationAttributes = ['aria-invalid', 'aria-describedby']

  function sameControl(current, next) {
    if (current.nodeType !== next.nodeType) return false
    if (next.nodeType !== Node.ELEMENT_NODE) return true
    if (current.localName !== next.localName || current.namespaceURI !== next.namespaceURI) return false
    if (current.id || next.id) return current.id === next.id
    return ['data-inspector-section', 'class', 'aria-label'].every(
      name => current.getAttribute(name) === next.getAttribute(name),
    )
  }

  function updateControl(current, next, active) {
    if (next.nodeType !== Node.ELEMENT_NODE) {
      if (current.nodeValue !== next.nodeValue) current.nodeValue = next.nodeValue
      return
    }
    const input = next.localName === 'input'
    const editable = input && !next.disabled && !next.readOnly
    const retainError = editable && current.defaultValue === next.defaultValue &&
      current.hasAttribute('aria-invalid')
    const keepDraft = editable && (retainError ||
      (current === active && current.value !== current.defaultValue))
    for (const { name } of Array.from(current.attributes)) {
      if (!next.hasAttribute(name) && !(retainError && validationAttributes.includes(name))) current.removeAttribute(name)
    }
    for (const { name, value } of Array.from(next.attributes)) {
      if (name === 'aria-expanded' && ['dialog', 'menu'].includes(current.getAttribute('aria-haspopup')) &&
          current.getAttribute(name) === 'true') continue
      if (name === 'aria-describedby' && retainError) {
        current.setAttribute(name, [...new Set([...value.split(/\s+/).filter(Boolean), current.id + '-error'])].join(' '))
        continue
      }
      if (current.getAttribute(name) !== value) current.setAttribute(name, value)
    }
    if (input && !keepDraft && current.value !== next.value) current.value = next.value
    for (const handler of handlers) current[handler] = next[handler]
    updateChildren(current, Array.from(next.childNodes), active)
  }

  function updateChildren(parent, nextChildren, active) {
    const existing = Array.from(parent.childNodes)
    for (const [index, next] of nextChildren.entries()) {
      const match = existing.findIndex(current => sameControl(current, next))
      const current = match === -1 ? next : existing.splice(match, 1)[0]
      if (current !== next) updateControl(current, next, active)
      if (current !== parent.childNodes[index]) parent.insertBefore(current, parent.childNodes[index] ?? null)
    }
    for (const obsolete of existing) {
      if (obsolete.matches?.('.li-validation') &&
          parent.querySelector('input[aria-invalid="true"][aria-describedby~="' + CSS.escape(obsolete.id) + '"]')) continue
      obsolete.remove()
    }
  }

  // Reuse mounted controls only while they still edit the same target.
  ui.updateInspectorFields = (container, sections, target) => {
    if (inspectedTargets.get(container) !== target) {
      inspectedTargets.set(container, target)
      container.replaceChildren(...sections)
      return
    }
    updateChildren(container, sections, container.getRootNode().activeElement)
  }

  ui.setFieldsSaving = (container, saving) => {
    for (const input of container.querySelectorAll('input')) {
      input.readOnly = saving || input.getAttribute('aria-readonly') === 'true'
    }
    for (const button of container.querySelectorAll('button')) {
      if (saving && !button.disabled) {
        button.setAttribute('data-preview-pending', '')
        button.setAttribute('aria-disabled', 'true')
      } else if (button.hasAttribute('data-preview-pending')) {
        button.removeAttribute('data-preview-pending')
        button.removeAttribute('aria-disabled')
      }
    }
  }
})()
