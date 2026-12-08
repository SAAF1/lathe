(() => {
  const ui = window.LocalhostInspector
  const length = /^(\d+(?:\.\d+)?|\.\d+)(px|rem)?$/i
  const namePattern = /^--[a-zA-Z_][a-zA-Z0-9_-]{0,79}$/
  const reference = /^var\(\s*(--[a-zA-Z_][a-zA-Z0-9_-]{0,79})\s*\)$/
  const scaledReference = /^calc\(\s*var\(\s*(--[a-zA-Z_][a-zA-Z0-9_-]{0,79})\s*\)\s*\*\s*(\d+(?:\.\d+)?)\s*\)$/

  ui.spacingVariableValue = name => 'var(' + name + ')'
  ui.gapAxes = ['row-gap', 'column-gap']
  const hasVariable = value => /\bvar\(/i.test(value ?? '')
  ui.gapBinding = (node, property) => {
    const inline = node.style.getPropertyValue(property)
    const source = inline || ui.auditDeclaration(node, property)
    if (hasVariable(source)) return property
    if (inline || !hasVariable(node.style.getPropertyValue('gap'))) return null
    return 'gap'
  }

  ui.layoutGapFields = (context, controls, { wrapped, column, auto, refreshAlignment }) => {
    const { node, style, run, contentSized, commitGap = context.commit, changeGapMode, detachGap } = context
    const mixed = style.rowGap !== style.columnGap
    const group = ui.element('div', 'li-gap-fields')
    const physical = Boolean(context.commitGap) && ui.supportsPhysicalGaps(style)
    const field = (property, label, distribution, automatic) => {
      const value = property !== 'gap' || !physical ? controls.value(property) : mixed ? null : style.rowGap
      const fixed = /^\d+(?:\.\d+)?px$/.test(value) ? String(parseFloat(value)) : null
      const bindings = property === 'gap'
        ? (physical && mixed ? ui.gapAxes.map(axis => ui.gapBinding(node, axis)) : [])
        : [ui.gapBinding(node, property)]
      const protectsBinding = bindings.some(Boolean)
      const shorthand = property !== 'gap' && protectsBinding &&
        (node.style.getPropertyValue('gap') || ui.authoredProperty(node, 'gap'))
      const bindingProperty = property !== 'gap' && protectsBinding && !mixed && hasVariable(shorthand) &&
        ui.auditDeclaration(node, property) === shorthand ? 'gap' :
        (bindings[0] === 'gap' && property !== 'gap' ? 'gap' : property)
      const detachValue = controls.value(bindingProperty)
      const canDetach = property !== 'gap' && protectsBinding && /^\d+(?:\.\d+)?px$/.test(detachValue) &&
        ui.canRestoreLayoutDeclaration(node.style, bindingProperty)
      const description = automatic ? 'Choose Fixed in ' + label + ' options to enter a value.' :
        protectsBinding ? 'Detach the source variable before editing this gap.' : undefined
      const options = [['fixed', automatic ? 'Fixed' : fixed ?? 'Fixed'], ['auto', 'Auto']]
      if (canDetach && !automatic) options.push(['detach', 'Detach variable', { separator: true, command: true }])
      let scrub = false
      if (!protectsBinding) {
        const startWrap = style.flexWrap
        const startAuto = automatic
        const stillSameLayout = () => {
          const current = getComputedStyle(node)
          return current.flexWrap === startWrap &&
            (startAuto || !ui.autoSpacing(current.getPropertyValue(distribution)))
        }
        if (property === 'gap') {
          const seed = ui.scrubAverage([style.rowGap, style.columnGap].map(ui.scrubPixels))
          const individual = mixed || (!node.style.gap &&
            (node.style.getPropertyValue('row-gap') || node.style.getPropertyValue('column-gap')))
          const changes = number => [
            ...ui.gapAxes.map(axis => [axis, ui.cssDecimal(number) + 'px']),
            ...(automatic ? [['justify-content', 'start']] : []),
          ]
          if (!(automatic || individual) || context.groupedGapPreviews) {
            scrub = {
              seed, changes, properties: changes(seed).map(([name]) => name),
              valid: stillSameLayout,
              submit: number => automatic || individual
                ? context.commitScrubGap(changes(number))
                : context.commitScrubEdit(node, 'gap', ui.cssDecimal(number) + 'px'),
              showPreview: automatic ? refreshAlignment : undefined,
            }
          }
        } else if (!automatic) {
          const seed = ui.scrubPixels(value)
          scrub = {
            seed, properties: [property],
            valid: stillSameLayout,
            changes: number => [[property, ui.cssDecimal(number) + 'px']],
            submit: number => commitGap(property, ui.cssDecimal(number) + 'px'),
          }
        }
      }
      const control = ui.spacingField(context, controls, property, label, 'gapHorizontal', {
        value,
        ...(automatic ? { placeholder: 'Auto', displayValue: '' } : {}),
        description,
        readOnly: protectsBinding || (automatic && !scrub),
        typedReadOnly: automatic && Boolean(scrub),
        scrub,
        clampMinimum: physical,
        invalidMessage: 'Enter a valid gap value.',
        submit: number => commitGap(property, ui.cssDecimal(number) + 'px'),
        offerVariable: property === 'gap' && !(physical && mixed),
        showExistingBinding: wrapped && !automatic,
        properties: [bindingProperty],
        detachBinding: canDetach ? () => detachGap(bindingProperty) : undefined,
        menu: contentSized && !canDetach ? undefined : {
          label: label + ' options',
          options: contentSized ? options.filter(([key]) => key === 'detach') : options,
          current: automatic ? 'auto' : value === null ? '' : 'fixed',
          radio: true,
          choose: requested => {
            if (requested === 'detach') return run(() => detachGap(bindingProperty))
            if ((requested === 'auto') !== automatic) return run(() => changeGapMode(distribution, requested === 'auto'))
          },
        },
      })
      if (property === 'row-gap') control.classList.add('li-gap-vertical')
      return control
    }
    if (!wrapped) return field('gap', 'Gap', 'justify-content', auto)
    const horizontal = ['column-gap', 'Horizontal gap']
    const vertical = ['row-gap', 'Vertical gap']
    const [main, cross] = column ? [vertical, horizontal] : [horizontal, vertical]
    group.append(field(...main, 'justify-content', auto), field(...cross, 'align-content', ui.autoSpacing(style.alignContent)))
    return group
  }

  ui.resolveSpacingLength = (node, name) => {
    if (!namePattern.test(name)) return null
    const match = length.exec(getComputedStyle(node).getPropertyValue(name).trim())
    if (!match) return null
    const number = Number(match[1])
    const unit = match[2]?.toLowerCase()
    if (!unit && number !== 0) return null
    const pixels = unit === 'rem'
      ? number * parseFloat(getComputedStyle(node.ownerDocument.documentElement).fontSize) : number
    return Number.isFinite(pixels) && pixels <= 2000 ? pixels : null
  }

  ui.auditSpacingLiteral = (root, value, mui) => {
    if (mui && typeof value === 'number') return value + 'px'
    if (typeof value !== 'string') return null
    const match = length.exec(value)
    if (!match || !match[2] && Number(match[1]) !== 0) return null
    return Number(match[1]) * (match[2]?.toLowerCase() === 'rem' ? parseFloat(getComputedStyle(root).fontSize) : 1) + 'px'
  }

  ui.auditSpacingExpression = (node, expression, observed) => {
    const left = /^calc\(\s*var\(\s*(--[\w-]+)\s*\)\s*\*\s*(-?(?:\d+\.?\d*|\.\d+))\s*\)$/.exec(expression)
    const right = !left && /^calc\(\s*(-?(?:\d+\.?\d*|\.\d+))\s*\*\s*var\(\s*(--[\w-]+)\s*\)\s*\)$/.exec(expression)
    if (!left && !right) return null
    const name = left ? left[1] : right[2]
    const base = ui.resolveSpacingLength(node, name)
    const expected = base * Number(left ? left[2] : right[1])
    return base !== null && observed.endsWith('px') &&
      Math.abs(parseFloat(observed) - expected) <= Math.max(0.0001, Math.abs(expected) * 0.000005) ? name : null
  }

  ui.supportsSpacingGap = node => {
    const style = getComputedStyle(node)
    return ['flex', 'inline-flex'].includes(style.display) && !ui.autoSpacing(style.justifyContent) &&
      style.rowGap === style.columnGap && /^\d+(?:\.\d+)?px$/.test(style.rowGap) &&
      (node.style.getPropertyValue('gap') ||
        !node.style.getPropertyValue('row-gap') && !node.style.getPropertyValue('column-gap'))
  }

  ui.supportsSpacingVariable = (node, property) => {
    if (property === 'gap') return ui.supportsSpacingGap(node)
    if (ui.gapAxes.includes(property)) return ui.gridGapState(node, property).editable
    if (!/^padding-(top|right|bottom|left)$/.test(property)) return false
    const inline = node.style
    const previous = inline.getPropertyValue(property)
    // A pending-substitution shorthand hides the prior side. Rewriting a
    // physical side can also reorder it against inline logical padding.
    const properties = Array.from(inline)
    return !(!previous && (inline.padding || properties.includes(property))) &&
      !(previous && properties.some(name => /^padding-(block|inline)(-|$)/.test(name)))
  }

  ui.spacingVariableMatches = (node, property, name, observed = getComputedStyle(node).getPropertyValue(property)) => {
    const value = ui.resolveSpacingLength(node, name)
    return value !== null && /^\d+(?:\.\d+)?px$/.test(observed) &&
      Math.abs(parseFloat(observed) - value) <= Math.max(0.0001, value * 0.000005)
  }

  ui.spacingField = (context, controls, property, label, glyph, settings = {}) => {
    const { node, spacingCatalog, run, commit, disabled } = context
    const properties = settings.properties ?? [property]
    const canBind = () => properties.every(side => ui.supportsSpacingVariable(node, side))
    const eligible = settings.offerVariable !== false && spacingCatalog && canBind()
    const readBinding = settings.readBinding ?? (side => ui.authoredProperty(node, side))
    const authored = properties.map(side => readBinding(side) ?? '')
    const name = reference.exec(authored[0])?.[1]
    const hasBinding = (side, id) => reference.exec(readBinding(side) ?? '')?.[1] === id &&
      ui.spacingVariableMatches(node, side, id)
    const bound = (eligible || settings.showExistingBinding) && spacingCatalog?.names.includes(name) &&
      properties.every(side => hasBinding(side, name))
    const open = anchor => {
      if (!canBind()) return
      const root = anchor.getRootNode()
      const variables = spacingCatalog.names.flatMap(id => {
        const value = ui.resolveSpacingLength(node, id)
        return value === null ? [] : [{ id, name: id.slice(2), value: String(Number(value.toFixed(3))) }]
      })
      ui.openSpacingVariablePicker(anchor, {
        variables, current: bound ? name : null, sourceLabel: spacingCatalog.source,
        fallbackFocus: () => root.getElementById('control-' + property),
        onChoose: id => run(() => {
          const value = ui.spacingVariableValue(id)
          const options = { spacingToken: { name: id, source: spacingCatalog.source } }
          if (settings.submitVariable) return settings.submitVariable(value, options)
          return ui.commitChanges(commit, properties.filter(side => !hasBinding(side, id))
            .map(side => [side, value, node, options]))
        }, { keepPopup: true, rethrow: true }),
      })
    }
    const menu = settings.menu
    const field = controls.numeric(property, label, glyph, {
      scrub: /^padding-(top|right|bottom|left)$/.test(property) && !context.paddingTemplate,
      ...settings,
      ...(bound && { scrub: false }),
      menu: eligible && menu ? {
        ...menu,
        options: [...menu.options, ['variable', 'Apply variable…', { separator: true, icon: 'applyVariable', command: true }]],
        choose: (choice, anchor) => choice === 'variable' ? open(anchor) : menu.choose(choice),
      } : menu,
    })
    const input = field.querySelector('input')
    if (!bound && authored.every(value => value === authored[0])) {
      const scaled = scaledReference.exec(authored[0])
      if (scaled && properties.every(side => {
        const base = ui.resolveSpacingLength(node, scaled[1])
        const actual = getComputedStyle(node).getPropertyValue(side)
        return base !== null && actual.endsWith('px') &&
          Math.abs(parseFloat(actual) - base * Number(scaled[2])) < 0.0001
      })) ui.setTooltip(input, scaled[1] + ' × ' + scaled[2])
      else if (name && properties.every(side => ui.spacingVariableMatches(node, side, name))) {
        ui.setTooltip(input, 'Source variable ' + name)
      }
    }
    if (eligible) {
      const key = input.onkeydown
      input.onkeydown = event => {
        if (event.key !== '=' || event.isComposing || event.currentTarget.readOnly) return key(event)
        event.preventDefault()
        open(event.currentTarget)
      }
    }
    if (eligible && !bound && !menu) {
      const trigger = controls.button('Apply variable to ' + label.toLowerCase(), 'applyVariable',
        event => open(event.currentTarget))
      trigger.classList.add('li-spacing-variable-trigger')
      trigger.setAttribute('aria-haspopup', 'dialog')
      trigger.setAttribute('aria-expanded', 'false')
      field.append(trigger)
    }
    if (!bound) return field
    const pill = ui.element('button', 'li-spacing-variable-pill', input.value)
    pill.type = 'button'
    pill.disabled = disabled
    pill.id = input.id
    pill.dataset.spacingProperties = properties.join(' ')
    pill.setAttribute('aria-label', input.value + ', ' + label + ' variable ' + name.slice(2))
    if (eligible) {
      pill.setAttribute('aria-haspopup', 'dialog')
      pill.setAttribute('aria-expanded', 'false')
      pill.onclick = event => open(event.currentTarget)
    } else if (settings.detachBinding) {
      pill.setAttribute('aria-description', 'Press Backspace or Delete to detach the variable.')
      pill.onclick = event => event.currentTarget.parentElement.querySelector('.li-field-trigger')?.click()
    }
    ui.setTooltip(pill, name + ' · ' + input.value + ' px')
    pill.onkeydown = event => {
      if (event.key !== 'Backspace' && event.key !== 'Delete') return
      if (!eligible && !settings.detachBinding) return
      event.preventDefault()
      const root = event.currentTarget.getRootNode()
      void run(async () => {
        if (settings.detachBinding) return settings.detachBinding()
        const style = getComputedStyle(node)
        const updates = properties.map(side => [side, style.getPropertyValue(side)])
        if (settings.detachPair) {
          if (!canBind() || !properties.every(side => hasBinding(side, name))) {
            throw Error('The padding variable changed. Select the current padding to detach it.')
          }
          if (updates[0][1] === updates[1][1] && await settings.detachPair(updates[0][1])) return
        }
        return ui.commitChanges(commit, updates)
      }).then(() => {
        const focus = root.getElementById('control-' + property) ?? root.getElementById('control-padding-toggle')
        focus?.focus({ preventScroll: true })
      })
    }
    input.replaceWith(pill)
    return field
  }

  ui.spacingStyles = `
    .li-spacing-picker {
      background: var(--li-popup-surface, var(--li-surface));
      color: var(--li-popup-text, var(--li-text));
    }
    .li-spacing-picker .li-color-picker-search {
      border: 0; border-bottom: 1px solid var(--li-popup-border, var(--li-border));
    }
    .li-spacing-picker .li-color-picker-source {
      border-bottom: 1px solid var(--li-popup-border, var(--li-border));
    }
    .li-spacing-picker :is(.li-color-picker-message, .li-color-picker-source, .li-spacing-option-value) {
      color: var(--li-popup-muted, var(--li-muted));
    }
    .li-spacing-picker .li-color-picker-list .li-menu-option[aria-selected="true"] {
      background: var(--li-popup-selected-surface, var(--li-control-selected-surface));
      color: var(--li-popup-selected-text, var(--li-text));
    }
    .li-spacing-picker .li-color-picker-list .li-menu-option[aria-selected="false"]:is(:hover, [data-active]) {
      background: var(--li-popup-field, var(--li-field));
    }
    .li-spacing-option-value { margin-inline-start: auto; }
    .li-spacing-variable-trigger { opacity: 0; }
    .li-field:is(:hover, :focus-within) > .li-spacing-variable-trigger,
    .li-spacing-variable-trigger[aria-expanded="true"] { opacity: 1; }
    @media (hover: none) { .li-spacing-variable-trigger { opacity: 1; } }
    .li-spacing-variable-pill {
      min-width: 0; padding: 0 3px; border-radius: 3px;
      border: 1px solid var(--li-border); background: var(--li-surface); color: var(--li-text);
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    }
  `
})()
