(() => {
  const ui = window.LocalhostInspector
  const sides = ['top', 'right', 'bottom', 'left']
  const scopes = ['all', 'top', 'bottom', 'left', 'right', 'custom']
  const property = (side, part) => 'border-' + side + '-' + part
  const title = name => name[0].toUpperCase() + name.slice(1)
  const glyph = scope => 'stroke' + title(scope)
  const black = 'rgb(0, 0, 0)'

  ui.supportsStroke = (node, style) => node instanceof HTMLElement &&
    ui.canApplyPadding(style) && style.display !== 'none' && style.borderImageSource === 'none'

  function readStroke(node, style) {
    const edges = sides.map(side => {
      const line = style.getPropertyValue(property(side, 'style'))
      const used = style.getPropertyValue(property(side, 'width'))
      const inline = node.style.getPropertyValue(property(side, 'width'))
      return {
        side, line, width: parseFloat(ui.strokeWidthMatches(node, inline, used) ? inline : used),
        color: style.getPropertyValue(property(side, 'color')),
        configured: line !== 'none' && line !== 'hidden',
      }
    })
    const configured = edges.filter(edge => edge.configured)
    const positive = configured.filter(edge => edge.width > 0)
    const uniform = configured.length === 4 && configured.every(edge => edge.width === configured[0].width)
    return {
      edges, configured, positive,
      color: configured.every(edge => edge.color === configured[0]?.color) ? configured[0]?.color ?? null : null,
      scope: uniform ? 'all' : positive.length === 1 ? positive[0].side :
        !positive.length && configured.length === 1 ? configured[0].side : 'custom',
    }
  }

  function alpha(color) {
    const value = /^rgba\(.*?,\s*([\d.]+)\)$/.exec(color)?.[1] ?? /\/\s*([\d.]+%?)\)$/.exec(color)?.[1]
    return value?.endsWith('%') ? parseFloat(value) / 100 : Number(value ?? 1)
  }

  function withAlpha(color, opacity) {
    if (/^rgba?\(/.test(color)) {
      const channels = color.slice(color.indexOf('(') + 1, -1).split(',').slice(0, 3)
      return ui.normalizeSolidColor('rgba(' + channels.join(',') + ', ' + opacity + ')')
    }
    return ui.normalizeSolidColor(color.replace(/(?:\s*\/[^)]*)?\)$/, ' / ' + opacity + ')'))
  }

  // Each intent reads the current box before planning the physical declarations.
  ui.strokeChanges = (node, style, { type, value, scope }) => {
    const { edges, configured, color } = readStroke(node, style)
    const changes = []
    const set = (name, requested, current = style.getPropertyValue(name)) => {
      if (requested !== current) changes.push([name, requested])
    }
    if (type === 'remove') {
      for (const { side } of configured) set(property(side, 'style'), 'none')
    } else if (type === 'add') {
      if (configured.length) throw Error('This element already has a stroke.')
      const eligible = edges.filter(edge => edge.line !== 'hidden')
      const declaredPaint = node.style.getPropertyValue('border-color')
      const replaceReference = eligible.length === 4 && /^var\(/.test(declaredPaint)
      for (const { side } of eligible) {
        set(property(side, 'style'), 'solid')
        set(property(side, 'width'), '1px')
        if (!replaceReference) set(property(side, 'color'), black, node.style.getPropertyValue(property(side, 'color')))
      }
      if (replaceReference) set('border-color', black, declaredPaint)
    } else if (type === 'paint' || type === 'hex' || type === 'opacity') {
      let paint = value
      if (type === 'hex') {
        paint = ui.normalizeSolidColor(ui.colorValue(value))
        if (paint && color && /^(?:#?[\da-f]{6}|#[\da-f]{3})$/i.test(value)) paint = withAlpha(paint, alpha(color))
      } else if (type === 'opacity') paint = color && withAlpha(color, value / 100)
      if (!paint) throw Error('Enter a valid solid color.')
      if (ui.supportsColorVariable(node, 'border-color', style)) {
        const authored = ui.authoredProperty(node, 'border-color')
        set('border-color', paint, /^var\(/.test(authored ?? '') ? authored : color)
      } else {
        for (const { side } of configured) set(property(side, 'color'), paint)
      }
    } else if (type === 'weight' || type === 'preset') {
      const max = Math.max(...edges.map(edge => edge.width))
      for (const edge of edges) {
        const { side, line, width } = edge
        if (line === 'hidden') continue
        const shared = scope === 'all' || scope === 'custom'
        if (type === 'weight' && !shared && scope !== side) continue
        const next = type === 'weight' ? value : shared ? max : scope === side ? width || max : 0
        if (!Number.isFinite(next) || next < 0 || next > 2000) throw Error('Enter a stroke weight from 0 to 2000.')
        if (line === 'none' && next > 0) {
          set(property(side, 'style'), 'solid')
          if (color) set(property(side, 'color'), color)
        }
        set(property(side, 'width'), next + 'px')
      }
    }
    return changes
  }

  function paintControl(context, controls, color) {
    const property = 'border-color'
    const field = controls.color(property, 'Stroke color')
    const hex = field.querySelector('input')
    if (color) hex.defaultValue = ui.colorFieldText(color).slice(0, 6)
    hex.onfocus = event => event.currentTarget.select()
    controls.inputEvents(hex, input => context.commitStroke({ type: 'hex', value: input.value.trim() }),
      'Enter a valid stroke color.', value => Boolean(ui.normalizeSolidColor(ui.colorValue(value.trim()))))
    const opacity = ui.element('input')
    opacity.type = 'number'
    opacity.id = 'control-stroke-opacity'
    opacity.className = 'li-stroke-alpha'
    opacity.setAttribute('aria-label', 'Stroke opacity')
    opacity.min = '0'
    opacity.max = '100'
    opacity.step = 'any'
    opacity.disabled = context.disabled || color === null
    opacity.defaultValue = color === null ? '' : String(Number((alpha(color) * 100).toFixed(2)))
    opacity.placeholder = '—'
    ui.bindSelectOnClick(opacity)
    controls.inputEvents(opacity, input => context.commitStroke({ type: 'opacity', value: input.valueAsNumber }),
      'Enter an opacity from 0 to 100%.')
    if (!opacity.disabled) ui.bindNumericStep(opacity, null, null, false)
    field.append(ui.paintAlphaLane(opacity))
    if (color === null) field.classList.add('li-stroke-mixed')
    return ui.colorBinding(context, controls, {
      property, label: 'Stroke color', title: 'Stroke', literal: field,
      customPaint: {
        value: color,
        onChange: value => context.run(() => context.commitStroke({ type: 'paint', value }), { keepPopup: true, rethrow: true }),
      },
    })
  }

  ui.strokeSection = context => {
    const { node, style, disabled, run, commitStroke, strokeScope, strokeError, presentStrokeScope, strokeSelected } = context
    if (!(node instanceof HTMLElement) || !ui.canApplyPadding(style) || style.display === 'none') return null
    const { configured, edges, positive, color, scope: inferred } = readStroke(node, style)
    const section = ui.section('Stroke')
    section.classList.add('li-paint-section', 'li-stroke-section')
    const [heading, body] = section.children
    const action = (id, label, icon, after) => ui.action(label, icon, async event => {
      const button = event.currentTarget
      const root = button.getRootNode()
      const saved = await run(() => commitStroke({ type: id }))
      if (!strokeSelected()) return
      if (saved) after(root)
      else button.focus({ preventScroll: true })
    }, disabled)

    if (!ui.supportsStroke(node, style) || !configured.length) {
      const unsupported = !ui.supportsStroke(node, style) || edges.every(edge => edge.line === 'hidden')
      const add = action('add', 'Add stroke', 'add', root => root.querySelector('#control-border-color-swatch')?.click())
      add.id = 'control-add-stroke'
      add.disabled ||= unsupported
      heading.append(add)
      body.hidden = !unsupported && !strokeError
      if (unsupported) body.append(ui.caption(style.borderImageSource !== 'none' ?
        'Border images can’t be edited here.' : 'Hidden borders can’t be edited here.'))
      else if (strokeError) body.append(ui.caption(strokeError))
      return section
    }

    const scope = strokeScope ?? inferred
    const controls = ui.createControls({ ...context, value: () => color })
    const paint = paintControl(context, controls, color)
    if (paint.trigger) heading.append(paint.trigger)
    const remove = action('remove', 'Remove stroke', 'minus', root => root.querySelector('#control-add-stroke')?.focus({ preventScroll: true }))
    const paintRow = ui.row(paint.field, remove)
    paintRow.classList.add('li-stroke-row')
    body.append(paintRow)

    const weight = (side, width, label, icon, unavailable = false) => {
      const action = value => ({ type: 'weight', value, scope: side ?? scope, mode: scope })
      const changes = value => ui.strokeChanges(node, style, action(value))
      const properties = [...new Set([...changes(0), ...changes(2000)].map(([property]) => property))]
      const control = controls.numeric(side ? property(side, 'width') : 'border-width', label, icon, {
        value: width === null ? '' : width + 'px', placeholder: width === null ? 'Mixed' : undefined,
        submit: value => commitStroke(action(value)),
        unavailable,
        scrub: properties.length > 0 && { seed: width ?? ui.scrubAverage(positive.map(edge => edge.width)), properties, changes },
        invalidMessage: 'Enter a ' + (side ? side + ' ' : '') + 'weight from 0 to 2000 px.',
      })
      const input = control.querySelector('input')
      input.disabled ||= unavailable
      if (width === null) input.setAttribute('aria-valuetext', 'Mixed')
      return control
    }
    const sharedWidth = scope === 'all' || scope === 'custom'
      ? (positive.every(edge => edge.width === positive[0]?.width) ? positive[0]?.width ?? 0 : null)
      : edges.find(edge => edge.side === scope).width
    const weightField = weight(null, sharedWidth, 'Stroke weight', 'strokeWeight')
    const trigger = controls.button('Edit stroke sides', glyph(scope), () => {})
    trigger.id = 'control-stroke-sides'
    trigger.classList.add('li-stroke-sides')
    trigger.classList.toggle('li-selected', scope === 'custom')
    const grid = scope === 'custom' ? ui.element('div', 'li-stroke-grid') : null
    controls.attachMenu(trigger, 'Stroke sides', scopes.map(item => [item, title(item), { icon: glyph(item) }]), scope,
      item => {
        if (item === 'custom') presentStrokeScope('custom')
        else void run(() => commitStroke({ type: 'preset', scope: item }))
      }, { stroke: true })
    const lineStyles = new Set(configured.map(edge => edge.line))
    const styleLabel = lineStyles.size > 1 ? 'Mixed styles' : title(configured[0].line)
    const headingRow = ui.row(ui.caption('Weight'), styleLabel !== 'Solid' && ui.caption(styleLabel))
    headingRow.classList.add('li-stroke-weight-heading')
    const weightRow = ui.row(weightField, trigger)
    weightRow.classList.add('li-stroke-row')
    const weightGroup = ui.element('div', 'li-stack')
    weightGroup.append(headingRow, weightRow)
    if (grid) {
      for (const side of ['left', 'top', 'right', 'bottom']) {
        const { width, line } = edges.find(edge => edge.side === side)
        grid.append(weight(side, width, title(side) + ' stroke weight', glyph(side), line === 'hidden'))
      }
      weightGroup.append(grid)
    }
    body.append(weightGroup)
    if (strokeError) body.append(ui.caption(strokeError))
    return section
  }
})()
