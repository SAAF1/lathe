(() => {
  const ui = window.LocalhostInspector ||= {}
  const layouts = new Set(['flex', 'inline-flex', 'grid', 'inline-grid'])
  ui.widthModes = node => {
    const parent = node.parentElement && getComputedStyle(node.parentElement)
    const own = getComputedStyle(node)
    if (!parent || layouts.has(parent.display) || !['block', 'flow-root', 'flex', 'grid'].includes(own.display) ||
        own.boxSizing !== 'border-box' || !['static', 'relative'].includes(own.position)) return []
    return ['fill', 'hug']
  }
  const boxesWithoutPadding = new Set([
    'contents', 'table-row', 'table-row-group', 'table-header-group',
    'table-footer-group', 'table-column', 'table-column-group',
  ])
  ui.canApplyPadding = style => !boxesWithoutPadding.has(style.display)
  const isFlex = style => ['flex', 'inline-flex'].includes(style.display)
  ui.isGrid = style => ['grid', 'inline-grid'].includes(style.display)
  ui.supportsPhysicalGaps = style => isFlex(style) && style.writingMode === 'horizontal-tb'
  ui.supportsGridGaps = style => ui.isGrid(style) && style.writingMode === 'horizontal-tb'
  ui.gridGapState = (node, property, style = getComputedStyle(node)) => {
    const value = style.getPropertyValue(property)
    const authored = ui.auditDeclaration(node, property, true)
    const seed = value === 'normal' ? 0 : ui.scrubPixels(value)
    const hasVariable = value => /\bvar\(/i.test(value ?? '')
    const shared = hasVariable(node.style.getPropertyValue('gap')) &&
      ui.gapAxes.every(axis => !node.style.getPropertyValue(axis))
    const variable = hasVariable(authored)
    const supported = ui.supportsGridGaps(style) && Number.isFinite(seed) &&
      (authored === undefined || authored === 'normal' || authored === '0' || Number.isFinite(ui.scrubPixels(authored)) || variable)
    const editable = supported && !shared && ui.canRestoreLayoutDeclaration(node.style, property)
    return { value, authored, seed, shared, variable, editable }
  }

  ui.validGapPixels = value => /^\d+(?:\.\d+)?px$/.test(value) && Number.parseFloat(value) <= 2000

  ui.supported = (property, node, style = getComputedStyle(node)) => {
    if (property === 'padding' || property.startsWith('padding-')) return ui.canApplyPadding(style)
    if (['gap', 'justify-content', 'align-items'].includes(property)) return layouts.has(style.display)
    if (property === 'flex-direction') return isFlex(style)
    if (['row-gap', 'column-gap'].includes(property)) return ui.supportsPhysicalGaps(style) || ui.supportsGridGaps(style)
    if (property === 'flex-wrap') return ui.supportsPhysicalGaps(style)
    if (property === 'align-content') return ui.supportsPhysicalGaps(style) || ui.isGrid(style)
    if (['justify-items', 'grid-template-columns', 'grid-template-rows'].includes(property)) return ui.isGrid(style)
    if (['border-width', 'border-color'].includes(property)) return style.borderTopStyle !== 'none'
    return true
  }
  const weightNames = ['Thin', 'Extra Light', 'Light', 'Regular', 'Medium', 'Semi Bold', 'Bold', 'Extra Bold', 'Black']
  ui.weightName = value => weightNames[ui.choices.weights.indexOf(value)] || value
  ui.choices = {
    distribution: ['normal', 'start', 'center', 'end', 'space-between', 'space-around', 'space-evenly', 'stretch'],
    alignment: ['normal', 'start', 'center', 'end', 'stretch', 'baseline'],
    text: ['start', 'center', 'end', 'left', 'right', 'justify'],
    weights: ['100', '200', '300', '400', '500', '600', '700', '800', '900'],
    sizes: [10, 11, 12, 13, 14, 15, 16, 20, 24, 32, 36, 40, 48, 64, 96, 128],
  }
})()
