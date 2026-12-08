(() => {
  const ui = window.LocalhostInspector
  const resolve = name => ui.resolveColorVariable(document.documentElement, name) ||
    ui.resolveColorVariable(document.body, name)
  const apply = (host, paint) => host.dispatchEvent(new CustomEvent('set-inspector-canvas-background', {
    detail: JSON.stringify(paint),
  }))

  ui.syncCanvasBackground = (host, colorCatalog) => {
    if (!host.parentElement?.dataset.canvasBackground) return null
    let paint
    try { paint = JSON.parse(host.parentElement.dataset.canvasBackground) }
    catch { return null }
    if (!paint || typeof paint.color !== 'string') return null
    if (host.parentElement.dataset.canvasPaintTarget?.startsWith('sketch:')) return paint
    const resolved = paint.variable && colorCatalog?.names.includes(paint.variable) && resolve(paint.variable)
    if (resolved && resolved !== paint.color) {
      paint.color = resolved
      apply(host, paint)
    }
    return paint
  }

  ui.canvasBackgroundSection = ({ host, colorCatalog, textStyleCatalog, readCatalog, paint, refresh, status }) => {
    if (!paint || !host.parentElement?.hasAttribute('data-canvas-page')) return null
    const kind = host.parentElement.dataset.canvasPaintKind || 'Canvas'
    const target = host.parentElement.dataset.canvasPaintTarget
    const sketch = target?.startsWith('sketch:')
    const segment = sketch && (kind === 'Line' || kind === 'Arrow')
    const colorLabel = kind === 'Text' ? 'Text color' : kind + (segment ? ' stroke' : sketch ? ' fill' : ' background') + ' color'
    const paintSubject = kind.toLowerCase() + (segment ? ' stroke' : ' background')
    const current = () => host.parentElement?.dataset.canvasPaintTarget === target
    const change = next => {
      if (!current()) return
      status('')
      apply(host, { ...paint, ...next })
      refresh()
    }
    const literalColor = input => {
      const color = ui.normalizeSolidColor(input)
      if (!color) throw Error('Enter a solid color for the ' + kind.toLowerCase() + (sketch ? '.' : ' background.'))
      change({ color, variable: undefined })
    }
    const runPaintEdit = action => {
      try { action() }
      catch (error) { status(error.message, true) }
    }
    const controls = ui.createControls({
      node: document.documentElement,
      value: () => paint.color,
      run: runPaintEdit,
      commit: (_, value) => literalColor(value),
    })
    const open = async (event, initialTab) => {
      const anchor = event.currentTarget
      const catalog = colorCatalog ?? (sketch ? (await readCatalog?.())?.colorCatalog : null)
      if (!current() || !anchor.isConnected) return
      const colors = (catalog?.names ?? []).flatMap(id => {
        const value = resolve(id)
        return value ? [{ id, name: id.slice(2), value }] : []
      })
      ui.openColorVariablePicker(anchor, {
        colors,
        current: paint.variable,
        sourceLabel: catalog?.source,
        showLibraries: Boolean(catalog || sketch),
        initialTab,
        custom: { value: paint.color, onChange: literalColor, onPreview: color => {
          if (current()) host.dispatchEvent(new CustomEvent('preview-inspector-canvas-color', { detail: color }))
        } },
        onChoose: id => {
          const color = resolve(id)
          if (!color) throw Error('This color style is unavailable.')
          change({ color, variable: id })
        },
      })
    }
    const color = controls.color('background-color', colorLabel)
    color.firstElementChild.replaceWith(ui.colorSwatchTrigger(
      'Open ' + kind.toLowerCase() + ' color picker', paint.color, event => open(event, 'custom'),
    ))
    const opacity = controls.numeric('opacity', kind + (segment ? ' stroke' : ' background') + ' opacity', null, {
      displayValue: String(paint.opacity), submit: value => change({ opacity: value }),
    })
    const opacityInput = opacity.querySelector('input')
    opacityInput.max = '100'
    opacityInput.disabled = !paint.visible
    opacity.append(ui.caption('%'))
    const visibility = ui.visibilityAction(paintSubject, paint.visible, visible => change({ visible }))
    const paintFields = ui.row(color, opacity)
    paintFields.classList.add('li-canvas-paint-fields')
    const section = ui.section(kind === 'Canvas' ? kind : segment ? 'Stroke' : 'Fill', ui.row(paintFields, visibility))
    section.classList.add('li-canvas-section')
    const colorStyles = sketch || colorCatalog || paint.variable
      ? ui.action(paint.variable ? 'Color style ' + paint.variable : kind + ' color styles', 'variables', event => open(event, 'libraries')) : null
    if (colorStyles) {
      colorStyles.setAttribute('aria-haspopup', 'dialog')
      colorStyles.setAttribute('aria-expanded', 'false')
      section.firstElementChild.append(colorStyles)
    }
    if (kind === 'Canvas') return section
    const geometry = JSON.parse(host.parentElement.dataset.surfaceGeometry)
    const action = (name, glyph, action) => ui.action(name, glyph, () => {
      if (current()) host.dispatchEvent(new CustomEvent('sketch-inspector-action', { detail: { key: target, action } }))
    })
    const summary = sketch ? ui.section(geometry.name || kind) : null
    if (summary) {
      if (kind === 'Section' || kind === 'Frame' || kind === 'Auto layout')
        summary.firstElementChild.append(action('Rename layer', 'editPencil', 'rename'))
      summary.firstElementChild.append(action('Copy sketch link', 'link', 'copy'))
      if (geometry.sketch?.order) {
        const earlier = action('Move earlier', 'chevronRight', 'earlier')
        earlier.style.rotate = '180deg'
        earlier.disabled = !geometry.sketch.order.earlier
        const later = action('Move later', 'chevronRight', 'later')
        later.disabled = !geometry.sketch.order.later
        summary.lastElementChild.append(ui.row(earlier, later))
      }
    }
    const update = changes => {
      if (!current()) return
      host.dispatchEvent(new CustomEvent('set-inspector-surface-geometry', {
        detail: JSON.stringify({ key: target, changes }),
      }))
    }
    const numeric = (key, label, glyph, settings) => {
      const field = controls.numeric(key, label, glyph, { displayValue: String(geometry[key]), submit: n => update({ [key]: n }), ...settings })
      field.querySelector('input').max = '8192'
      return field
    }
    if (sketch && geometry.sketch?.count > 1) {
      return ui.section(geometry.sketch.count + ' sketch objects', geometry.sketch.canGroup ? ui.row(
        action('Make horizontal Auto layout', 'flowRow', 'row'),
        action('Make vertical Auto layout', 'flowColumn', 'column'),
      ) : null)
    }
    if (kind === 'Auto layout') {
      const node = host.ownerDocument.querySelector('#canvas-sketch [data-sketch-id="' + CSS.escape(target.slice(7)) + '"]')
      if (!node) return summary
      const style = node.ownerDocument.defaultView.getComputedStyle(node)
      const run = action => action()
      const commit = (key, value) => update({ [key]: value })
      const layout = ui.createControls({ node, style, run, commit })
      const section = ui.layoutControls({
        node, style, run, commit, contentSized: true,
        commitPaddingPair: (axis, value) => commit('padding-' + axis, value),
      }, layout, refresh)
      for (const input of section.querySelectorAll('input[type="number"]')) input.max = '1000'
      section.lastElementChild.append(ui.row(action('Ungroup Auto layout', 'unlink', 'ungroup'),
        ...(geometry.sketch?.canUndoGrouping ? [action('Undo grouping', 'undoPreview', 'undo-group')] : [])))
      if (geometry.name && geometry.name !== kind) return [summary, section]
      section.firstElementChild.append(...summary.firstElementChild.children)
      return section
    }
    if (kind === 'Text') {
      const size = numeric('fontSize', 'Text size')
      const weight = numeric('fontWeight', 'Text weight')
      size.querySelector('input').min = '1'
      size.querySelector('input').max = '2000'
      weight.querySelector('input').min = '1'
      weight.querySelector('input').max = '1000'
      const type = geometry.typography
      const savedName = type?.name
      const label = name => name.replace(/^--(?:text-)?/, '').replace(/-/g, ' ')
      const style = ui.action(savedName ? 'Text style ' + label(savedName) : 'Apply text styles', 'variables', async event => {
        const anchor = event.currentTarget
        const catalog = textStyleCatalog ?? (await readCatalog?.())?.textStyleCatalog
        if (!current() || !anchor.isConnected) return
        const available = new Map((catalog?.names ?? []).flatMap(name => {
          const values = ui.textStyleValues(document.documentElement, name) || ui.textStyleValues(document.body, name)
          return values ? [[name, values]] : []
        }))
        ui.openTextStylePicker(anchor, {
          styles: [...available].map(([id, values]) => ({ id, name: label(id),
            metrics: parseFloat(values['font-size']) + '/' + (parseFloat(values['line-height']) || 'Auto') })),
          current: savedName, sourceLabel: catalog?.source,
          emptyMessage: 'No project text styles available.',
          onChoose(name) {
            const values = available.get(name)
            if (!values || !current()) return
            update({ fontSize: parseFloat(values['font-size']), fontWeight: Number(values['font-weight']),
              typography: { name, family: values['font-family'], lineHeight: values['line-height'], letterSpacing: values['letter-spacing'] } })
          },
        })
      })
      style.setAttribute('aria-haspopup', 'dialog')
      style.setAttribute('aria-expanded', 'false')
      const typography = ui.section('Typography',
        ui.row(ui.stack('Size', size), ui.stack('Weight', weight)),
        ui.stack('Text color', ui.row(color, ...(colorStyles ? [colorStyles] : []))),
        savedName ? ui.row(ui.caption(label(savedName)), ui.action('Detach text style', 'unlink', () => update({ detachTextStyle: true }))) : null,
      )
      if (sketch || textStyleCatalog || savedName) typography.firstElementChild.append(style)
      return summary ? [summary, typography] : typography
    }
    if (segment) {
      section.lastElementChild.append(ui.stack('Weight', numeric('weight', kind + ' stroke weight', 'strokeWeight')))
      return [summary || ui.section(kind), section]
    }
    const dimension = (key, prefix) => {
      const fitted = kind === 'Section' && !sketch
      const field = numeric(key, kind + ' ' + key, null, { prefix, readOnly: fitted,
        description: fitted ? 'Fits the frames in this section' : undefined })
      field.querySelector('input').min = '1'
      return field
    }
    const literalStroke = value => {
      if (!current()) return
      const stroke = ui.normalizeSolidColor(value)
      if (!stroke) throw Error('Enter a solid color for the ' + kind.toLowerCase() + ' stroke.')
      status('')
      update({ stroke })
    }
    const strokeControls = ui.createControls({ node: document.documentElement, value: () => geometry.stroke,
      run: runPaintEdit, commit: (_, value) => literalStroke(value) })
    const stroke = strokeControls.color('border-color', kind + ' stroke color')
    stroke.firstElementChild.replaceWith(ui.colorSwatchTrigger('Open stroke color picker', geometry.stroke, event =>
      ui.openColorVariablePicker(event.currentTarget, { initialTab: 'custom', colors: [], custom: {
        value: geometry.stroke, onChange: literalStroke,
      } })))
    return [
      summary || ui.section(kind),
      ui.section('Layout', ui.stack('Dimensions', ui.row(dimension('width', 'W'), dimension('height', 'H')))),
      geometry.radius === undefined ? null : ui.section('Appearance', ui.stack('Corner radius', numeric('radius', kind + ' corner radius', 'cornerRadius'))),
      section,
      ui.section('Stroke', stroke, ui.stack('Weight', numeric('weight', kind + ' stroke weight', 'strokeWeight'))),
    ].filter(Boolean)
  }
})()
