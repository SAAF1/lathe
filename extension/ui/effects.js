(() => {
  const ui = window.LocalhostInspector
  const effects = ui.effects
  const activeSettings = new WeakMap()
  ui.effectPopupCurrent = root => activeSettings.get(root)?.current()
  ui.effectClickCanQueue = button => button.closest('.li-effects-section') && activeSettings.get(button.getRootNode())?.pending()

  function retainClick(button, context) {
    const click = button.onclick
    button.onclick = event => {
      const control = event.currentTarget
      const root = control.getRootNode()
      const settings = activeSettings.get(root)
      if (!settings?.pending()) return click(event)
      settings.after(() => {
        if (context.effectSelected()) root.getElementById(control.id)?.click()
      })
    }
  }
  const types = [
    ['inner', 'Inner shadow', 'effectInner'], ['drop', 'Drop shadow', 'effectDrop'],
    ['layer', 'Layer blur', 'effectLayer'], ['background', 'Background blur', 'effectBackground'],
  ]
  const typeOf = row => types.find(([type]) => type === row.type)
  const settingsId = id => 'control-effect-settings-' + id
  const snapshotRow = (snapshot, id) => snapshot.rows.find(row => row.id === id)

  function attachType(controls, context, snapshot, row, trigger, choose, parent) {
    const options = types.map(([type, label, icon]) => [type, label, {
      icon, disabled: !effects.allows(snapshot.state, snapshot.rows, type, row.id),
    }])
    controls.attachMenu(trigger, 'Effect type', options, row.type, choose, {
      effect: true, below: true, parent, onOpen: () => context.effectCurrent(snapshot),
    })
  }

  function effectRow(context, snapshot, row) {
    const [, label, icon] = typeOf(row)
    const line = ui.element('div', 'li-effect-row')
    line.id = 'effect-row-' + row.id
    line.toggleAttribute('data-effect-hidden', row.hidden)
    const controls = ui.createControls(context)
    const settings = controls.button('Effect settings', icon, event => {
      if (!context.effectCurrent(snapshot)) return
      const anchor = event.currentTarget
      if (anchor.getAttribute('aria-expanded') === 'true') ui.closeMenu()
      else openSettings(anchor, context, row.id)
    })
    settings.id = settingsId(row.id)
    settings.classList.add('li-effect-settings')
    settings.setAttribute('aria-haspopup', 'dialog')
    settings.setAttribute('aria-expanded', 'false')
    const trigger = ui.selectTrigger('Effect type')
    trigger.disabled = context.disabled
    trigger.id = 'control-effect-type-' + row.id
    trigger.firstElementChild.textContent = label
    attachType(controls, context, snapshot, row, trigger, value => {
      if (value !== row.type) void context.run(() => context.commitEffect(snapshot, row.id, { kind: 'type', value }))
    })
    const visibility = controls.button(row.hidden ? 'Show effect' : 'Hide effect', row.hidden ? 'eyeClosed' : 'eye', () =>
      context.run(() => context.commitEffect(snapshot, row.id, { kind: 'visibility' })))
    visibility.id = 'control-effect-visibility-' + row.id
    visibility.classList.add('li-effect-visibility')
    const remove = controls.button('Remove effect', 'minus', async event => {
      const root = event.currentTarget.getRootNode()
      if (await context.run(() => context.commitEffect(snapshot, row.id, { kind: 'remove' })) && context.effectSelected()) {
        root.querySelector('.li-effect-settings:not(:disabled), #control-add-effect:not(:disabled)')?.focus({ preventScroll: true })
      }
    })
    remove.id = 'control-effect-remove-' + row.id
    for (const control of [settings, trigger, visibility, remove]) retainClick(control, context)
    line.append(settings, trigger, visibility, remove)
    return line
  }

  function notice({ property, authored, current }) {
    const shadow = property === 'box-shadow'
    const variable = /\bvar\(/i.test(authored.value ?? '')
    const box = ui.element('div', 'li-effect-notice')
    box.append(ui.element('strong', '', shadow ? 'Custom shadow' : property === 'filter' ? 'Custom filter' : 'Custom backdrop filter'))
    const detail = authored.value || (current !== 'none' ? current : '')
    if (detail) box.append(ui.element('code', '', detail))
    box.append(ui.element('div', '', authored.reason ?? (variable ? 'Uses CSS variables. Edit in source.' :
      !shadow && current !== 'none' && !effects.parse(property, current) ? 'Filter chains are read-only.' : 'Edit this value in source.')))
    return box
  }

  ui.effectsSection = context => {
    if (!effects.supports(context.node, context.style)) return null
    const snapshot = context.effectsSnapshot()
    const section = ui.section('Effects')
    section.classList.add('li-paint-section', 'li-effects-section')
    const [heading, body] = section.children
    const add = ui.action('Add effect', 'add', async event => {
      const root = event.currentTarget.getRootNode()
      const id = context.nextEffectId()
      const saved = await context.run(() => context.commitEffect(snapshot, id, { kind: 'add' }))
      if (saved && context.effectSelected()) root.querySelector('#' + settingsId(id))?.click()
    }, context.disabled || !effects.addType(snapshot))
    add.id = 'control-add-effect'
    retainClick(add, context)
    heading.append(add)
    for (const property of effects.properties) {
      if (!snapshot.state[property].rows) body.append(notice(snapshot.state[property]))
    }
    for (const row of snapshot.rows) {
      if (row.hidden) body.append(ui.element('div', 'li-effect-hidden-label', 'Hidden in preview · still applies to code'))
      body.append(effectRow(context, snapshot, row))
    }
    body.hidden = !body.childElementCount
    section.toggleAttribute('data-effects-empty', body.hidden)
    return section
  }

  function colorField(controls, row, togglePicker, expanded, submit) {
    const value = effects.colorCSS(row.color)
    const field = ui.element('div', 'li-field li-effect-color')
    const swatch = ui.colorSwatchTrigger('Change effect color', value, togglePicker)
    swatch.id = 'control-effect-swatch'
    swatch.setAttribute('aria-expanded', String(expanded))
    const hex = ui.element('input')
    hex.id = 'control-effect-color'
    hex.spellcheck = false
    hex.setAttribute('aria-label', 'Effect color')
    hex.defaultValue = ui.colorFieldText(value).slice(0, 6)
    hex.onfocus = event => event.currentTarget.select()
    const hexValue = value => /^#?[a-f\d]{3,8}$/i.test(value.trim()) ? '#' + value.trim().replace(/^#/, '') : ''
    controls.inputEvents(hex, input => {
      const value = hexValue(input.value)
      return submit({ kind: 'color', value, keepAlpha: value.length === 4 || value.length === 7 })
    }, 'Enter a hex color.', value => Boolean(effects.color(hexValue(value))))
    const alpha = ui.element('input')
    alpha.type = 'number'
    alpha.min = '0'
    alpha.max = '100'
    alpha.step = 'any'
    alpha.id = 'control-effect-opacity'
    alpha.setAttribute('aria-label', 'Effect opacity')
    alpha.defaultValue = String(Number((row.color[3] * 100).toFixed(4)))
    ui.bindSelectOnClick(alpha)
    controls.inputEvents(alpha, input => submit({ kind: 'opacity', value: input.valueAsNumber }), 'Enter 0 to 100%.')
    ui.bindNumericStep(alpha, null, null, false)
    field.append(swatch, hex, ui.paintAlphaLane(alpha))
    return field
  }

  function openSettings(anchor, context, id) {
    const root = anchor.getRootNode()
    const popup = ui.element('section', 'li-menu li-context-popup li-effects-popup')
    popup.setAttribute('role', 'dialog')
    popup.setAttribute('aria-label', 'Effect settings')
    const content = ui.element('div')
    popup.append(content)
    let picker
    let pickerColor
    let closeChild
    let snapshot
    let pending = 0
    let tail = Promise.resolve()
    const close = ui.mountPopup(anchor, popup, (rect, width) => {
      const panel = anchor.closest('.li-panel').getBoundingClientRect()
      return [panel.left >= width + 16 ? panel.left - width - 8 : panel.right + 8, rect.top - 13]
    }, {
      trackSize: true, closeWhenClipped: true,
      keepOutside: event => event.composedPath().some(node => node instanceof Element &&
        node.matches('.li-effects-section button:not(:disabled)')),
      onClose: () => {
        activeSettings.delete(root)
        closeChild?.(false)
        picker?.stopSampling()
      },
    })
    if (!popup.isConnected) return
    activeSettings.set(root, {
      current: () => context.effectSelected() && (pending > 0 || context.effectCurrent(snapshot)),
      pending: () => pending > 0,
      after: action => { void tail.then(action) },
    })
    // Escape peels one layer: an open color picker first (focus returns to its swatch), then Settings.
    popup.onkeydown = event => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation()
      if (!picker) { close(); return }
      closePicker()
      content.querySelector('#control-effect-swatch')?.focus({ preventScroll: true })
    }
    function closePicker() {
      picker.stopSampling()
      picker.panel.remove()
      picker = null
      content.querySelector('#control-effect-swatch')?.setAttribute('aria-expanded', 'false')
    }
    const run = (action, options = {}) => {
      pending++
      const job = tail.then(async () => {
        if (!popup.isConnected || !context.effectSelected()) return
        snapshot = context.effectsSnapshot()
        if (!snapshotRow(snapshot, id) || !context.effectCurrent(snapshot)) { close(false); return }
        popup.setAttribute('aria-busy', 'true')
        try { return await context.run(action, { ...options, keepPopup: true }) }
        finally {
          popup.removeAttribute('aria-busy')
          if (popup.isConnected && context.effectSelected()) render()
          else close(false)
        }
      }).finally(() => { pending-- })
      tail = job.catch(() => {})
      return job
    }
    const submit = action => context.commitEffect(snapshot, id, action)
    function togglePicker() {
      if (pending) { void tail.then(togglePicker); return }
      if (!popup.isConnected || !context.effectCurrent(snapshot)) return
      if (picker) closePicker()
      else {
        const row = snapshotRow(snapshot, id)
        pickerColor = effects.colorCSS(row.color)
        picker = ui.solidColorPicker(pickerColor, value => run(() => submit({ kind: 'color', value }), { rethrow: true }), undefined, {
          validate: (draft, normalized) => /^(?:#|rgba?\()/i.test(draft) && Boolean(effects.color(normalized)),
          invalidMessage: 'Enter a hex, RGB, or RGBA color for this effect.',
        })
        popup.append(picker.panel)
      }
      content.querySelector('#control-effect-swatch').setAttribute('aria-expanded', String(Boolean(picker)))
    }
    function render() {
      snapshot = context.effectsSnapshot()
      const row = snapshotRow(snapshot, id)
      if (!row || !anchor.isConnected || !context.effectCurrent(snapshot)) { close(false); return }
      const [, label, icon] = typeOf(row)
      const header = ui.element('header', 'li-effect-popup-header')
      const type = ui.selectTrigger('Effect type')
      type.id = 'control-effect-popup-type'
      type.prepend(ui.icon(icon))
      type.querySelector('span').textContent = label
      const controls = ui.createControls({ ...context, run, keepInputFocus: true })
      attachType(controls, context, snapshot, row, type, value => {
        if (value !== row.type) void run(() => submit({ kind: 'type', value }))
      }, popup)
      // Keep the child menu inside this dialog's dismissal boundary.
      const open = type.onclick
      type.onclick = event => { closeChild?.(false); closeChild = open(event) }
      const closeButton = ui.action('Close effect settings', 'close', () => close())
      closeButton.id = 'control-effect-close'
      retainClick(type, context)
      retainClick(closeButton, context)
      header.append(type, closeButton)
      const form = ui.element('div', 'li-effect-form')
      const number = (field, caption, glyph) => {
        const property = effects.types[row.type]
        const label = field.length === 1 ? field.toUpperCase() : field[0].toUpperCase() + field.slice(1)
        const min = field === 'blur' ? 0 : -200
        const numeric = controls.numeric('effect-' + field, label, glyph, {
          prefix: glyph ? undefined : label, value: row[field] + 'px', min, max: 200, selectOnFocus: true,
          submit: value => submit({ kind: 'number', field, value }),
          invalidMessage: `Enter ${min} to 200 px.`,
          scrub: {
            properties: [property], min, max: 200, integer: true, seed: row[field], keepPopup: true,
            valid: () => {
              const { authored, originalInline } = snapshot.state[property]
              return context.effectSelected() && effects.source(snapshot.node, property, originalInline).signature === authored.signature
            },
            changes: value => effects.changes(snapshot, effects.change(snapshot, id, { kind: 'number', field, value })),
            afterSubmit: () => { if (popup.isConnected) render() },
          },
        })
        form.append(ui.element('span', '', caption), numeric)
      }
      if (row.color) {
        const color = effects.colorCSS(row.color)
        if (picker && color !== pickerColor) {
          pickerColor = color
          picker.reset(color)
        }
        number('x', 'Position')
        number('y', '')
      } else if (picker) closePicker()
      number('blur', 'Blur', 'effectBlur')
      if (row.color) {
        number('spread', 'Spread', 'effectSpread')
        form.append(ui.element('span', '', 'Color'), colorField(controls, row, togglePicker, Boolean(picker), submit))
      }
      ui.updateInspectorFields(content, [header, form], context.node)
    }
    render()
    content.querySelector('button')?.focus({ preventScroll: true })
  }
})()
