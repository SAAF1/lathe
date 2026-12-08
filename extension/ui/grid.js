(() => {
  const ui = window.LocalhostInspector
  const axes = ['Columns', 'Rows']
  const properties = ui.gridTrackProperties
  const mapWidth = 12
  const mapHeight = 8
  const settingsLabel = 'Grid alignment'
  const choices = ['normal', 'start', 'center', 'end', 'stretch']
  const title = value => value[0].toUpperCase() + value.slice(1).replaceAll('-', ' ')

  function popupFor(anchor, label, className, position, onClose) {
    const popup = ui.element('div', 'li-menu li-context-popup li-grid-popup ' + className)
    popup.setAttribute('role', 'dialog')
    popup.setAttribute('aria-label', label)
    popup.tabIndex = -1
    const close = ui.mountPopup(anchor, popup, (rect, width) => [
      anchor.closest('.li-layout-section').getBoundingClientRect().right - width - 8, position(rect),
    ], { closeOnPanelScroll: true, trackSize: true, onClose })
    popup.onkeydown = event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    return { popup, close }
  }

  function countMap([columns, rows], choose) {
    const map = ui.element('div', 'li-grid-map')
    map.setAttribute('role', 'group')
    map.setAttribute('aria-label', 'Quick pick grid size')
    const cells = []
    const indexFor = (c, r) => (r - 1) * mapWidth + c - 1
    let focused = indexFor(Math.min(columns, mapWidth), Math.min(rows, mapHeight))
    const highlight = (c, r) => cells.forEach((cell, index) => {
      cell.toggleAttribute('data-highlighted', index % mapWidth < c && Math.floor(index / mapWidth) < r)
    })
    for (let r = 1; r <= mapHeight; r++) {
      for (let c = 1; c <= mapWidth; c++) {
        const index = indexFor(c, r)
        const cell = ui.element('button', 'li-grid-cell')
        cell.type = 'button'
        cell.tabIndex = index === focused ? 0 : -1
        cell.setAttribute('aria-label', `${c} columns × ${r} rows`)
        cell.setAttribute('aria-pressed', String(c === columns && r === rows))
        cell.onclick = () => choose([c, r])
        // A pick replaces the draft even when a count field has focus.
        cell.onpointerdown = event => { if (event.button === 0) event.preventDefault() }
        cell.onpointerenter = () => highlight(c, r)
        cell.onfocus = () => highlight(c, r)
        cell.onkeydown = event => {
          const next = { ArrowLeft: c > 1 ? index - 1 : index, ArrowRight: c < mapWidth ? index + 1 : index,
            ArrowUp: r > 1 ? index - mapWidth : index, ArrowDown: r < mapHeight ? index + mapWidth : index }[event.key]
          if (next === undefined) return
          event.preventDefault()
          cells[focused].tabIndex = -1
          focused = next
          cells[focused].tabIndex = 0
          cells[focused].focus()
        }
        map.append(cell)
        cells.push(cell)
      }
    }
    map.onpointerleave = () => highlight(columns, rows)
    map.onfocusout = event => { if (!map.contains(event.relatedTarget)) highlight(columns, rows) }
    highlight(columns, rows)
    return map
  }

  function openCounts(anchor, context) {
    const { node, run, commitGrid, commitGridPick, originalGridInline } = context
    const { popup } = popupFor(anchor, 'Grid tracks', 'li-grid-counts', rect => rect.top - 57)
    const refresh = () => {
      if (!popup.isConnected) return
      const active = popup.getRootNode().activeElement
      const style = getComputedStyle(node)
      const tracks = properties.map(property => ui.gridTrackState(node, property, style))
      const originals = properties.map(originalGridInline)
      const baselines = tracks.map(({ canonical, priority }, index) => ({ gridBefore: canonical, gridPriority: priority,
        gridSource: ui.gridTrackSource(node, properties[index], originals[index]) }))
      const request = (index, count) => ui.gridTrackValue(count, tracks[index].primitive)
      const edit = (index, count) => commitGrid(properties[index], request(index, count), baselines[index])
      const afterSubmit = () => refresh()
      const save = action => run(action, { keepPopup: true }).then(afterSubmit)
      const controls = ui.createControls({ ...context, style, run: save })
      const row = ui.element('div', 'li-grid-count-row')
      const fields = tracks.map(({ count, authored, primitive }, index) => {
        const property = properties[index]
        const field = controls.numeric(property, axes[index], 'gridTracks', {
          integer: true, displayValue: count ? String(count) : '', placeholder: count ? '' : 'Custom',
          readOnly: !count, description: count ? undefined : authored || 'Edit this template in source.',
          invalidMessage: 'Enter a whole number from 1 to 24.',
          submit: number => edit(index, number),
          scrub: count && { integer: true, keepPopup: true, afterSubmit, seed: count, min: 1, max: 24,
            valid: () => ui.gridTrackSource(node, property, originals[index]) === baselines[index].gridSource &&
              getComputedStyle(node).gridTemplateAreas === 'none',
            changes: number => [[property, ui.gridTrackValue(number, primitive)]], submit: number => edit(index, number) },
        })
        if (index === 1) field.classList.add('li-grid-vertical')
        return ui.stack(axes[index], field)
      })
      const times = ui.element('span', 'li-grid-times', '×')
      times.setAttribute('aria-hidden', 'true')
      row.append(fields[0], times, fields[1])
      const contents = [row]
      if (tracks.every(track => track.count)) {
        const counts = tracks.map(track => track.count)
        contents.push(countMap(counts, picked => save(() => commitGridPick(picked.map((count, index) => [
          properties[index], count === counts[index] ? null : request(index, count), baselines[index],
        ])))),
        ui.element('div', 'li-grid-hint', 'Choose a size or enter 1–24 tracks.'))
      } else {
        tracks.forEach((track, index) => {
          if (track.count) return
          const hint = ui.element('div', 'li-grid-hint')
          if (track.authored) hint.append(axes[index] + ' use ', ui.element('code', '', track.authored), '. ')
          else hint.append(axes[index] + ' have a custom or implicit template. ')
          hint.append('Edit this template in source.')
          contents.push(hint)
        })
      }
      popup.replaceChildren(...contents)
      if (active?.id) popup.querySelector('#' + CSS.escape(active.id))?.focus({ preventScroll: true })
      else if (active?.classList.contains('li-grid-cell')) popup.querySelector('.li-grid-cell[tabindex="0"]')?.focus({ preventScroll: true })
    }
    refresh()
    const first = popup.querySelector('#control-grid-template-columns:not([readonly])') ?? popup
    first.focus({ preventScroll: true })
  }

  function openAlignment(anchor, { node, run, commitGrid }) {
    let closeChild
    const { popup } = popupFor(anchor, settingsLabel, 'li-grid-settings',
      () => anchor.closest('.li-layout-section').getBoundingClientRect().bottom, () => closeChild?.(false))
    const refresh = () => {
      const style = getComputedStyle(node)
      const heading = ui.element('h2', '', settingsLabel)
      const groups = [
        ['Items in cells', ['justify-items', 'align-items'], choices],
        ['Tracks in container', ['justify-content', 'align-content'], [...choices, 'space-between', 'space-around', 'space-evenly']],
      ].map(([name, properties, values]) => {
        const group = ui.element('div', 'li-grid-settings-group')
        group.setAttribute('role', 'group')
        group.setAttribute('aria-label', name)
        const fields = properties.map((property, index) => {
          const axis = index === 0 ? 'Inline' : 'Block'
          const label = name + ', ' + axis
          const trigger = ui.selectTrigger(label)
          const current = style.getPropertyValue(property)
          const options = values.map(value => [value, title(value)])
          trigger.firstElementChild.textContent = values.includes(current) ? title(current) : current
          trigger.setAttribute('aria-haspopup', 'menu')
          trigger.setAttribute('aria-expanded', 'false')
          trigger.onclick = () => {
            if (popup.getAttribute('aria-busy') === 'true') return
            const expanded = trigger.getAttribute('aria-expanded') === 'true'
            closeChild?.(false)
            if (expanded) return
            closeChild = ui.openMenu(trigger, options, current, async value => {
              if (value === current) return
              popup.setAttribute('aria-busy', 'true')
              await run(() => commitGrid(property, value), { keepPopup: true })
              if (popup.isConnected) {
                popup.removeAttribute('aria-busy')
                refresh()
                popup.querySelector('#control-' + property)?.focus({ preventScroll: true })
              }
            }, { label, parent: popup })
          }
          trigger.onkeydown = event => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); trigger.click() }
          }
          trigger.id = 'control-' + property
          return ui.stack(axis, trigger)
        })
        group.append(ui.caption(name), ui.row(...fields))
        return group
      })
      popup.replaceChildren(heading, ...groups)
    }
    refresh()
    popup.focus({ preventScroll: true })
  }

  ui.gridFlow = controls => {
    const flow = controls.segments('display', 'Flow', [
      ['freeform', 'Freeform', 'flowFreeform'], ['column', 'Vertical', 'flowColumn'],
      ['row', 'Horizontal', 'flowRow'], ['grid', 'Grid', 'flowGrid'],
    ], 'grid', () => {})
    flow.classList.add('li-grid-flow')
    for (const button of flow.children) if (button.getAttribute('aria-pressed') === 'false') button.disabled = true
    return ui.stack('Flow', flow)
  }

  function gridGapFields(context, controls) {
    const { node, style, commitGrid, run } = context
    const group = ui.element('div', 'li-gap-fields')
    for (const [property, label] of [
      ['column-gap', 'Horizontal gap'], ['row-gap', 'Vertical gap'],
    ]) {
      const { value, authored, seed, editable, variable, shared } = ui.gridGapState(node, property, style)
      const normal = value === 'normal'
      const bindingProperty = shared ? 'gap' : property
      const canDetach = shared
        ? ui.gapAxes.every(axis => ui.validGapPixels(style.getPropertyValue(axis)))
        : editable && variable && ui.validGapPixels(value)
      const detach = canDetach ? () => commitGrid(bindingProperty, shared ? getComputedStyle(node).gap :
        getComputedStyle(node).getPropertyValue(property), { detachGap: true }) : undefined
      const submit = number => commitGrid(property, ui.cssDecimal(number) + 'px')
      const displayed = variable ? value : authored ?? value
      const description = shared && canDetach ? 'Detach both gaps to edit this shared inline variable.' : variable && canDetach
        ? 'Detach the source variable before editing this gap.' : authored === null
          ? 'The winning gap declaration is unclear. Edit it in source.' : !editable || variable
          ? label + ' uses ' + displayed + '. Edit it in source.'
          : normal ? 'Normal uses a 0 px gap in this grid.' : undefined
      const options = canDetach ? [['detach', shared ? 'Detach both gaps' : 'Detach variable', { command: true }]] : []
      const field = ui.spacingField(context, controls, property, label, 'gapHorizontal', {
        value, description, readOnly: !editable || variable, offerVariable: editable,
        placeholder: normal ? 'Normal' : editable ? undefined : displayed,
        displayValue: !normal && Number.isFinite(seed) && (editable || variable) ? String(seed) : '',
        properties: [bindingProperty], showExistingBinding: true, detachBinding: detach,
        readBinding: side => side === 'gap' ? node.style.gap : ui.auditDeclaration(node, side, true),
        submitVariable: (requested, options) => commitGrid(property, requested, options),
        submit, invalidMessage: 'Enter a gap from 0 to 2,000 px.',
        scrub: editable && !variable && {
          seed, submit, changes: number => [[property, ui.cssDecimal(number) + 'px']],
          valid: () => ui.supportsGridGaps(getComputedStyle(node)),
        },
        menu: options.length || (editable && context.spacingCatalog) ? {
          label: label + ' options', options, choose: () => run(detach), placement: { below: true, align: 'panel' },
        } : undefined,
      })
      if (normal && !variable) ui.setTooltip(field.querySelector('input'), description)
      if (property === 'row-gap') field.classList.add('li-grid-vertical')
      group.append(field)
    }
    return group
  }

  ui.gridGapHints = ({ node, style }) => ui.supportsGridGaps(style) ? ui.gapAxes.flatMap(property => {
    const { value, authored, editable, shared, variable } = ui.gridGapState(node, property, style)
    if (editable || shared || variable) return []
    const axis = property === 'row-gap' ? 'Vertical' : 'Horizontal'
    const unit = (authored ?? value).endsWith('%') ? 'a percentage' : authored ?? value
    const hint = authored === null ? `${axis} gap source is unclear. Edit it in source.` : `${axis} gap uses ${unit}. Edit it in source.`
    return [ui.element('div', 'li-grid-hint li-grid-gap-hint', hint)]
  }) : []

  ui.gridControls = (context, controls) => {
    const { node, style, disabled } = context
    const [columns, rows] = properties.map(property => ui.gridTrackState(node, property, style).count)
    const text = columns || rows ? `${columns ?? 'Custom'} × ${rows ?? 'Custom'}` : 'Custom'
    const tile = ui.element('button', 'li-grid-tile')
    tile.type = 'button'
    tile.id = 'control-grid-tracks'
    tile.disabled = disabled
    tile.setAttribute('aria-label', 'Grid tracks: ' + text)
    tile.setAttribute('aria-haspopup', 'dialog')
    tile.setAttribute('aria-expanded', 'false')
    tile.toggleAttribute('data-custom', !columns || !rows)
    tile.onclick = event => {
      const anchor = event.currentTarget
      if (anchor.getAttribute('aria-expanded') === 'true') ui.closeMenu()
      else openCounts(anchor, context)
    }
    const diagram = ui.element('span', 'li-grid-tile-diagram')
    diagram.setAttribute('aria-hidden', 'true')
    const visibleColumns = Math.min(columns ?? 3, mapWidth)
    const visibleRows = Math.min(rows ?? 2, mapHeight)
    diagram.style.gridTemplateColumns = columns ? `repeat(${visibleColumns}, 1fr)` : '2fr 1fr 1fr'
    diagram.style.gridTemplateRows = `repeat(${visibleRows}, 1fr)`
    for (let cell = 0; cell < visibleColumns * visibleRows; cell++) diagram.append(ui.element('i'))
    tile.append(diagram, ui.element('span', 'li-grid-tile-label', text))

    const settings = controls.button(settingsLabel, 'layoutSettings', event => {
      const anchor = event.currentTarget
      if (anchor.getAttribute('aria-expanded') === 'true') ui.closeMenu()
      else openAlignment(anchor, context)
    })
    settings.classList.add('li-layout-settings-trigger')
    settings.setAttribute('aria-haspopup', 'dialog')
    settings.setAttribute('aria-expanded', 'false')
    const gaps = ui.supportsGridGaps(style) && ui.stack('Gap', gridGapFields(context, controls))
    const row = ui.row(ui.stack('Grid', tile), gaps, settings)
    row.classList.add('li-grid-row')
    return row
  }
})()
