(() => {
  const ui = window.LocalhostInspector
  const simpleCompound = /^(?:[a-z][\w-]*|\*)?(?:[.#](?:[\w-]|\\[^a-zA-Z0-9\s])+)*$/i
  const documentPath = location.pathname
  const inherited = /^(?:font-family|font-size|font-weight|line-height|letter-spacing|color)$/
  let documents = new WeakMap()
  let matched = new WeakMap()
  let scheduled = false

  let matchedEffects = new WeakMap()

  function sourceRules(doc) {
    if (documents.has(doc)) return documents.get(doc)
    if (!scheduled) {
      scheduled = true
      queueMicrotask(() => {
        documents = new WeakMap()
        matched = new WeakMap()
        matchedEffects = new WeakMap()
        scheduled = false
      })
    }
    const effectSelectors = ui.authoredEffectSelectors
    const rules = []
    const layers = new Map()
    const registrations = new Map()
    let readable = true
    function rank(name) {
      if (!layers.has(name)) layers.set(name, layers.size)
      return layers.get(name)
    }
    function walk(items, layer, uncertain, source, path, ownerPath, conditions = []) {
      const occurrences = new Map()
      function childPath(kind, label) {
        const key = JSON.stringify([kind, label])
        const ordinal = occurrences.get(key) ?? 0
        occurrences.set(key, ordinal + 1)
        return [...ownerPath, [kind, label, ordinal]]
      }
      for (const [index, rule] of Array.from(items).entries()) {
        const rulePath = [...path, index]
        const kind = rule.constructor.name
        if (kind === 'CSSPropertyRule') {
          registrations.set(rule.name, rule.inherits === false)
        } else if (kind === 'CSSLayerStatementRule') {
          for (const name of rule.nameList) rank(name)
        } else if (kind === 'CSSLayerBlockRule') {
          walk(rule.cssRules, rank(rule.name || Symbol()), uncertain || layer !== null, source, [...rulePath, ['layer', rule.name]], childPath(kind, rule.name), conditions)
        } else if (kind === 'CSSMediaRule') {
          if (doc.defaultView.matchMedia(rule.conditionText).matches) {
            walk(rule.cssRules, layer, uncertain, source, [...rulePath, ['media', rule.conditionText]], childPath(kind, rule.conditionText), conditions)
          }
        } else if (kind === 'CSSSupportsRule') {
          if (CSS.supports(rule.conditionText)) walk(rule.cssRules, layer, uncertain, source, [...rulePath, ['supports', rule.conditionText]], childPath(kind, rule.conditionText), conditions)
        } else if (kind === 'CSSImportRule') {
          const importPath = childPath(kind, [rule.href, rule.layerName, rule.media.mediaText, rule.supportsText])
          if (rule.styleSheet && doc.defaultView.matchMedia(rule.media.mediaText || 'all').matches &&
              (!rule.supportsText || CSS.supports(rule.supportsText))) {
            visit(rule.styleSheet, rule.layerName == null ? layer : rank(rule.layerName || Symbol()),
              [source, rulePath, rule.styleSheet.href, rule.layerName, rule.media.mediaText, rule.supportsText], importPath)
          }
        } else if (kind === 'CSSStyleRule') {
          const styleOwnerPath = childPath(kind, rule.selectorText)
          const nested = []
          let unknownNested = false
          function walkNested(children, nestedLayer, nestedUncertain, nestedPath, nestedOwner, effectSelector, nestedConditions = conditions) {
            const nestedSeen = new Map()
            function nextNestedOwner(childKind, label) {
              const key = JSON.stringify([childKind, label])
              const ordinal = nestedSeen.get(key) ?? 0
              nestedSeen.set(key, ordinal + 1)
              return [...nestedOwner, [childKind, label, ordinal]]
            }
            for (const [childIndex, child] of Array.from(children).entries()) {
              const childRulePath = [...nestedPath, childIndex]
              const childKind = child.constructor.name
              if (childKind === 'CSSNestedDeclarations') {
                nested.push({
                  rule: { selectorText: effectSelector ?? rule.selectorText, style: child.style },
                  layer: nestedLayer, source, rulePath: childRulePath,
                  ownerPath: nextNestedOwner(childKind, null), uncertain: nestedUncertain || effectSelector !== undefined,
                  effectsOnly: effectSelector !== undefined, conditions: nestedConditions,
                })
              } else if (childKind === 'CSSStyleRule' && effectSelectors) {
                unknownNested = true
                const selectorText = effectSelectors.expandNested(effectSelector ?? rule.selectorText, child.selectorText)
                const owner = nextNestedOwner(childKind, child.selectorText)
                nested.push({
                  rule: { selectorText, style: child.style }, layer: nestedLayer, source,
                  rulePath: childRulePath, ownerPath: owner, uncertain: true, effectsOnly: true, conditions: nestedConditions,
                })
                walkNested(child.cssRules, nestedLayer, true, childRulePath, owner, selectorText, nestedConditions)
              } else if (childKind === 'CSSMediaRule') {
                if (doc.defaultView.matchMedia(child.conditionText).matches) {
                  walkNested(child.cssRules, nestedLayer, nestedUncertain, [...childRulePath, ['media', child.conditionText]], nextNestedOwner(childKind, child.conditionText), effectSelector, nestedConditions)
                }
              } else if (childKind === 'CSSSupportsRule') {
                if (CSS.supports(child.conditionText)) {
                  walkNested(child.cssRules, nestedLayer, nestedUncertain, [...childRulePath, ['supports', child.conditionText]], nextNestedOwner(childKind, child.conditionText), effectSelector, nestedConditions)
                }
              } else {
                unknownNested = true
                if (effectSelectors && child.cssRules && !['CSSKeyframesRule', 'CSSStartingStyleRule'].includes(childKind)) {
                  const next = effectSelectors.isCondition(child) ? [...nestedConditions, child] : nestedConditions
                  walkNested(child.cssRules, nestedLayer, true, childRulePath, nextNestedOwner(childKind, null), effectSelector ?? rule.selectorText, next)
                }
              }
            }
          }
          if (rule.cssRules?.length) walkNested(rule.cssRules, layer, uncertain, rulePath, styleOwnerPath)
          rules.push({ rule, layer, source, rulePath, ownerPath: styleOwnerPath, uncertain, unknownNested, conditions })
          rules.push(...nested)
        } else if (rule.cssRules && !['CSSKeyframesRule', 'CSSStartingStyleRule'].includes(kind)) {
          const next = effectSelectors?.isCondition(rule) ? [...conditions, rule] : conditions
          walk(rule.cssRules, layer, true, source, rulePath, childPath(kind, null), next)
        }
      }
    }
    function visit(sheet, layer, source, ownerPath = [source]) {
      if (sheet.disabled || !doc.defaultView.matchMedia(sheet.media?.mediaText || 'all').matches) return
      try { walk(sheet.cssRules, layer, false, source, [], ownerPath) }
      catch { readable = false }
    }
    const duplicates = new Map()
    for (const sheet of [...doc.styleSheets, ...doc.adoptedStyleSheets]) {
      const key = sheet.href ?? documentPath
      const index = duplicates.get(key) ?? 0
      duplicates.set(key, index + 1)
      visit(sheet, null, [sheet.href ? 'external' : 'inline', key, index])
    }
    // Utility stylesheets often contain hundreds of single-class rules. Index
    // those once per snapshot and leave compound selectors to the browser.
    const byClass = new Map()
    const other = []
    for (const [order, item] of rules.entries()) {
      item.order = order
      const selector = item.rule.selectorText
      const simple = doc.compatMode === 'CSS1Compat' && /^\.((?:[\w-]|\\[^a-zA-Z0-9\s])+)$/.exec(selector)
      if (!simple) { other.push(item); continue }
      const name = simple[1].replace(/\\(.)/g, '$1')
      if (!byClass.has(name)) byClass.set(name, [])
      byClass.get(name).push(item)
    }
    const result = readable ? { byClass, other, registrations } : null
    documents.set(doc, result)
    return result
  }

  // Full-page audits repeatedly visit the same stylesheet. Skip ordinary
  // selectors that match nothing in this document during this synchronous scan.
  ui.withAuditRules = (doc, scan) => {
    const rules = sourceRules(doc)
    if (!rules) return scan()
    const all = rules.other
    try {
      rules.other = all.filter(({ rule, conditions }) => {
        if (conditions?.length) return true
        const selector = rule.selectorText
        if (selector.includes(':') || selector.includes('\\')) return true
        try { return Boolean(doc.querySelector(selector)) }
        catch { return true }
      })
      return scan()
    } finally { rules.other = all }
  }

  function candidates(node, effects = false) {
    const cache = effects ? matchedEffects : matched
    if (cache.has(node)) return cache.get(node)
    const rules = sourceRules(node.ownerDocument)
    const matches = item => {
      if (!effects && item.effectsOnly) return false
      if (effects && item.conditions?.length) {
        return ui.authoredEffectSelectors.matchesScoped(node, item.rule.selectorText, item.conditions)
      }
      try { return node.matches(item.rule.selectorText) }
      catch { return false }
    }
    const result = rules?.other.filter(matches)
    if (result) {
      for (const name of node.classList) {
        const items = rules.byClass.get(name)
        if (items) result.push(...items.filter(matches))
      }
      result.sort((a, b) => a.order - b.order)
    }
    cache.set(node, result)
    return result
  }

  function declaration(style, names, ignoreExpandedShorthands, projectValue) {
    const values = names.flatMap(name => {
      if (ignoreExpandedShorthands &&
          ((name === 'padding' && style.getPropertyValue(names[0])) ||
          ((name === 'padding-block' || name === 'padding-inline') &&
            names.some(side => side.startsWith(name + '-') && style.getPropertyValue(side))))) return []
      const value = style.getPropertyValue(name).trim()
      return value ? [{ value: projectValue ? projectValue(name, value) : value, important: style.getPropertyPriority(name) === 'important' }] : []
    })
    if (style.getPropertyValue('all')) return { value: '', important: style.getPropertyPriority('all') === 'important', uncertain: true }
    if (!values.length) return null
    const first = values[0]
    return { ...first, uncertain: values.some(entry => entry.value !== first.value || entry.important !== first.important) }
  }

  function declarationNames(node, property) {
    const side = /^padding-(top|right|bottom|left)$/.exec(property)?.[1]
    if (!side) return [property]
    const style = getComputedStyle(node)
    if (style.writingMode !== 'horizontal-tb') {
      return [property, 'padding', 'padding-block', 'padding-inline',
        'padding-block-start', 'padding-block-end', 'padding-inline-start', 'padding-inline-end']
    }
    const logical = side === 'top' ? 'block-start' : side === 'bottom' ? 'block-end' :
      (side === 'left') === (style.direction === 'ltr') ? 'inline-start' : 'inline-end'
    return [property, 'padding-' + logical, 'padding-' + logical.split('-')[0], 'padding']
  }

  function specificity(selector) {
    if (!simpleCompound.test(selector)) return null
    const clean = selector.replace(/\\[^a-zA-Z0-9\s]/g, '_')
    return [(clean.match(/#/g) ?? []).length, (clean.match(/\./g) ?? []).length, Number(/^[a-z]/i.test(clean))]
  }

  function strongestRule(winners) {
    if (winners.every(entry => entry.selector === winners[0].selector)) return winners.at(-1)
    const scores = winners.map(entry => specificity(entry.selector))
    if (scores.some(score => !score)) return null
    let winner = 0
    for (let index = 1; index < scores.length; index++) {
      const score = scores[index]
      const best = scores[winner]
      const different = score.findIndex((value, part) => value !== best[part])
      if (different === -1 || score[different] > best[different]) winner = index
    }
    return winners[winner]
  }

  function localDeclaration(node, property, forTemplate = false, originalInline, positional = false, audit) {
    const names = audit?.names ?? declarationNames(node, property)
    const shorthand = /^(?:font-|line-height$)/.test(property) ? 'font'
      : property === 'background-color' ? 'background' : property === 'border-color' ? 'border' : null
    const read = style => declaration(style, names, forTemplate, audit?.project) ??
      (audit?.pendingShorthands && declaration(style, audit.pendingShorthands, false))
    const inline = originalInline
      ? originalInline.value && { value: originalInline.value, important: originalInline.priority === 'important' }
      : read(node.style)
    // A renderer can write equal inline values from independent component settings.
    const inlineValue = () => forTemplate || inline?.uncertain ? null : audit?.winner ? inline : inline?.value
    if (inline?.important) return inlineValue()
    const entries = candidates(node, audit?.effects)
    if (!entries || (!audit?.effects && entries.some(entry => entry.unknownNested))) return audit?.winner ? null : inlineValue()
    const values = entries.flatMap(({ rule, layer, uncertain, source, rulePath, ownerPath }) => {
      const entry = read(rule.style)
      if (!entry && (!shorthand || !rule.style.getPropertyValue(shorthand))) return []
      if (!entry) return [{ important: rule.style.getPropertyPriority(shorthand) === 'important', uncertain: true }]
      const rank = layer ?? Number.POSITIVE_INFINITY
      return [{ value: entry.value, selector: rule.selectorText, important: entry.important,
        rank: entry.important ? -rank : rank, uncertain: uncertain || entry.uncertain, source, rulePath, ownerPath }]
    })
    const important = values.some(entry => entry.important)
    if (inline && !important) return inlineValue()
    if (!values.length) return undefined
    // An ambiguous reset in a lower-priority cascade layer cannot win.
    if (values.some(entry => entry.important === important && entry.rank === undefined)) return null
    const rank = Math.max(...values.filter(entry => entry.important === important).map(entry => entry.rank))
    const winners = values.filter(entry => entry.important === important && entry.rank === rank)
    if (winners.some(entry => entry.uncertain || (audit?.effects && ui.authoredEffectSelectors.interaction(entry.selector)))) {
      return audit?.effects && winners.every(entry => entry.value === winners[0].value)
        ? { ...winners[0], uncertain: true } : null
    }
    if (audit?.winner) return strongestRule(winners)
    if (forTemplate) {
      const winner = strongestRule(winners)
      if (!winner || /^(?:inherit|unset|revert|revert-layer|currentcolor)$/i.test(winner.value)) return null
      const path = positional ? [winner.source, winner.rulePath] : [winner.ownerPath]
      return JSON.stringify([...path, winner.selector, winner.value, winner.important])
    }
    if (winners.every(entry => entry.value === winners[0].value)) return winners[0].value
    return strongestRule(winners)?.value ?? null
  }

  function propertySource(node, property) {
    for (let current = node; current; current = current.parentElement) {
      const value = localDeclaration(current, property)
      const keyword = value?.toLowerCase()
      if (keyword === 'inherit' || (property === 'color' && keyword === 'currentcolor')) continue
      if (inherited.test(property) && (value === undefined || keyword === 'unset')) continue
      return value ?? null
    }
    return null
  }

  ui.authoredProperty = (node, property) => node.getRootNode() === node.ownerDocument
    ? propertySource(node, property) : node.style.getPropertyValue(property) || null
  ui.authoredEffect = (node, property, originalInline) => {
    if (node.getRootNode() !== node.ownerDocument || node.style.getPropertyValue('all')) return null
    const result = localDeclaration(node, property, false, originalInline, false, { names: [property], winner: true, effects: true })
    return result && { ...result, priority: result.important ? 'important' : '' }
  }
  ui.tailwindEffectSlot = (node, name, style) => {
    if (!sourceRules(node.ownerDocument)?.registrations.get(name)) return null
    const winner = ui.authoredEffect(node, name)
    if (winner === null || winner?.uncertain) return null
    return { authored: winner?.value, value: style.getPropertyValue(name).trim() }
  }
  ui.authoredGridTrack = (node, property, originalInline) => {
    if (node.getRootNode() !== node.ownerDocument) return null
    // A shorthand's expanded longhand already carries its CSS value. If it
    // needs variable substitution, keep the shorthand as a read-only hint.
    const result = localDeclaration(node, property, false, originalInline, false, { names: [property], winner: true,
      pendingShorthands: ['grid-template', 'grid'] })
    return result ? { value: result.value, priority: result.important ? 'important' : '', inline: !result.selector } : null
  }
  // CSSOM can retain a var() only on the shorthand. Project the winning
  // declaration onto the audited edge. Complex substitutions stay unnamed.
  ui.auditDeclaration = (node, property, strict = false) => {
    if (node.getRootNode() !== node.ownerDocument) return strict ? null : ui.authoredProperty(node, property)
    const axis = ['row-gap', 'column-gap'].indexOf(property)
    const edge = /^(padding|margin)-(top|right|bottom|left)$/.exec(property)
    const side = edge && ['top', 'right', 'bottom', 'left'].indexOf(edge[2])
    const borderSide = /^border-(top|right|bottom|left)-color$/.exec(property)?.[1]
    const names = axis >= 0 ? [property, 'gap'] : edge?.[1] === 'margin'
      ? declarationNames(node, 'padding-' + edge[2]).map(name => name.replace('padding', 'margin')) : declarationNames(node, property)
    if (property === 'background-color') names.push('background')
    if (borderSide) names.push('border-' + borderSide, 'border-color', 'border')
    if (names.length === 1) return ui.authoredProperty(node, property)
    function project(name, value) {
      if (name === property) return value
      // Whitespace inside calc(), var(), or color functions belongs to one shorthand component.
      const parts = Array.from(value.matchAll(/(?:[^()\s]+|\((?:[^()]|\([^()]*\))*\))+/g), match => match[0])
      if (parts.join('').replace(/\s/g, '') !== value.replace(/\s/g, '')) return value
      if (name === 'gap' && parts.length <= 2) return parts[axis] ?? parts[0]
      if (name === edge?.[1] && parts.length <= 4) {
        const [top, right = top, bottom = top, left = right] = parts
        return [top, right, bottom, left][side]
      }
      // Only a single explicit color token in a simple solid border qualifies.
      if (/^border(?:-(?:top|right|bottom|left))?$/.test(name) &&
          parts.length === 3 && parts.includes('solid') && parts.some(part => /^(?:[\d.]+px|thin|medium|thick)$/.test(part))) {
        return parts.find(part => /^(?:var|rgb|hsl)\(/.test(part)) ?? value
      }
      return value
    }
    const result = localDeclaration(node, property, false, undefined, false, { names, project, winner: strict })
    return strict && result ? result.value : result
  }
  ui.authoredTemplateSource = (node, property, originalInline, positional) => {
    if (node.getRootNode() !== node.ownerDocument) return null
    // Only a declaration owned by this template part establishes a shared edit scope.
    const source = localDeclaration(node, property, true, originalInline(node), positional)
    // Padding is not inherited. A verified JSX site can introduce it even when
    // no author rule currently sets it. Unreadable or conflicting rules return null.
    if (source === undefined && /^padding-(top|right|bottom|left)$/.test(property) &&
        node.getAttribute('data-inspector-template')?.startsWith('jsx-site/')) return 'initial:' + property
    return source ?? null
  }
})()
