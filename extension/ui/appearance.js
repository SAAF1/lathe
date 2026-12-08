(() => {
  const ui = window.LocalhostInspector
  const corners = [
    ['top-left', 'Top-left', 'cornerTopLeft'],
    ['top-right', 'Top-right', 'cornerTopRight'],
    ['bottom-left', 'Bottom-left', 'cornerBottomLeft'],
    ['bottom-right', 'Bottom-right', 'cornerBottomRight'],
  ].map(([side, label, icon]) => ({ property: 'border-' + side + '-radius', label: label + ' corner radius', icon }))
  ui.corners = corners
  const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)$/
  ui.simpleCornerRadius = value => /^(?:\d+\.?\d*|\.\d+)(?:e-\d+)?px$/.test(value)

  // CSSOM can serialize small decimals with an exponent. Journal literals use decimal notation.
  ui.cssDecimal = value => {
    const text = String(value)
    const small = /^(\d)(?:\.(\d+))?e-0*([1-9]\d{0,2})$/.exec(text)
    if (!small) return text
    return '0.' + '0'.repeat(Number(small[3]) - 1) + small[1] + (small[2] ?? '')
  }
  ui.appearanceJournalValue = (property, value) => {
    if (property === 'opacity') return ui.cssDecimal(value)
    return corners.some(corner => corner.property === property) && ui.simpleCornerRadius(value)
      ? ui.cssDecimal(value.slice(0, -2)) + 'px' : value
  }

  function parseDraft(draft, opacity) {
    const text = draft.trim()
    const numberText = opacity ? text.replace(/%$/, '').trimEnd() : text
    const number = Number(numberText)
    const name = opacity ? 'opacity' : 'radius'
    if (!text) return { error: 'Enter ' + (opacity ? 'an opacity.' : 'a radius.') }
    if (!decimal.test(numberText) || !Number.isFinite(number)) return { error: 'Enter a valid ' + name + '.' }
    if (!opacity && number > 2000) return { error: 'Enter a radius of 2,000 px or less.' }
    return { value: Math.max(0, opacity ? Math.min(100, number) : number) }
  }

  // Shift the CSS opacity decimal point without rounding the displayed percentage.
  const percent = value => {
    const [whole, fraction = ''] = ui.cssDecimal(value).split('.')
    const digits = fraction.padEnd(2, '0')
    const remainder = digits.slice(2)
    return Number(whole + digits.slice(0, 2)) + (remainder ? '.' + remainder : '') + '%'
  }

  ui.appearanceSection = (context, controls) => {
    const { style, cornersExpanded, toggleCorners, commitCorners, commitAppearance } = context
    const opacity = style.getPropertyValue('opacity')
    const values = corners.map(({ property }) => style.getPropertyValue(property))
    const mixed = !values.every(value => value === values[0])
    const field = (property, label, glyph, current, submit, scrub, description, readOnly = false, isOpacity = false) => {
      const result = controls.numeric(property, label, glyph, {
        displayValue: current, description, readOnly, parse: draft => parseDraft(draft, isOpacity), submit, scrub,
      })
      if (current === 'Mixed') result.setAttribute('data-mixed', '')
      return result
    }
    const radiusField = (property, label, glyph, current, submit, scrub, readOnly, description) =>
      field(property, label, glyph, ui.simpleCornerRadius(current) ? ui.cssDecimal(parseFloat(current)) : current,
        submit, scrub, readOnly ? label + ': ' + current + '. Editing requires a radius in pixels.' : description, readOnly)
    const opacityField = field('opacity', 'Opacity', 'opacity', percent(opacity), value => {
      const requested = value / 100
      if (requested !== Number(opacity)) return commitAppearance('opacity', ui.cssDecimal(requested))
    }, {
      seed: parseFloat(percent(opacity)), max: 100, format: number => number + '%',
      changes: number => [['opacity', ui.cssDecimal(number / 100)]],
    }, 'Opacity in percent.', false, true)
    const shared = radiusField('border-radius', 'Corner radius', 'cornerRadius', mixed ? 'Mixed' : values[0], value => {
      if (mixed || value !== parseFloat(values[0])) return commitCorners(ui.cssDecimal(value) + 'px')
    }, {
      seed: ui.scrubAverage(values.map(ui.scrubPixels)),
      properties: corners.map(({ property }) => property),
      changes: number => corners.map(({ property }) => [property, number + 'px']),
    }, !values.every(ui.simpleCornerRadius), mixed ? 'Mixed corner radii. Enter a value to set all four.' : undefined)
    const toggle = controls.button('Independent corners', 'independentCorners', toggleCorners)
    toggle.setAttribute('aria-expanded', String(cornersExpanded))
    toggle.setAttribute('aria-pressed', String(cornersExpanded))
    toggle.setAttribute('aria-controls', 'li-independent-corners')
    const grid = ui.element('div', 'li-corner-grid')
    grid.id = 'li-independent-corners'
    grid.hidden = !cornersExpanded
    if (cornersExpanded) grid.append(...corners.map(({ property, label, icon }, index) => {
      const current = values[index]
      return radiusField(property, label, icon, current, value => {
        if (value !== parseFloat(current)) return commitAppearance(property, ui.cssDecimal(value) + 'px')
      }, { seed: ui.scrubPixels(current) }, !ui.simpleCornerRadius(current))
    }))
    const main = ui.row(ui.stack('Opacity', opacityField), ui.stack('Corner radius', shared), toggle)
    main.classList.add('li-appearance-row')
    const section = ui.section('Appearance', main, grid)
    section.classList.add('li-appearance-section')
    return section
  }
})()
