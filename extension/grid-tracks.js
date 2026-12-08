(() => {
  const ui = window.LocalhostInspector
  ui.gridTrackProperties = ['grid-template-columns', 'grid-template-rows']
  const number = '(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?'
  const lengthToken = new RegExp('(' + number + ')(%|[a-z]+)', 'ig')
  const mathFunctions = new Set(['calc', 'min', 'max', 'clamp'])
  const track = new RegExp('^(?:minmax\\((.+?), (' + number + ')fr\\)|(' + number + ')fr)(?=\\s|$)', 'i')
  const repeat = /^repeat\(([1-9]\d?),\s*(.+)\)$/i
  const value = (count, primitive) => `repeat(${count}, ${primitive})`

  function parse(template) {
    const repeated = repeat.exec(template)
    let rest = repeated?.[2] ?? template
    let primitive, min, factor
    let count = 0
    while (rest) {
      const match = track.exec(rest)
      if (!match) return null
      const [next, minimum, innerFactor, bareFactor] = match
      if (next.length > 88 || (primitive && next !== primitive)) return null
      factor = Number(innerFactor ?? bareFactor)
      if (!(factor > 0) || !Number.isFinite(factor)) return null
      if (!primitive && minimum && (/ [*/] /.test(minimum) || !CSS.supports('grid-template-columns', `minmax(${minimum}, 1fr)`) ||
          Array.from(minimum.matchAll(/([a-z-]+)\(/gi)).some(([, fn]) => !mathFunctions.has(fn.toLowerCase())))) return null
      primitive = next
      min = minimum
      rest = rest.slice(next.length).trimStart()
      if (++count > 24) return null
    }
    if (repeated && count !== 1) return null
    count = repeated ? Number(repeated[1]) : count
    const canonical = value(count, primitive)
    return count >= 1 && count <= 24 && canonical.length <= 100 ? { count, primitive, min, factor, canonical } : null
  }

  ui.gridTrackValue = value
  ui.parseGridTrack = parse
  ui.gridLayoutProperties = [...ui.gridTrackProperties, 'gap', 'row-gap', 'column-gap',
    'justify-items', 'align-items', 'justify-content', 'align-content']
  ui.gridLayoutSupports = (node, property) => {
    const style = getComputedStyle(node)
    return ui.gridLayoutProperties.includes(property) && (/(?:^|-)gap$/.test(property)
      ? ui.supportsGridGaps(style) : ui.isGrid(style))
  }
  ui.gridTrackSource = (node, property, originalInline) => {
    const winner = ui.authoredGridTrack(node, property, originalInline)
    return winner ? JSON.stringify([winner.value, winner.priority, winner.inline]) : null
  }

  function sameMinimum(node, style, authored, computed) {
    if (authored === computed) return true
    if (!authored || !computed) return false
    const resolved = authored.replace(lengthToken, (token, number, unit) => {
      if (unit === 'em') return Number(number) * parseFloat(style.fontSize) + 'px'
      if (unit === 'rem') return Number(number) * parseFloat(getComputedStyle(node.ownerDocument.documentElement).fontSize) + 'px'
      // Typed OM can convert absolute lengths independently of the element.
      try { return CSSNumericValue.parse(token).to('px').value + 'px' }
      catch { return token }
    })
    if (authored === resolved) return false
    const probe = node.ownerDocument.createElement('div').style
    probe.gridTemplateColumns = `minmax(${resolved}, 1fr)`
    return parse(probe.gridTemplateColumns)?.min === computed
  }

  ui.gridTrackState = (node, property, style = getComputedStyle(node)) => {
    const declaration = ui.authoredGridTrack(node, property)
    const authored = declaration?.value
    const tracks = ui.isGrid(style) && style.gridTemplateAreas === 'none' && authored && parse(authored)
    if (!tracks) return { authored }
    // Legacy CSSOM returns used pixels, potentially including implicit tracks.
    // Typed OM preserves the explicit template but resolves relative minima.
    const typed = node.computedStyleMap?.().get(property)?.toString()
    if (typed !== undefined) {
      const computed = parse(typed)
      if (computed?.count !== tracks.count || computed.factor !== tracks.factor ||
          !sameMinimum(node, style, tracks.min, computed.min)) return { authored }
    } else if (tracks.min && Array.from(tracks.min.matchAll(lengthToken)).some(([, , unit]) => unit !== 'px' && unit !== '%')) {
      return { authored }
    }
    return { ...tracks, authored, priority: declaration.priority }
  }
  ui.gridTrackCurrent = entry => ui.gridTrackState(entry.node, entry.property).canonical === entry.requested &&
    ui.gridTrackSource(entry.node, entry.property, entry.gridOriginalInline) === entry.gridSource
})()
