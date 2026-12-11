(() => {
  const ui = window.LocalhostInspector
  const strokeLonghand = /^border-(top|right|bottom|left)-(width|style|color)$/
  ui.dimensionMatches = (requested, observed) => {
    const pixels = ui.scrubPixels(requested)
    const used = ui.scrubPixels(observed)
    // Chromium lays out box dimensions on a 1/64 CSS pixel grid.
    return Math.abs(pixels - used) < 0.017
  }
  ui.strokeWidthMatches = (node, requested, observed) => {
    const width = ui.scrubPixels(requested)
    const used = ui.scrubPixels(observed)
    if (width === used) return true
    if (!(width > 0) || Number.isInteger(width)) return false
    // Chromium snaps a positive border to whole CSS pixels at normal zoom.
    const zoom = node.currentCSSZoom || 1
    const quantized = Math.max(1, Math.floor(width * zoom)) / zoom
    return Math.abs(quantized - used) < 0.001 && Math.abs(width - used) < 1
  }
  ui.canRestoreStrokeDeclaration = (style, property) => {
    if (strokeLonghand.test(property)) {
      // CSSOM exposes the name but no restorable value when a shorthand
      // such as border: var(--stroke) still needs substitution.
      return style.getPropertyValue(property) !== '' || !Array.from(style).includes(property)
    }
    if (property === 'border-color') {
      return style.getPropertyValue(property) !== '' ||
        !Array.from(style).some(name => /^border-(top|right|bottom|left)-color$/.test(name))
    }
    return true
  }
  const layoutProperties = new Set([...ui.gridLayoutProperties, 'flex-direction', 'flex-wrap'])
  ui.canRestoreLayoutDeclaration = (style, property) => {
    if (!layoutProperties.has(property) || style.getPropertyValue(property)) return true
    const names = property === 'gap' ? ui.gapAxes : [property]
    return !Array.from(style).some(name => names.includes(name))
  }
  ui.commitSelectionPaints = async (paints, value, context) => {
    const entries = []
    try {
      for (const { node, property } of paints) {
        if (!context.valid()) throw Error('Selection changed.')
        const target = ui.describePreviewTarget(node)
        const entry = await context.apply(node, property, value, context.valid)
        entry.liveTarget = target
        entries.push(entry)
      }
      const records = await Promise.all(entries.map(async entry => ({
        ...await context.editRecord(entry, entry.liveTarget), intent: 'selected occurrence only',
      })))
      if (!context.valid() || entries.some(entry => !ui.matchesPreviewTarget(entry.node, entry.liveTarget) ||
          !ui.ownsPreviewDeclaration(entry))) throw Error('Selection changed.')
      await context.persist(records)
      if (!context.valid()) {
        for (const entry of entries.reverse()) context.discardTemporary(entry)
        return
      }
      entries.forEach((entry, index) => context.remember({ ...records[index], group: records[0].id }, entry))
    } catch (error) {
      for (const entry of entries.reverse()) context.discardTemporary(entry)
      throw error
    }
  }

  ui.createStylePreview = (catalogs, originalInline) => {
    const temporary = new Set()
    const radiusShorthands = new WeakMap()
    const corners = ui.corners.map(({ property }) => property)
    const inlineValue = (style, property) => ({
      property, value: style.getPropertyValue(property), priority: style.getPropertyPriority(property),
    })
    function pendingRadius(node, property, prior) {
      if (prior || !corners.includes(property) || !Array.from(node.style).includes(property)) return
      const shorthand = inlineValue(node.style, 'border-radius')
      if (shorthand.value) radiusShorthands.set(node, shorthand)
      const original = radiusShorthands.get(node)
      if (!original) throw Error('The browser cannot restore this inline corner radius.')
      return original
    }

    const shorthandParts = property => property === 'gap' ? ui.gapAxes
      : /^border-(color|width)$/.test(property) ? ['top', 'right', 'bottom', 'left'].map(side => 'border-' + side + '-' + property.slice(7))
      : null

    function remove(entry, preservedParts) {
      const { node, property, prior, priorPriority, priorRadius, priorParts, hadInlineStyle } = entry
      const owned = ui.ownsPreviewDeclaration(entry)
      if (!owned || preservedParts?.size) {
        // A later app change can take over just one side or axis of a shorthand.
        // Restore only the parts Inspector still owns and leave app-owned parts alone.
        if (property === 'gap' && prior && !priorParts) {
          const peers = ui.gapAxes.filter(part => preservedParts?.has(part) || (!owned &&
            (node.style.getPropertyValue(part) !== ui.previewPartValue(entry, part) || node.style.getPropertyPriority(part))))
            .map(part => inlineValue(node.style, part))
          if (peers.length < ui.gapAxes.length) {
            node.style.setProperty(property, prior, priorPriority)
            for (const peer of peers) {
              if (peer.value) node.style.setProperty(peer.property, peer.value, peer.priority)
              else node.style.removeProperty(peer.property)
            }
          }
        }
        for (const { property: part, value, priority } of priorParts ?? []) {
          if (preservedParts?.has(part)) continue
          if (!owned && (node.style.getPropertyValue(part) !== ui.previewPartValue(entry, part) || node.style.getPropertyPriority(part))) continue
          if (value) node.style.setProperty(part, value, priority)
          else node.style.removeProperty(part)
        }
        if (!hadInlineStyle && node.getAttribute('style') === '') node.removeAttribute('style')
        return
      }
      if (priorRadius) {
        // A var() shorthand leaves an empty CSSOM value on each unresolved
        // longhand. Restore the binding, then reapply current explicit peers.
        const inline = Array.from(node.style)
        const peers = corners.filter(corner => corner !== property).map(corner => inlineValue(node.style, corner))
        node.style.setProperty(priorRadius.property, priorRadius.value, priorRadius.priority)
        for (const peer of peers) {
          if (peer.value) node.style.setProperty(peer.property, peer.value, peer.priority)
          else if (!inline.includes(peer.property)) node.style.removeProperty(peer.property)
        }
      } else if (prior) node.style.setProperty(property, prior, priorPriority)
      else node.style.removeProperty(property)
      if (!hadInlineStyle && node.getAttribute('style') === '') node.removeAttribute('style')
    }
    function trackEdit(node, property, requested) {
      if (!ui.gridTrackProperties.includes(property)) return null
      const current = ui.gridTrackState(node, property)
      const next = ui.parseGridTrack(requested)
      if (!current.count || next?.canonical !== requested || next.primitive !== current.primitive) {
        throw Error('The grid template changed or can no longer be edited safely.')
      }
      const gridOriginalInline = originalInline(node, property)
      return { priority: current.priority, gridOriginalInline,
        gridSource: ui.gridTrackSource(node, property, gridOriginalInline), before: current.canonical }
    }
    function effectEdit(node, property, requested) {
      if (!ui.effects.properties.includes(property)) return null
      const effectOriginalInline = originalInline(node, property)
      const state = ui.effects.read(node, property, effectOriginalInline)
      const next = ui.effects.parse(property, requested)
      if (!ui.effects.supports(node, getComputedStyle(node)) || !state.rows || !next || requested.length > 768) {
        throw Error('This effect cannot be edited and restored safely.')
      }
      return { effectsSource: state.authored.signature, effectOriginalInline, priority: state.authored.priority, before: state.css }
    }
    function effectMatches(entry, requested, observed) {
      const { node, property } = entry
      return ui.effects.matches(ui.effects.parse(property, requested), ui.effects.parse(property, observed)) &&
        ui.effects.source(node, property, entry.effectOriginalInline).signature === entry.effectsSource
    }
    function stage(node, property, requested, before) {
      if (!ui.canRestoreStrokeDeclaration(node.style, property)) {
        throw Error('This inline border declaration cannot be restored safely.')
      }
      if (!ui.canRestoreLayoutDeclaration(node.style, property)) {
        throw Error('This inline layout declaration cannot be restored safely.')
      }
      if (!CSS.supports(property, requested)) throw Error('That value is not valid for this control')
      const hadInlineStyle = node.hasAttribute('style')
      const prior = node.style.getPropertyValue(property)
      const priorPriority = node.style.getPropertyPriority(property)
      const priorRadius = pendingRadius(node, property, prior)
      if (property === 'padding' && [...node.style].some(key => /^padding-(top|right|bottom|left)$/.test(key))) {
        throw Error('Use individual sides when padding is already set inline')
      }
      const track = trackEdit(node, property, requested)
      const effect = effectEdit(node, property, requested)
      node.style.setProperty(property, requested, track?.priority ?? effect?.priority)
      const entry = { node, property, requested: node.style.getPropertyValue(property), before, ...track, ...effect, prior, priorPriority,
        priorRadius, hadInlineStyle }
      temporary.add(entry)
      if (track && (!ui.ownsPreviewDeclaration(entry) || !ui.gridTrackCurrent(entry))) {
        discardTemporary(entry)
        throw Error('The browser kept a different grid template.')
      }
      if (effect && (!ui.ownsPreviewDeclaration(entry) || !effectMatches(entry, requested, ui.effects.currentValue(node, property)))) {
        discardTemporary(entry)
        throw Error('The browser kept a different effect.')
      }
      return entry
    }
    function scrub(node, properties) {
      const initial = properties.map(property => inlineValue(node.style, property))
      let entries = []
      const owns = () => entries.every(ui.ownsPreviewDeclaration) && initial.every(({ property, value, priority }) =>
        entries.some(entry => entry.property === property) ||
        (node.style.getPropertyValue(property) === value && node.style.getPropertyPriority(property) === priority))
      function clear() {
        for (const entry of entries.reverse()) discardTemporary(entry)
        entries = []
      }
      function replace(changes) {
        for (const [property, value] of changes) entries.push(stage(node, property, value))
      }
      const effectTakeovers = () => entries.filter(entry => entry.effectsSource && temporary.has(entry) && !ui.ownsPreviewDeclaration(entry))
      return { owns, clear, replace, effectTakeovers }
    }
    async function apply(node, property, requested, isCurrent, { colorToken, pendingColor, spacingToken, textStyleToken, pendingTextStyle, gridLayout } = {}) {
      const { colorCatalog, spacingCatalog, textStyleCatalog } = catalogs()
      if (colorToken && (
        !ui.supportsColorVariable(node, property) || requested !== ui.colorVariableValue(colorToken.name) ||
        colorToken.source !== colorCatalog?.source || !colorCatalog.names.includes(colorToken.name) ||
        !ui.resolveColorVariable(node, colorToken.name)
      )) throw Error('This color variable is unavailable for the selected color.')
      if (pendingColor && (
        property !== 'background-color' || !ui.supportsColorVariable(node, property) ||
        pendingColor.source !== colorCatalog?.source || requested !== pendingColor.value
      )) throw Error('The color source is unavailable.')
      if (spacingToken && (
        requested !== ui.spacingVariableValue(spacingToken.name) ||
        spacingToken.source !== spacingCatalog?.source || !spacingCatalog.names.includes(spacingToken.name) ||
        !ui.supportsSpacingVariable(node, property) || ui.resolveSpacingLength(node, spacingToken.name) === null
      )) throw Error('This spacing variable is unavailable for the selected field.')
      if (textStyleToken && (
        !ui.textStyleProperties.includes(property) || requested !== ui.textStyleReference(textStyleToken.name, property) ||
        textStyleToken.source !== textStyleCatalog?.source || !textStyleCatalog.names.includes(textStyleToken.name) ||
        !ui.supportsTextStyle(node) || !ui.textStyleValues(node, textStyleToken.name)
      )) throw Error('This text style is unavailable for the selected text.')
      if (pendingTextStyle && (
        !ui.textStyleProperties.includes(property) ||
        requested !== ui.textStyleReference(pendingTextStyle.name, property, pendingTextStyle.values[property]) ||
        pendingTextStyle.source !== textStyleCatalog?.source || !ui.supportsTextStyle(node)
      )) throw Error('This text style preview is unavailable for the selected text.')
      if (!ui.canRestoreStrokeDeclaration(node.style, property)) {
        throw Error('This inline border declaration cannot be restored safely.')
      }
      if (!ui.canRestoreLayoutDeclaration(node.style, property)) {
        throw Error('This inline layout declaration cannot be restored safely.')
      }
      if (!CSS.supports(property, requested)) throw Error('That value is not valid for this control')
      if (gridLayout && !ui.gridLayoutSupports(node, property)) throw Error('The selected container no longer supports this Grid edit.')
      const track = trackEdit(node, property, requested)
      const baseline = track?.before ?? getComputedStyle(node).getPropertyValue(property)
      const hadInlineStyle = node.hasAttribute('style')
      const prior = node.style.getPropertyValue(property)
      const priorPriority = node.style.getPropertyPriority(property)
      const priorRadius = pendingRadius(node, property, prior)
      const parts = !/\bvar\(/i.test(prior) && shorthandParts(property)
      const priorParts = parts ? parts.map(part => inlineValue(node.style, part)) : undefined
      if (property === 'padding' && [...node.style].some(key => /^padding-(top|right|bottom|left)$/.test(key))) {
        throw Error('Use individual sides when padding is already set inline')
      }
      const measure = () => {
        const box = node.getBoundingClientRect()
        return property === 'height' ? box.height : box.width
      }
      const dimensions = property === 'width' || property === 'height'
      const beforeSize = dimensions ? measure() : 0
      const effect = effectEdit(node, property, requested)
      node.style.setProperty(property, requested, track?.priority ?? effect?.priority)
      const declared = node.style.getPropertyValue(property)
      const entry = { node, property, requested: declared, before: baseline, prior, priorPriority, priorRadius, priorParts, hadInlineStyle,
        colorToken, pendingColor, spacingToken, textStyleToken, pendingTextStyle, gridLayout,
        ...track, ...effect }
      temporary.add(entry)
      const readObserved = () => track ? ui.gridTrackState(node, property).canonical : effect
        ? ui.effects.currentValue(node, property) : getComputedStyle(node).getPropertyValue(property)
      let observed = readObserved()
      const mode = ['100%', 'fit-content'].includes(requested)
      const changedSize = () => Math.abs(measure() - beforeSize) > 0.5
      const strokeWidth = /^border-(top|right|bottom|left)-width$/.test(property)
      const sameValue = () => observed === declared || observed === requested ||
        (strokeWidth && ui.strokeWidthMatches(node, requested, observed)) ||
        (dimensions && ui.dimensionMatches(requested, observed)) ||
        (['min-width', 'min-height'].includes(property) && requested === 'auto' && observed === '0px')
      const verified = () => {
        if (track) return ui.ownsPreviewDeclaration(entry) && observed === requested &&
          ui.gridTrackSource(node, property, track.gridOriginalInline) === track.gridSource
        if (effect) return ui.ownsPreviewDeclaration(entry) && effectMatches(entry, requested, observed)
        if (colorToken) return ui.ownsPreviewDeclaration(entry) && observed === ui.resolveColorVariable(node, colorToken.name)
        if (spacingToken) return ui.ownsPreviewDeclaration(entry) && ui.spacingVariableMatches(node, property, spacingToken.name, observed)
        if (textStyleToken || pendingTextStyle) return ui.ownsPreviewDeclaration(entry) && ui.textStyleMatches(
          observed, pendingTextStyle?.values[property] ?? ui.textStyleValues(node, textStyleToken.name)?.[property],
        )
        if (mode) return changedSize()
        return ui.ownsPreviewDeclaration(entry) && sameValue() &&
          (!dimensions || measure() !== beforeSize || baseline === observed)
      }
      const deadline = performance.now() + 550
      while (isCurrent() && node.isConnected && !verified() && performance.now() < deadline) {
        await new Promise(requestAnimationFrame)
        observed = readObserved()
      }
      if (!isCurrent() || !node.isConnected || !verified()) {
        discardTemporary(entry)
        throw Error(dimensions ? 'The box did not resize as requested. Check its layout constraints.' : 'The browser kept a different value')
      }
      entry.observed = observed
      return entry
    }
    function discardTemporary(entry) {
      if (temporary.delete(entry)) remove(entry)
    }
    return { apply, scrub, remove, temporary, discardTemporary }
  }
})()
