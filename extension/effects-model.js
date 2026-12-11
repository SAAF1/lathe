(() => {
  const ui = window.LocalhostInspector
  const properties = ['box-shadow', 'filter', 'backdrop-filter']
  const types = { drop: 'box-shadow', inner: 'box-shadow', layer: 'filter', background: 'backdrop-filter' }
  const defaults = { type: 'drop', x: 0, y: 4, blur: 4, spread: 0, color: [0, 0, 0, 0.25], hidden: false }
  const number = '[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?'
  const px = new RegExp('^(' + number + ')(px)?$', 'i')
  const rgb = new RegExp('^rgba?\\(\\s*(' + number + ')\\s*,\\s*(' + number + ')\\s*,\\s*(' + number + ')(?:\\s*,\\s*(' + number + '))?\\s*\\)$', 'i')
  const contextColor = /^(?:currentcolor|accentcolor(?:text)?|activetext|button(?:border|face|text)|canvas(?:text)?|field(?:text)?|graytext|highlight(?:text)?|linktext|mark(?:text)?|selecteditem(?:text)?|visitedtext)$/i
  const between = (value, min, max) => Number.isFinite(value) && value >= min && value <= max
  const length = token => {
    const match = px.exec(token)
    if (!match) return NaN
    const value = Number(match[1])
    return match[2] || value === 0 ? value : NaN
  }
  const colorCSS = ([r, g, b, a]) => `rgba(${r}, ${g}, ${b}, ${a})`

  function color(value) {
    if (/^#[\da-f]{3,8}$/i.test(value) && [4, 5, 7, 9].includes(value.length)) {
      const hex = value.length <= 5 ? [...value.slice(1)].map(c => c + c).join('') : value.slice(1)
      const channels = hex.match(/../g).map(c => parseInt(c, 16))
      return [...channels.slice(0, 3), (channels[3] ?? 255) / 255]
    }
    const match = rgb.exec(value)
    if (!match) return null
    const channels = match.slice(1, 4).map(Number)
    const alpha = Number(match[4] ?? 1)
    if (channels.every(channel => between(channel, 0, 255)) && between(alpha, 0, 1)) return [...channels, alpha]
    return null
  }

  function readShadow(layer, authored) {
    if (!CSS.supports('box-shadow', layer)) return null
    // A color function is one term even when its channels contain spaces or commas.
    const terms = layer.trim().match(/[^\s(),]+\([^()]*\)|[^\s(),]+/g) ?? []
    const values = []
    let paint = null
    let inset = false
    for (const token of terms) {
      if (token.toLowerCase() === 'inset') { inset = true; continue }
      const size = length(token)
      if (Number.isFinite(size)) { values.push(size); continue }
      if (paint) return null
      paint = color(token)
      if (!paint && authored && /^(?:[a-z]+|(?:rgba?|hsla?|hwb)\([^()]+\))$/i.test(token) && !contextColor.test(token)) {
        const normalized = ui.normalizeSolidColor(token)
        paint = normalized && color(normalized)
      }
      if (!paint) return null
    }
    const [x, y, blur = 0, spread = 0] = values
    if (!paint || values.length > 4 || ![x, y, spread].every(n => between(n, -200, 200)) || !between(blur, 0, 200)) return null
    return { type: inset ? 'inner' : 'drop', x, y, blur, spread, color: paint, hidden: false }
  }

  function parse(property, value, authored = false) {
    if (value === 'none') return []
    if (property !== 'box-shadow') {
      const blur = length(/^blur\(\s*([^()\s]+)\s*\)$/i.exec(value)?.[1] ?? '')
      return between(blur, 0, 200) ? [{ type: property === 'filter' ? 'layer' : 'background', blur, hidden: false }] : null
    }
    if (value.length > 768 || !CSS.supports(property, value)) return null
    const layers = value.split(/,(?![^()]*\))/).map(layer => readShadow(layer, authored))
    return layers.length <= 8 && layers.every(Boolean) ? layers : null
  }

  function serialize(property, rows, includeHidden = false) {
    return rows.filter(row => types[row.type] === property && (includeHidden || !row.hidden)).map(row => {
      if (property !== 'box-shadow') return `blur(${row.blur}px)`
      const { type, x, y, blur, spread, color } = row
      return `${type === 'inner' ? 'inset ' : ''}${x}px ${y}px ${blur}px ${spread}px ${colorCSS(color)}`
    }).join(', ') || 'none'
  }

  function matches(expected, observed) {
    // Chromium serializes computed lengths and alpha to fewer decimal places.
    const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a))
    return expected && observed && expected.length === observed.length && expected.every((row, i) => {
      const other = observed[i]
      return row.type === other.type && ['x', 'y', 'blur', 'spread'].every(key =>
        row[key] === other[key] || near(row[key], other[key], 0.000005)) && (!row.color || row.color.every((n, j) =>
        j === 3 ? Math.round(n * 255) === Math.round(other.color[j] * 255) : near(n, other.color[j], 0.000005)))
    })
  }

  function currentValue(node, property, style = getComputedStyle(node)) {
    const computed = style.getPropertyValue(property)
    const transition = node.getAnimations().find(animation =>
      animation.transitionProperty === property && animation.effect?.target === node &&
      !animation.effect.pseudoElement && (animation.pending || animation.playState === 'running'))
    if (!transition) return computed
    // The browser supplies the cascaded endpoint even while painting an intermediate frame.
    const key = property.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())
    return transition.effect.getKeyframes().at(-1)?.[key] ?? computed
  }

  const shadowSlots = ['inset-shadow', 'inset-ring-shadow', 'ring-offset-shadow', 'ring-shadow', 'shadow']
  const filterSlots = ['blur', 'brightness', 'contrast', 'grayscale', 'hue-rotate', 'invert', 'saturate', 'sepia']
  const backdropSlots = [...filterSlots.slice(0, 6), 'opacity', ...filterSlots.slice(6)].map(slot => 'backdrop-' + slot)
  const isPlaceholder = row => row?.type === 'drop' && ![row.x, row.y, row.blur, row.spread, row.color[3]].some(Boolean)

  function tailwindSource(node, property, winner, style) {
    if (!winner.selector?.startsWith('.')) return null
    const shadow = property === 'box-shadow'
    const slots = shadow ? shadowSlots : property === 'filter' ? [...filterSlots, 'drop-shadow'] : backdropSlots
    const expected = slots.map(slot => `var(--tw-${slot}${shadow ? '' : ','})`).join(shadow ? ',' : '')
    if (winner.value.replace(/[ \t\n\r\f]/g, '') !== expected) return null
    const values = slots.map(slot => ui.tailwindEffectSlot(node, '--tw-' + slot, style))
    if (values.some(slot => !slot)) return null
    const main = values[shadow ? values.length - 1 : 0]
    if (shadow) {
      const placeholders = values.slice(0, -1).map(slot => readShadow(slot.value, true))
      if (placeholders.some(row => !isPlaceholder(row))) return { reason: 'Tailwind rings and separate inset shadows are read-only.' }
      if (!main.authored || [...main.authored.matchAll(/var\(\s*([\w-]+)/gi)].some(([, name]) => name !== '--tw-shadow-color')) return null
      const layers = parse(property, main.value, true)
      if (!layers) return null
      const composed = [...placeholders, ...layers]
      const rows = layers.length === 1 && isPlaceholder(layers[0]) ? [] : layers
      return { rows, composed, key: values }
    }
    if (values.slice(1).some(slot => slot.value)) return { reason: 'Tailwind filter chains are read-only.' }
    if (main.value && (!main.authored || /var\(/i.test(main.authored))) return null
    const rows = parse(property, main.value || 'none', true)
    return rows && { rows, composed: rows, key: values }
  }

  function source(node, property, originalInline, style = getComputedStyle(node)) {
    const winner = ui.authoredEffect(node, property, originalInline)
    const value = winner?.value ?? 'none'
    const tailwind = winner && !winner.uncertain && value.includes('var(') && tailwindSource(node, property, winner, style)
    const rows = winner !== null && !winner?.uncertain && (tailwind?.rows ?? parse(property, value, true))
    const signature = rows ? JSON.stringify([winner?.ownerPath, winner?.selector, value, winner?.priority,
      originalInline.value, originalInline.priority, ...(tailwind?.key ? [tailwind.key] : [])]) : null
    return { rows, value: winner?.value, priority: winner?.priority ?? '', signature,
      composed: tailwind?.composed, reason: tailwind?.reason }
  }

  function read(node, property, originalInline, style = getComputedStyle(node)) {
    const inline = { value: node.style.getPropertyValue(property), priority: node.style.getPropertyPriority(property) }
    const authored = source(node, property, originalInline, style)
    const current = currentValue(node, property, style)
    const original = inline.value === originalInline.value && inline.priority === originalInline.priority
    const declaration = original ? authored.rows : parse(property, inline.value, true)
    const observed = original && authored.composed && property === 'box-shadow'
      ? current.split(/,(?![^()]*\))/).map(layer => readShadow(layer, true)) : parse(property, current)
    const expected = original ? authored.composed ?? declaration : declaration
    const rows = authored.signature && observed?.every(Boolean) && matches(expected, observed) ? declaration : null
    const css = rows ? serialize(property, rows) : null
    return { property, rows: css?.length <= 768 ? rows : null, css, authored, current, originalInline,
      key: JSON.stringify([observed?.every(Boolean) ? serialize(property, observed) : current, inline.value, inline.priority, authored.signature, authored.value]) }
  }

  function allows(state, rows, type, exclude) {
    const property = types[type]
    return Boolean(state[property]?.rows) && rows.filter(row => row.id !== exclude && types[row.type] === property).length <
      (property === 'box-shadow' ? 8 : 1)
  }

  function addType({ state, rows }) {
    return ['drop', 'layer', 'background'].find(type => allows(state, rows, type))
  }

  function change(snapshot, id, action) {
    const { rows, state } = snapshot
    const row = rows.find(row => row.id === id)
    if (action.kind === 'add') {
      const type = addType(snapshot)
      if (!type) throw Error('There is no available effect type.')
      const added = type === 'drop' ? { ...defaults, id } : { type, id, blur: defaults.blur, hidden: false }
      return [added, ...rows]
    }
    if (!row || !state[types[row.type]].rows) throw Error('This effect changed. Reopen its settings and try again.')
    if (action.kind === 'remove') return rows.filter(item => item !== row)
    let next
    if (action.kind === 'type' && allows(state, rows, action.value, id)) {
      next = types[row.type] === types[action.value] ? { ...row, type: action.value } :
        { ...(types[action.value] === 'box-shadow' ? defaults : {}), id, type: action.value, blur: row.blur, hidden: row.hidden }
    }
    if (action.kind === 'visibility') next = { ...row, hidden: !row.hidden }
    if (action.kind === 'number' && between(action.value, action.field === 'blur' ? 0 : -200, 200)) {
      next = { ...row, [action.field]: action.value }
    }
    if (action.kind === 'color') {
      const paint = color(action.value)
      if (paint) next = { ...row, color: action.keepAlpha ? [...paint.slice(0, 3), row.color[3]] : paint }
    }
    if (action.kind === 'opacity' && between(action.value, 0, 100)) next = { ...row, color: [...row.color.slice(0, 3), action.value / 100] }
    if (!next) throw Error('This effect value is unavailable.')
    if (JSON.stringify(next) === JSON.stringify(row)) return rows
    return rows.map(item => item === row ? next : item)
  }

  function changes(snapshot, rows) {
    return properties.filter(property => snapshot.state[property].rows).flatMap(property => {
      const next = serialize(property, rows)
      if (next.length > 768) throw Error('This shadow stack is too long to save.')
      return next === serialize(property, snapshot.rows) ? [] : [[property, next]]
    })
  }

  function commitChanges(snapshot, rows) {
    return properties.filter(property => snapshot.state[property].rows).flatMap(property => {
      const preview = serialize(property, rows)
      const source = serialize(property, rows, true)
      if (preview.length > 768 || source.length > 768) throw Error('This shadow stack is too long to save.')
      if (preview === serialize(property, snapshot.rows) && source === serialize(property, snapshot.rows, true)) return []
      return [[property, preview, source === preview ? undefined : source]]
    })
  }

  ui.effects = { commitChanges, properties, types, source, read, parse, serialize, matches, currentValue, allows, addType, change, changes, colorCSS, color,
    supports: (node, style) => node instanceof HTMLElement && !['contents', 'none'].includes(style.display) && node.getClientRects().length > 0 }
})()
