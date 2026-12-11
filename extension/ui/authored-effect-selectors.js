(() => {
  const ui = window.LocalhostInspector

  function expandNested(parent, children) {
    const scope = ':is(' + parent + ')'
    const branches = []
    let selector = ''
    let nesting = false
    let quote = ''
    let brackets = 0
    let parens = 0
    function finish() {
      const expanded = nesting ? selector.trim() : scope + ' ' + selector.trim()
      branches.push(CSS.supports('selector(' + expanded + ')') ? expanded : scope + ', ' + scope + ' *')
      selector = ''
      nesting = false
    }
    for (let index = 0; index < children.length; index++) {
      const char = children[index]
      if (char === '\\') {
        selector += char + (children[++index] ?? '')
        continue
      }
      if (quote) {
        if (char === quote) quote = ''
      } else if (char === '"' || char === "'") quote = char
      else if (char === '[') brackets++
      else if (char === ']') brackets--
      else if (!brackets) {
        if (char === '(') parens++
        else if (char === ')') parens--
        else if (char === '&') {
          selector += scope
          nesting = true
          continue
        } else if (char === ',' && !parens) {
          finish()
          continue
        }
      }
      selector += char
    }
    finish()
    return branches.join(', ')
  }

  function matches(node, selector, root) {
    try {
      if (root && root !== node && selector.includes(':scope')) {
        return Array.from(root.querySelectorAll(selector)).includes(node)
      }
      return node.matches(selector)
    } catch {
      // Unknown scoping syntax may still apply inside the proven root.
      return true
    }
  }

  const scopeSelector = selector => selector?.startsWith('(') && selector.endsWith(')')
    ? selector.slice(1, -1) : selector

  function scopeRoots(node, rule, outer) {
    const start = scopeSelector(rule.start)
    const limit = scopeSelector(rule.end)
    const implicit = rule.parentStyleSheet?.ownerNode?.parentElement ?? node.ownerDocument.documentElement
    const roots = []
    for (let ancestor = node; ancestor && (!outer || outer.contains(ancestor)); ancestor = ancestor.parentElement) {
      if (start ? !matches(ancestor, start, outer) : ancestor !== implicit) continue
      let limited = false
      for (let child = node; limit && child !== ancestor; child = child.parentElement) {
        if (matches(child, limit, ancestor)) { limited = true; break }
      }
      if (!limited) roots.push(ancestor)
    }
    return roots
  }

  function activeContainer(node, rule) {
    const name = rule.containerName
    const condition = rule.containerQuery ?? rule.conditionText
    const feature = '(width|height|inline-size|block-size)'
    const length = '([\\d.]+)(px|rem)'
    const range = new RegExp('^\\(\\s*' + feature + '\\s*(<=|>=|<|>|=|:)\\s*' + length + '\\s*\\)$')
    const bound = new RegExp('^\\(\\s*(min|max)-' + feature + '\\s*:\\s*' + length + '\\s*\\)$')
    const simple = range.exec(condition)
    const legacy = bound.exec(condition)
    if (!simple && !legacy) return true
    const [, axis, operator, raw, unit] = simple ?? [null, legacy[2], legacy[1] === 'min' ? '>=' : '<=', legacy[3], legacy[4]]
    const expected = Number(raw) * (unit === 'rem' ? parseFloat(getComputedStyle(node.ownerDocument.documentElement).fontSize) : 1)
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (name && !style.containerName.split(/\s+/).includes(name)) continue
      const horizontal = style.writingMode.startsWith('horizontal')
      const width = axis === 'width' || (axis === 'inline-size' && horizontal) || (axis === 'block-size' && !horizontal)
      const inline = width === horizontal
      const types = style.containerType.split(/\s+/)
      if (!types.includes('size') && !(inline && types.includes('inline-size'))) continue
      if (style.display === 'contents' || style.display === 'none') continue
      let actual = parseFloat(width ? style.width : style.height)
      if (style.boxSizing === 'border-box') {
        const sides = width ? ['left', 'right'] : ['top', 'bottom']
        for (const side of sides) {
          actual -= parseFloat(style.getPropertyValue('padding-' + side)) +
            parseFloat(style.getPropertyValue('border-' + side + '-width'))
        }
      }
      if (!Number.isFinite(actual) || !Number.isFinite(expected)) return true
      if (operator === '>') return actual > expected
      if (operator === '<') return actual < expected
      if (operator === '>=') return actual >= expected
      if (operator === '<=') return actual <= expected
      return actual === expected
    }
    return false
  }

  function matchesScoped(node, selector, conditions) {
    let roots = [null]
    for (const rule of conditions) {
      if (rule.constructor.name === 'CSSScopeRule') roots = roots.flatMap(root => scopeRoots(node, rule, root))
      else if (!activeContainer(node, rule)) return false
      if (!roots.length) return false
    }
    return roots.some(root => matches(node, selector, root))
  }

  ui.authoredEffectSelectors = {
    expandNested, matchesScoped,
    isCondition: rule => ['CSSScopeRule', 'CSSContainerRule'].includes(rule.constructor.name),
    interaction: selector => /(^|[^\\]):(?:hover|active|focus(?:-visible|-within)?)(?![\w-])/.test(selector.replace(/\[[^\]]*\]/g, '')),
  }
})()
