(() => {
  const ui = window.LocalhostInspector

  // Alpha of a solid color from 0 to 1, or undefined when it is not a color.
  ui.colorAlpha = value => value && CSS.supports('color', value) ? ui.colorChannels(value)[3] / 255 : undefined
  ui.opaqueColor = value => {
    const relative = 'color(from ' + value + ' srgb r g b / 1)'
    return CSS.supports('color', relative) ? relative : 'rgb(' + ui.colorChannels(value).slice(0, 3).join(' ') + ')'
  }

  // Legacy sRGB colors keep 8-bit alpha in the browser, so "80" shows as 50.2%, like Figma.
  // Other color spaces keep their exact alpha. One decimal at most, without a trailing ".0".
  ui.alphaPercent = value => {
    const legacy = /^rgba?\(([^)]*)\)$/i.exec(value)
    let percent = 100
    if (legacy) {
      const parts = legacy[1].split(',')
      if (parts.length === 4) percent = Math.round(Number(parts[3]) * 255) / 255 * 100
    } else {
      const alpha = /\/\s*([\d.e+-]+)(%?)\s*\)$/i.exec(value)
      if (alpha) percent = Number(alpha[1]) * (alpha[2] ? 1 : 100)
    }
    return String(Number(percent.toFixed(1)))
  }

  // The same color with another alpha: 8-digit hex for sRGB, "/ alpha" for other color spaces.
  ui.withAlpha = (value, alpha) => {
    const color = value && ui.normalizeSolidColor(value)
    if (!color || !(alpha >= 0 && alpha <= 1)) return null
    const legacy = /^rgba?\(([^)]*)\)$/i.exec(color)
    if (legacy) {
      const channels = legacy[1].split(',').slice(0, 3).map(Number)
      if (!channels.every(channel => Number.isInteger(channel) && channel >= 0 && channel <= 255)) return null
      const byte = Math.round(alpha * 255)
      return '#' + [...channels, ...(byte < 255 ? [byte] : [])].map(channel => channel.toString(16).padStart(2, '0')).join('').toUpperCase()
    }
    const modern = /^((?:oklch|oklab|lch|lab|color)\([^/)]*?)\s*(?:\/[^)]*)?\)$/i.exec(color)
    if (!modern) return null
    const rounded = Number(alpha.toFixed(4))
    return rounded === 1 ? modern[1] + ')' : modern[1] + ' / ' + rounded + ')'
  }

  // Shared opacity cell of a split paint field: the number, then a muted percent sign.
  ui.paintAlphaLane = input => {
    const lane = ui.element('label', 'li-paint-alpha')
    input.classList.add('li-paint-alpha-input')
    lane.append(input, ui.element('span', 'li-paint-percent', '%'))
    return lane
  }

  const hexDigits = value => value.trim().replace(/^#(?=[a-f\d]{6}(?:[a-f\d]{2})?$)/i, '')
  // Fill as Hex | %: 8 digits replace color and alpha, 6 digits keep the alpha, and % changes only alpha.
  ui.fillColorField = (context, controls, property = 'background-color', label = 'Fill color') => {
    const field = controls.color(property, label)
    const hex = field.querySelector('input')
    const current = controls.value(property)
    const solid = current === null ? null : ui.normalizeSolidColor(current)
    if (solid && /^[A-F\d]{8}$/.test(hex.defaultValue)) hex.defaultValue = hex.defaultValue.slice(0, 6)
    ui.bindSelectOnClick(hex)
    controls.inputEvents(hex, draft => {
      const text = hexDigits(draft.value)
      const requested = /^[a-f\d]{6}$/i.test(text) && solid ? ui.withAlpha('#' + text, ui.colorAlpha(solid)) : ui.colorValue(text)
      return context.commit(property, requested)
    }, 'Enter a valid fill color.', value => Boolean(ui.normalizeSolidColor(ui.colorValue(hexDigits(value)))))
    const alpha = ui.element('input')
    alpha.id = 'control-' + property + '-opacity'
    alpha.type = 'text'
    alpha.inputMode = 'decimal'
    alpha.autocomplete = 'off'
    alpha.spellcheck = false
    alpha.min = '0'
    alpha.max = '100'
    alpha.setAttribute('aria-label', label.replace(/ color$/, '') + ' opacity')
    alpha.disabled = context.disabled || !solid
    alpha.defaultValue = solid ? ui.alphaPercent(solid) : ''
    alpha.placeholder = solid ? '' : current === null ? 'Mixed' : '—'
    ui.bindSelectOnClick(alpha)
    controls.inputEvents(alpha, (draft, percent) => {
      const requested = ui.withAlpha(solid, percent / 100)
      if (!requested) throw Error('Change this color’s opacity in the color picker.')
      return context.commit(property, requested)
    }, 'Enter an opacity from 0 to 100%.', value => {
      const percent = ui.evaluateNumber(value.trim(), '%')
      return Number.isFinite(percent) && percent >= 0 && percent <= 100 ? { value: percent } : false
    })
    if (!alpha.disabled) ui.bindNumericStep(alpha, null, null, false)
    field.append(ui.paintAlphaLane(alpha))
    return field
  }

  // Background images paint above background-color. Fill lists them read-only, first layer on top,
  // so a solid base color is never mistaken for the whole paint.
  const layerKinds = [
    [/^repeating-linear-gradient\(/i, 'Repeating linear gradient'], [/^linear-gradient\(/i, 'Linear gradient'],
    [/^repeating-radial-gradient\(/i, 'Repeating radial gradient'], [/^radial-gradient\(/i, 'Radial gradient'],
    [/^repeating-conic-gradient\(/i, 'Repeating conic gradient'], [/^conic-gradient\(/i, 'Conic gradient'],
    [/^(?:url\(|(?:-webkit-)?image-set\(|image\()/i, 'Image'],
  ]
  function topLevelLayers(value) {
    const layers = []
    let depth = 0
    let quote = ''
    let start = 0
    for (let index = 0; index < value.length; index++) {
      const character = value[index]
      if (quote) {
        if (character === '\\') index++
        else if (character === quote) quote = ''
      } else if (character === '"' || character === "'") quote = character
      else if (character === '(') depth++
      else if (character === ')') depth--
      else if (character === ',' && depth === 0) {
        layers.push(value.slice(start, index).trim())
        start = index + 1
      }
    }
    layers.push(value.slice(start).trim())
    return layers.filter(layer => layer && layer !== 'none')
  }
  ui.backgroundImageLayers = style => {
    const value = style.backgroundImage
    if (!value || value === 'none') return null
    const layers = topLevelLayers(value)
    if (!layers.length) return null
    const list = ui.element('div', 'li-paint-layers')
    list.setAttribute('role', 'list')
    list.setAttribute('aria-label', 'Image and gradient layers')
    for (const layer of layers) {
      const name = layerKinds.find(([pattern]) => pattern.test(layer))?.[1] ?? 'Image paint'
      const row = ui.element('div', 'li-field li-paint-layer')
      row.setAttribute('role', 'listitem')
      row.setAttribute('aria-label', name + ', read-only')
      const preview = ui.element('span', 'li-swatch li-paint-layer-preview')
      preview.setAttribute('aria-hidden', 'true')
      if (name.endsWith('gradient')) preview.style.backgroundImage = layer
      row.append(preview, ui.element('span', '', name))
      list.append(row)
    }
    const note = ui.caption('Read-only. Edit these layers in source.')
    note.classList.add('li-paint-layers-note')
    return [list, note]
  }
})()
