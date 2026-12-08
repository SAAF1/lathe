(() => {
  const ui = window.LocalhostInspector
  const properties = ['font-family', 'font-weight', 'font-size', 'line-height', 'letter-spacing']
  const namePattern = /^--[a-zA-Z_][a-zA-Z0-9_-]{0,78}$/
  const length = /^-?(?:\d+(?:\.\d+)?|\.\d+)(px|rem)$/i
  const number = /^(?:\d+(?:\.\d+)?|\.\d+)$/
  const family = /^(?:"[^"\r\n\\{};]+"|'[^'\r\n\\{};]+'|[\p{L}\p{N}_-]+(?: +[\p{L}\p{N}_-]+)*)(?: *, *(?:"[^"\r\n\\{};]+"|'[^'\r\n\\{};]+'|[\p{L}\p{N}_-]+(?: +[\p{L}\p{N}_-]+)*))*$/u
  const style = document.createElement('span').style

  ui.fontFamilyOptions = (node, catalog) => {
    const computed = getComputedStyle(node)
    const options = new Map()
    for (const { name, fallback } of catalog) {
      let raw = computed.getPropertyValue(name).trim() || fallback || ''
      const alias = /^var\(\s*(--[\w-]+)\s*\)$/.exec(raw)
      if (alias) raw = computed.getPropertyValue(alias[1]).trim()
      if (raw.length > 512 || !family.test(raw) || !CSS.supports('font-family', raw) ||
          /^(inherit|initial|unset|revert|revert-layer)$/i.test(raw)) continue
      style.fontFamily = raw
      const label = name.replace(/^--(?:font-family-|font-)?/, '').replace(/-/g, ' ')
      options.set(style.fontFamily, label[0].toUpperCase() + label.slice(1))
    }
    return options
  }

  ui.textStyleProperties = properties
  ui.supportsTextStyle = node => Array.from(node.children).every(child =>
    !child.textContent.trim() || child.matches('svg,script,style,template,[hidden]') ||
    getComputedStyle(child).display === 'none',
  )
  ui.textStyleReference = (name, property, fallback) =>
    'var(' + name + '-' + property + (fallback === undefined ? '' : ', ' + fallback) + ')'

  ui.hasTextStyleReference = (node, name, property, draftFallback) => {
    const declaration = ui.authoredProperty(node, property)
    if (declaration === ui.textStyleReference(name, property, draftFallback)) return true
    if (draftFallback !== undefined || !declaration) return false
    const token = name + '-' + property
    if (/^var\(\s*(--[\w-]+)\s*[,)]/i.exec(declaration)?.[1] !== token ||
        !globalThis.CSSStyleValue?.parse || !globalThis.CSSUnparsedValue) return false
    // Typed OM tokenizes nested fallbacks and preserves any text outside the var().
    try {
      const parts = CSSStyleValue.parse(property, declaration)
      return parts instanceof CSSUnparsedValue && parts.length === 1 && parts[0].variable === token
    } catch {
      return false
    }
  }

  ui.captureTextStyle = node => {
    if (!node?.isConnected || !ui.supportsTextStyle(node)) return null
    const computed = getComputedStyle(node)
    const values = Object.fromEntries(properties.map(property => [property, computed.getPropertyValue(property).trim()]))
    if (Object.entries(values).some(([property, value]) => !value || value.length > (property === 'font-family' ? 512 : 100)) ||
        !family.test(values['font-family']) || !number.test(values['font-weight']) ||
        Number(values['font-weight']) < 1 || Number(values['font-weight']) > 1000) return null
    for (const property of properties.slice(2)) {
      const value = values[property]
      if (value === 'normal' && property !== 'font-size') continue
      const pixels = parseFloat(value)
      if (length.exec(value)?.[1] !== 'px' || Math.abs(pixels) > 2000 ||
          (pixels < 0 && property !== 'letter-spacing')) return null
    }
    return values
  }

  ui.textStyleValues = (node, name) => {
    if (!namePattern.test(name)) return null
    const computed = getComputedStyle(node)
    const values = {}
    for (const property of properties) {
      const value = computed.getPropertyValue(name + '-' + property).trim()
      if (!value || value.length > (property === 'font-family' ? 512 : 100) || !CSS.supports(property, value)) return null
      values[property] = value
    }
    if (!family.test(values['font-family']) || /^(inherit|initial|unset|revert|revert-layer)$/i.test(values['font-family'])) return null
    style.fontFamily = values['font-family']
    values['font-family'] = style.fontFamily
    const weight = values['font-weight'].toLowerCase()
    if (weight === 'normal' || weight === 'bold') values['font-weight'] = weight === 'normal' ? '400' : '700'
    else if (number.test(weight) && Number(weight) >= 1 && Number(weight) <= 1000) values['font-weight'] = String(Number(weight))
    else return null
    for (const property of properties.slice(2)) {
      const value = values[property].toLowerCase()
      if (value === 'normal' && property !== 'font-size') continue
      const unit = length.exec(value)?.[1]
      const amount = parseFloat(value)
      if (!unit && value !== '0' && !(property === 'line-height' && number.test(value))) return null
      const pixels = unit === 'rem' ? amount * parseFloat(getComputedStyle(node.ownerDocument.documentElement).fontSize)
        : unit || property !== 'line-height' ? amount : amount * parseFloat(values['font-size'])
      if (!Number.isFinite(pixels) || Math.abs(pixels) > 2000 || (pixels < 0 && property !== 'letter-spacing')) return null
      values[property] = Number(pixels.toFixed(5)) + 'px'
    }
    return values
  }

  ui.textStyleMatches = (observed, expected) => observed === expected ||
    (observed.endsWith('px') && expected?.endsWith('px') &&
      Math.abs(parseFloat(observed) - parseFloat(expected)) <= Math.max(0.0001, Math.abs(parseFloat(expected)) * 0.000005))

  ui.matchesUnmarkedType = (root, token, values) => {
    if (token.proof?.var) return false
    function matches(property, raw) {
      if (raw == null) return false
      let value = String(raw)
      if (property === 'font-family') {
        if (!CSS.supports(property, value)) return false
        style.fontFamily = value
        value = style.fontFamily
      } else if (value.endsWith('rem')) value = parseFloat(value) * parseFloat(getComputedStyle(root).fontSize) + 'px'
      else if (property === 'line-height' && number.test(value)) value = Number(value) * parseFloat(values['font-size']) + 'px'
      return ui.textStyleMatches(values[property], value)
    }
    if (token.kind === 'recipe') {
      const fields = Object.entries(token.fields ?? {})
      if (!fields.length || fields.every(([, field]) => field?.proof?.var)) return false
      const modes = new Set(['light', ...fields.flatMap(([, field]) => Object.keys(field?.values ?? {}))])
      return [...modes].some(mode => fields.every(([key, field]) => {
        const property = key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())
        return properties.includes(property) && (typeof field === 'object' && field !== null ?
          matches(property, field.values?.[mode] ?? field.values?.light) : matches(property, field))
      }))
    }
    const property = { family: 'font-family', size: 'font-size', weight: 'font-weight',
      'line-height': 'line-height', 'letter-spacing': 'letter-spacing' }[token.kind]
    if (!property) return false
    const literal = Array.isArray(token.value) ? token.kind === 'family' ? token.value.join(', ') : token.value[0] : token.value
    return [literal, ...Object.values(token.values ?? {})].some(raw => matches(property, raw))
  }

  ui.textStyleName = (node, catalog) => {
    if (!catalog) return null
    const name = catalog.names.find(name => properties.every(property =>
      ui.hasTextStyleReference(node, name, property),
    ))
    const values = name && ui.textStyleValues(node, name)
    const computed = values && getComputedStyle(node)
    return computed && properties.every(property => ui.textStyleMatches(computed.getPropertyValue(property), values[property]))
      ? name : null
  }
})()
