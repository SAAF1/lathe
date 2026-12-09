import { parse } from '@babel/parser'
import MagicString from 'magic-string'

const mapMethods = new Set(['map', 'flatMap', 'forEach'])
export const parseJsx = code => parse(code, { sourceType: 'module', plugins: ['jsx', 'typescript', 'decorators-legacy', 'importAttributes'] })

export function findOpening(ast, predicate) {
  function find(node, inMap) {
    if (!node?.type) return null
    if (node.type === 'JSXOpeningElement' && predicate(node)) return { opening: node, inMap }
    const repeated = inMap || (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' &&
      !node.callee.computed && mapMethods.has(node.callee.property?.name))
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        const hit = find(child, repeated)
        if (hit) return hit
      }
    }
    return null
  }
  return find(ast.program, false)
}

export function readProp(opening, prop, type) {
  const matches = opening.attributes.filter(a => a.type === 'JSXAttribute' && a.name.name === prop)
  if (!matches.length) return { authored: 'omitted' }
  if (matches.length > 1) return { authored: 'dynamic', reason: 'duplicate-prop-attribute' }
  const [attr] = matches
  if (!attr.value && (!type || type === 'boolean')) return { authored: 'present', attr, kind: 'shorthand', value: true }
  const expr = attr.value?.type === 'JSXExpressionContainer'
  const literal = expr ? attr.value.expression : attr.value
  if (['StringLiteral', 'NumericLiteral', 'BooleanLiteral'].includes(literal?.type) && (!type || typeof literal.value === type)) {
    return { authored: 'present', attr, literal, kind: expr ? 'expr' : 'quoted', value: literal.value }
  }
  return { authored: 'dynamic', reason: 'dynamic-prop-expression' }
}

function quoteStyle(opening, code) {
  const quoted = opening.attributes.find(attr => attr.value?.type === 'StringLiteral')
  if (quoted) return code[quoted.value.start]
  return (code.match(/='[^'\n]*'/g) || []).length > (code.match(/="[^"\n]*"/g) || []).length ? "'" : '"'
}

function stringLiteral(value, quote, expression) {
  if (expression) {
    const escaped = JSON.stringify(value).slice(1, -1)
    return quote + (quote === "'" ? escaped.replaceAll("'", "\\'") : escaped) + quote
  }
  const escaped = value.replaceAll('&', '&amp;').replaceAll(quote, quote === "'" ? '&apos;' : '&quot;')
    .replace(/[\u0000-\u001f\u007f]/g, ch => `&#${ch.charCodeAt(0)};`)
  return quote + escaped + quote
}

function removeAttribute(magic, code, attr) {
  const lineStart = code.lastIndexOf('\n', attr.start - 1) + 1
  const prefix = code.slice(lineStart, attr.start)
  const lineEnd = code.indexOf('\n', attr.end)
  if (/^[ \t]*$/.test(prefix) && lineEnd >= 0 && /^[ \t]*\r?$/.test(code.slice(attr.end, lineEnd))) {
    magic.remove(lineStart, lineEnd + 1)
  } else {
    magic.remove(attr.start - prefix.match(/[ \t]*$/)[0].length, attr.end)
  }
}

function insertAttribute(magic, code, opening, text) {
  const last = opening.attributes.at(-1)
  if (!last) return magic.appendLeft(opening.name.end, ' ' + text)
  if (last.loc.start.line > opening.loc.start.line) {
    const start = code.lastIndexOf('\n', last.start - 1) + 1
    const indent = code.slice(start, last.start).match(/^[ \t]*/)[0]
    const commentEnd = last.trailingComments?.at(-1)?.end ?? last.end
    const newline = code.indexOf('\n', commentEnd)
    if (newline >= 0 && newline < opening.end) {
      const crlf = code[newline - 1] === '\r'
      const pos = commentEnd === last.end ? last.end : newline - Number(crlf)
      return magic.appendLeft(pos, (crlf ? '\r\n' : '\n') + indent + text)
    }
  }
  return magic.appendLeft(last.end, ' ' + text)
}

// defaultValue is the component's known boolean default. When it is unknown (undefined), a boolean is written
// explicitly, prop or prop={false}, and never removed: removal could silently pick a different runtime value.
export function editJsxProp(code, opening, prop, current, requested, defaultValue) {
  const magic = new MagicString(code)
  const boolean = typeof requested === 'boolean'
  const remove = boolean && typeof defaultValue === 'boolean' && requested === defaultValue
  if (remove) {
    if (current.attr) removeAttribute(magic, code, current.attr)
  } else if (current.literal) {
    const { start, end } = current.literal
    magic.overwrite(start, end, boolean ? String(requested) : stringLiteral(requested, code[start], current.kind === 'expr'))
  } else if (current.attr) {
    if (!requested) magic.appendLeft(current.attr.end, '={false}')
  } else {
    const text = boolean ? (requested ? prop : prop + '={false}') : prop + '=' + stringLiteral(requested, quoteStyle(opening, code), false)
    insertAttribute(magic, code, opening, text)
  }
  const nextCode = magic.toString()
  const authored = remove ? 'omitted' : 'present'
  try {
    const hit = findOpening(parseJsx(nextCode), node => node.start === opening.start && node.name.name === opening.name.name)
    if (hit) {
      const verified = readProp(hit.opening, prop, typeof requested)
      if (verified.authored === authored && (remove || verified.value === requested)) return { nextCode, authored }
    }
  } catch { /* The edit must parse and preserve the intended primitive value. */ }
  return { error: 'post-edit-verification-failed' }
}
