(() => {
  const ui = window.LocalhostInspector
  // Figma-style arithmetic in numeric fields: "240/2", "16+8", "(40+8)/2", "100-15%".
  // A small recursive-descent parser (no eval) over numbers, + - * /, parentheses and a
  // leading or parenthesized unary minus. A number may carry the field's own unit. Malformed
  // input, division by zero and non-finite results return NaN, so the caller reports its usual
  // validation error and leaves every value unchanged.
  const pattern = /\s*(?:((?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)|([-+*/()]))/giy
  const plainNumber = /^\s*-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?\s*$/i

  function tokenize(text, unit) {
    const tokens = []
    let index = 0
    while (index < text.length) {
      pattern.lastIndex = index
      const match = pattern.exec(text)
      if (!match) return /^\s*$/.test(text.slice(index)) ? tokens : null
      index = pattern.lastIndex
      if (match[1] === undefined) tokens.push(match[3])
      else if (match[2] && match[2].toLowerCase() !== unit) return null
      else tokens.push(Number(match[1]))
    }
    return tokens
  }

  ui.evaluateNumber = (text, unit = 'px') => {
    if (typeof text !== 'string' || text.length > 120) return NaN
    const tokens = tokenize(text, unit)
    if (!tokens?.length) return NaN
    let position = 0
    let depth = 0
    const next = () => tokens[position]
    function expression() {
      let value = term()
      while (next() === '+' || next() === '-') value = tokens[position++] === '+' ? value + term() : value - term()
      return value
    }
    function term() {
      let value = factor()
      while (next() === '*' || next() === '/') {
        const operator = tokens[position++]
        const right = factor()
        value = operator === '*' ? value * right : right === 0 ? NaN : value / right
      }
      return value
    }
    function factor() {
      const token = tokens[position++]
      // Unary minus only opens the expression or a group, so "1++2" and "2*-3" stay invalid.
      if (token === '-' && (position === 1 || tokens[position - 2] === '(')) {
        const operand = tokens[position++]
        if (typeof operand === 'number') return -operand
        if (operand !== '(') return NaN
        return -group()
      }
      if (typeof token === 'number') return token
      return token === '(' ? group() : NaN
    }
    function group() {
      if (++depth > 32) return NaN
      const value = expression()
      depth--
      return tokens[position++] === ')' ? value : NaN
    }
    const value = expression()
    if (position !== tokens.length || !Number.isFinite(value)) return NaN
    // Arithmetic results round to two decimals; a typed literal keeps its exact value.
    return plainNumber.test(text.replace(new RegExp(unit === '%' ? '%' : 'px', 'i'), ''))
      ? value : Number(value.toFixed(2)) + 0
  }
  ui.isNumericExpression = text => typeof text === 'string' && !plainNumber.test(text.replace(/(?:px|%)\s*$/i, ''))
})()
