(() => {
  const ui = window.LocalhostInspector
  const focusClicks = new WeakMap()
  // Like Figma, the click that focuses a field selects its number so typing replaces it.
  // A drag on that click still selects part of it, and a later click places the caret.
  ui.bindSelectOnClick = input => {
    input.onfocus = event => {
      if (!event.currentTarget.readOnly) event.currentTarget.select()
    }
    input.onpointerdown = event => {
      const target = event.currentTarget
      focusClicks.set(target, event.button === 0 && target.getRootNode().activeElement !== target &&
        { x: event.clientX, y: event.clientY })
    }
    input.onmouseup = event => {
      const target = event.currentTarget
      const start = focusClicks.get(target)
      focusClicks.delete(target)
      if (start && !target.readOnly && Math.hypot(event.clientX - start.x, event.clientY - start.y) < 3) event.preventDefault()
    }
  }
  ui.colorText = value => {
    const match = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(value)
    return match ? match.slice(1).map(n => Number(n).toString(16).padStart(2, '0')).join('').toUpperCase() : value
  }
  ui.colorValue = value => /^[a-f\d]{6}([a-f\d]{2})?$/i.test(value) ? '#' + value : value
  ui.commitChanges = async (commit, updates) => {
    for (let index = 0; index < updates.length; index++) {
      try { await commit(...updates[index]) }
      catch (error) {
        if (index > 0) {
          const saved = index === 1 ? 'First change saved' : index + ' changes saved'
          throw Error(saved + '; next change failed. Undo is available. ' + error.message)
        }
        throw error
      }
    }
  }

  ui.createControls = context => {
    const { node, style, disabled, run, commit } = context
    const value = context.value ?? (property => style.getPropertyValue(property).trim())
    const change = (property, requested) => run(() => commit(property, requested))
    const button = (label, glyph, handler) => ui.action(label, glyph, handler, disabled)
    const attachMenu = (anchor, label, options, selected, onChoose, settings) => {
      anchor.setAttribute('aria-haspopup', 'menu')
      anchor.setAttribute('aria-expanded', 'false')
      anchor.onclick = event => {
        if (settings?.onOpen && !settings.onOpen()) return
        return ui.openMenu(event.currentTarget, options, selected, onChoose, { label, ...settings })
      }
      anchor.onkeydown = event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); event.currentTarget.click() }
      }
    }
    const inputEvents = (input, submit, invalidMessage = 'Enter a valid value.', parse, clampMinimum = false) => {
      function clearValidation(input) {
        const id = input.id + '-error'
        input.parentElement.querySelector('.li-validation#' + CSS.escape(id))?.remove()
        input.removeAttribute('aria-invalid')
        const descriptions = input.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean)
        if (!descriptions?.includes(id)) return
        const remaining = descriptions.filter(description => description !== id)
        if (remaining.length) input.setAttribute('aria-describedby', remaining.join(' '))
        else input.removeAttribute('aria-describedby')
      }
      function showValidation(input, messageText = invalidMessage) {
        const message = ui.element('span', 'li-validation', messageText)
        message.id = input.id + '-error'
        message.setAttribute('role', 'alert')
        input.setAttribute('aria-invalid', 'true')
        const description = input.getAttribute('aria-describedby')
        input.setAttribute('aria-describedby', description ? description + ' ' + message.id : message.id)
        input.parentElement.append(message)
      }
      input.oninput = event => clearValidation(event.currentTarget)
      if (clampMinimum) input.onblur = event => {
        const input = event.currentTarget
        // An incomplete numeric draft can leave .value unchanged and emit
        // no change event, even though the browser marks it invalid.
        if (input.validity.badInput && !input.hasAttribute('aria-invalid') && !input.readOnly) showValidation(input)
      }
      input.onkeydown = event => {
        const field = event.currentTarget
        if (field.readOnly || event.isComposing) return
        if (event.key === 'Escape' &&
            (field.value !== field.defaultValue || field.validity.badInput || field.hasAttribute('aria-invalid'))) {
          event.preventDefault()
          event.stopPropagation()
          field.value = field.defaultValue
          clearValidation(field)
          return
        }
        if (event.key !== 'Enter') return
        event.preventDefault()
        if (context.keepInputFocus) { field.onchange(event); return }
        const panel = field.closest('.li-panel')
        field.blur()
        if (field.getAttribute('aria-invalid') === 'true') field.focus({ preventScroll: true })
        else panel?.focus({ preventScroll: true })
      }
      input.onchange = event => {
        const input = event.currentTarget
        if (!node.isConnected || input.readOnly || input.parentElement.hasAttribute('data-scrubbing')) return
        clearValidation(input)
        if (input.hasAttribute('data-numeric')) return submitNumber(input)
        if (parse && input.value === input.defaultValue) return
        const result = parse?.(input.value)
        const parser = typeof result === 'object' && result !== null
        const belowMinimum = clampMinimum && input.validity.rangeUnderflow
        if ((!input.checkValidity() && !belowMinimum) || !input.value.trim() || result === false || result?.error) {
          if (parser) input.value = input.defaultValue
          showValidation(input, result?.error)
          return
        }
        if (input.value === input.defaultValue) return
        const draft = { value: input.value, valueAsNumber: input.valueAsNumber }
        if (parser) input.value = input.defaultValue
        return run(() => submit(draft, result?.value))
      }
      // Numeric text fields accept arithmetic ("240/2") and apply their limits to the result.
      function submitNumber(input) {
        const text = input.value
        const number = ui.evaluateNumber(text)
        const integer = input.getAttribute('data-numeric') === 'integer'
        const belowMinimum = number < Number(input.min)
        if (!text.trim() || !Number.isFinite(number) || number > Number(input.max) || (integer && !Number.isInteger(number)) ||
            (belowMinimum && !clampMinimum)) {
          showValidation(input)
          return
        }
        if (text === input.defaultValue) return
        if (ui.isNumericExpression(text) && input.defaultValue !== '' && number === Number(input.defaultValue)) {
          input.value = input.defaultValue
          return
        }
        input.value = String(number)
        return run(() => submit({ value: input.value, valueAsNumber: number }))
      }
    }
    const numeric = (property, label, glyph, settings = {}) => {
      const field = ui.element('div', 'li-field')
      if (/^(min|max)-/.test(property)) field.classList.add('li-constraint')
      const leading = glyph ? ui.element('span', 'li-field-glyph') :
        settings.prefix ? ui.element('span', 'li-prefix', settings.prefix) : null
      if (glyph) leading.append(ui.icon(glyph))
      if (leading) field.append(leading)
      const input = ui.element('input')
      input.id = 'control-' + property
      input.setAttribute('aria-label', label)
      if (settings.parse) {
        input.type = 'text'
        input.inputMode = 'decimal'
      } else {
        // A text spinbutton, not type=number, so arithmetic such as "240/2" can be typed.
        input.type = 'text'
        input.inputMode = 'decimal'
        input.setAttribute('role', 'spinbutton')
        input.setAttribute('data-numeric', settings.integer ? 'integer' : '')
        input.autocomplete = 'off'
        input.spellcheck = false
        input.min = settings.min ?? (settings.integer ? '1' : property === 'letter-spacing' ? '-20' : '0')
        input.max = settings.max ?? (settings.integer ? '24' : '2000')
      }
      ui.bindSelectOnClick(input)
      input.disabled = disabled
      if (settings.readOnly || settings.typedReadOnly) {
        input.readOnly = true
        input.setAttribute('aria-readonly', 'true')
      }
      if (settings.typedReadOnly) field.setAttribute('data-scrub-auto', '')
      const current = Object.hasOwn(settings, 'value') ? settings.value : settings.displayValue ?? value(property)
      input.defaultValue = settings.displayValue ?? (/^-?[\d.]+px$/.test(current) ? String(parseFloat(current)) : Number.isFinite(ui.scrubPixels(current)) ? String(ui.scrubPixels(current)) : '')
      input.placeholder = settings.placeholder ?? (current ?? 'Mixed')
      input.title = label + (current ? ': ' + current : current === null ? ': Mixed' : '')
      if (settings.description) {
        input.title = settings.description
        input.setAttribute('aria-description', settings.description)
      }
      if (['Auto', 'Normal'].includes(settings.placeholder)) input.setAttribute('aria-valuetext', settings.placeholder)
      else if (current === null) input.setAttribute('aria-valuetext', 'Mixed')
      inputEvents(input, (entry, parsed) => {
        const number = entry.valueAsNumber
        if (!settings.submit) return commit(property, number + 'px')
        if (settings.parse) return settings.submit(parsed)
        return settings.submit(settings.clampMinimum ? Math.max(0, number) : number)
      }, settings.invalidMessage, settings.parse, settings.clampMinimum)
      field.append(input)
      const editable = !disabled && !settings.readOnly && !settings.unavailable
      let plan = null
      if (settings.scrub && context.beginNumericScrub && editable) {
        const defaults = {
          target: node, properties: [property], seed: ui.scrubPixels(current), min: Number(input.min),
          changes: number => [[property, number + 'px']],
          submit: number => settings.submit ? settings.submit(number) : context.commitScrubEdit(node, property, number + 'px'),
        }
        plan = { ...defaults, ...settings.scrub }
        if (!Number.isFinite(plan.seed) || !context.canScrub(plan)) plan = null
      }
      if (plan && leading) ui.bindNumericScrub(leading, plan, context.beginNumericScrub, label)
      // A field that refuses scrubbing (such as one authored with a variable) also refuses stepping.
      if (editable) ui.bindNumericStep(input, plan, context.beginNumericScrub, Boolean(settings.scrub && context.beginNumericScrub && !plan))
      if (property === 'font-size') {
        const trigger = button('Font size presets', 'chevronDown', () => {})
        trigger.classList.add('li-field-trigger')
        attachMenu(trigger, 'Font size presets', ui.choices.sizes.map(size => [String(size), String(size)]), input.value,
          size => change(property, size + 'px'), { size: true })
        field.append(trigger)
      }
      if (settings.menu?.options.length) {
        const { label: menuLabel, options, choose, current: selected = '', radio = false, placement } = settings.menu
        const trigger = button(menuLabel, 'chevronDown', () => {})
        trigger.classList.add('li-field-trigger')
        if (property === 'width' || property === 'height') trigger.classList.add('li-width-mode-trigger')
        attachMenu(trigger, menuLabel, options, selected, choose, { commands: !radio, ...placement })
        field.append(trigger)
      }
      return field
    }
    const color = (property, label) => {
      const field = ui.element('div', 'li-field li-color')
      const current = value(property)
      const input = ui.element('input')
      input.id = 'control-' + property
      input.setAttribute('aria-label', label)
      input.defaultValue = current === null ? '' : ui.colorFieldText(current)
      input.title = current === null ? 'Mixed' : current
      if (current === null) input.placeholder = 'Mixed'
      input.disabled = disabled
      input.spellcheck = false
      inputEvents(input, entry => commit(property, ui.colorValue(entry.value.trim())))
      field.append(ui.colorSwatch(current), input)
      return field
    }
    const select = (property, label, choices, format = item => item) => {
      const current = value(property)
      const trigger = ui.selectTrigger(label)
      trigger.disabled = disabled
      trigger.id = 'control-' + property
      const text = current === null ? 'Mixed' : format(current)
      ui.setTooltip(trigger, label + ': ' + text)
      trigger.firstElementChild.textContent = text
      // Keep the natural order; only an unlisted current value is added, at the top.
      const options = (current === null || choices.includes(current) ? choices : [current, ...choices]).map(item => [item, format(item)])
      attachMenu(trigger, label, options, current, item => change(property, item))
      return trigger
    }
    const segments = (property, label, options, active = value(property), choose = key => change(property, key)) => {
      const group = ui.element('div', 'li-segments')
      group.setAttribute('role', 'group')
      group.setAttribute('aria-label', label)
      for (const [key, title, glyph] of options) {
        const item = button(title, glyph, () => choose(key))
        item.setAttribute('aria-pressed', String(key === active))
        group.append(item)
      }
      return group
    }
    return { value, change, button, numeric, color, select, segments, attachMenu, inputEvents }
  }
})()
