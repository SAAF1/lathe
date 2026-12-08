(() => {
  const ui = window.LocalhostInspector
  ui.layoutControls = (context, controls, refresh) => {
    const { node, style } = context
    const content = []
    const grid = ui.isGrid(style)
    const hasWrap = Boolean(context.commitGap) && ui.supportsPhysicalGaps(style)
    if (grid) content.push(ui.gridFlow(controls))
    else if (ui.supported('flex-direction', node, style)) {
      const direction = controls.value('flex-direction')
      const column = direction.startsWith('column')
      const reversed = direction.endsWith('-reverse')
      const changeDirection = context.changeFlowDirection
        ? next => context.run(() => context.changeFlowDirection(next))
        : next => controls.change('flex-direction', next)
      const flow = controls.segments('flex-direction', 'Flow direction', [
        ['column' + (reversed ? '-reverse' : ''), 'Vertical flow', 'flowColumn'],
        ['row' + (reversed ? '-reverse' : ''), 'Horizontal flow', 'flowRow'],
      ], direction, next => {
        if (next !== direction) void changeDirection(next)
      })
      flow.classList.add('li-flow')
      const reverse = controls.button('Reverse flow', 'reverseDirection', () => controls.change('flex-direction', (column ? 'column' : 'row') + (reversed ? '' : '-reverse')))
      reverse.setAttribute('aria-pressed', String(reversed))
      let wrap
      if (hasWrap) {
        const wrapped = style.flexWrap !== 'nowrap'
        wrap = controls.button('Wrap', 'flowWrap', () => controls.change('flex-wrap', wrapped ? 'nowrap' : 'wrap'))
        wrap.classList.add('li-wrap-toggle')
        wrap.setAttribute('aria-pressed', String(wrapped))
      }
      const row = ui.row(flow, ui.row(wrap, reverse))
      row.classList.add('li-flow-actions')
      content.push(ui.stack('Flow', row))
    }
    if (!context.contentSized) content.push(...ui.resizingControls(context, controls, refresh))
    if (grid) content.push(ui.gridControls(context, controls))
    else if (['flex', 'inline-flex'].includes(style.display)) {
      content.push(ui.alignmentControls(context, controls))
    }
    content.push(ui.paddingControls(context, controls, refresh))
    if (grid) content.push(...ui.gridGapHints(context))
    const section = ui.section('Auto layout', ...content)
    section.classList.add('li-layout-section')
    if (hasWrap) section.classList.add('li-wrap-layout')
    if (grid) section.classList.add('li-grid-layout')
    return section
  }
})()
