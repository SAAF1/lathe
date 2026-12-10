// Parse CSS blocks with full nesting support and classify system design tokens.
const textFields = ['font-family', 'font-weight', 'font-size', 'line-height', 'letter-spacing']
const colorFunc = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\(/i
const hexColor = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const namedColors = new Set([
  'transparent', 'currentcolor', 'black', 'white', 'silver', 'gray', 'grey',
  'maroon', 'red', 'purple', 'fuchsia', 'green', 'lime', 'olive', 'yellow',
  'navy', 'blue', 'teal', 'aqua', 'orange', 'aliceblue', 'antiquewhite',
  'aquamarine', 'azure', 'beige', 'bisque', 'blanchedalmond', 'blueviolet',
  'brown', 'burlywood', 'cadetblue', 'chartreuse', 'chocolate', 'coral',
  'cornflowerblue', 'cornsilk', 'crimson', 'cyan', 'darkblue', 'darkcyan',
  'darkgoldenrod', 'darkgray', 'darkgreen', 'darkgrey', 'darkkhaki',
  'darkmagenta', 'darkolivegreen', 'darkorange', 'darkorchid', 'darkred',
  'darksalmon', 'darkseagreen', 'darkslateblue', 'darkslategray',
  'darkslategrey', 'darkturquoise', 'darkviolet', 'deeppink', 'deepskyblue',
  'dimgray', 'dimgrey', 'dodgerblue', 'firebrick', 'floralwhite', 'forestgreen',
  'gainsboro', 'ghostwhite', 'gold', 'goldenrod', 'greenyellow', 'honeydew',
  'hotpink', 'indianred', 'indigo', 'ivory', 'khaki', 'lavender',
  'lavenderblush', 'lawngreen', 'lemonchiffon', 'lightblue', 'lightcoral',
  'lightcyan', 'lightgoldenrodyellow', 'lightgray', 'lightgreen', 'lightgrey',
  'lightpink', 'lightsalmon', 'lightseagreen', 'lightskyblue', 'lightslategray',
  'lightslategrey', 'lightsteelblue', 'lightyellow', 'limegreen', 'linen',
  'magenta', 'mediumaquamarine', 'mediumblue', 'mediumorchid', 'mediumpurple',
  'mediumseagreen', 'mediumslateblue', 'mediumspringgreen', 'mediumturquoise',
  'mediumvioletred', 'midnightblue', 'mintcream', 'mistyrose', 'moccasin',
  'navajowhite', 'oldlace', 'olivedrab', 'orangered', 'orchid', 'palegoldenrod',
  'palegreen', 'paleturquoise', 'palevioletred', 'papayawhip', 'peachpuff',
  'peru', 'pink', 'plum', 'powderblue', 'rebeccapurple', 'rosybrown',
  'royalblue', 'saddlebrown', 'salmon', 'sandybrown', 'seagreen', 'seashell',
  'sienna', 'skyblue', 'slateblue', 'slategray', 'slategrey', 'snow',
  'springgreen', 'steelblue', 'tan', 'thistle', 'tomato', 'turquoise', 'violet',
  'wheat', 'whitesmoke', 'yellowgreen',
])
const rootSelector = /^(?::root|html|:where\(:root\)|(?::root|html)?\[data-theme(?:=[^\]]+)?\]|(?::root|html)?\.(?:dark|light))$/i
const themeAtRule = /^@theme(?:\s+[\w-]+)*$/i
const wrapperAtRule = /^@(?:layer|media|supports|variant|container)(?:\s|\(|$)/i
const pureVarRef = /^var\(\s*(--[\w-]+)\s*\)$/
const validCustomProperty = /^--[\w-]+$/
const compositeTextSuffix = new RegExp(`-(?:${textFields.join('|')})$`)

export function stripCssComments(css) {
  let out = '', quote = ''
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]
    if (quote) {
      out += ch
      if (ch === '\\' && i + 1 < css.length) out += css[++i]
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; out += ch; continue }
    if (ch === '/' && css[i + 1] === '*') {
      i += 2
      while (i < css.length && !(css[i] === '*' && css[i + 1] === '/')) i++
      i++
      out += ' '
      continue
    }
    out += ch
  }
  return out
}

export function parseCssBlocks(css, statements) {
  const text = stripCssComments(css)
  let index = 0
  function readBody(nested) {
    const declarations = [], children = []
    let buffer = '', paren = 0, quote = ''
    function flushDecl() {
      const item = buffer.trim()
      buffer = ''
      if (!nested && item.startsWith('@')) statements?.push(item)
      if (!item || item.startsWith('@')) return
      const colon = item.indexOf(':')
      if (colon <= 0) return
      const name = item.slice(0, colon).trim()
      const value = item.slice(colon + 1).trim()
      if (name && value) declarations.push({ name, value })
    }
    while (index < text.length) {
      const ch = text[index++]
      if (quote) {
        buffer += ch
        if (ch === '\\' && index < text.length) buffer += text[index++]
        else if (ch === quote) quote = ''
        continue
      }
      if (ch === '\\' && index < text.length) { buffer += ch + text[index++]; continue }
      if (ch === '"' || ch === "'") { quote = ch; buffer += ch; continue }
      if (ch === '(' || ch === '[') { paren++; buffer += ch; continue }
      if (ch === ')' || ch === ']') { if (paren > 0) paren--; buffer += ch; continue }
      if (paren === 0 && ch === ';') { flushDecl(); continue }
      if (paren === 0 && ch === '{') {
        const prelude = buffer.trim()
        buffer = ''
        const body = readBody(true)
        if (prelude) children.push({ prelude, ...body })
        continue
      }
      if (paren === 0 && ch === '}') {
        if (nested) { flushDecl(); return { declarations, children } }
        buffer = ''
        continue
      }
      buffer += ch
    }
    flushDecl()
    return { declarations, children }
  }
  return readBody(false).children
}

function splitTopLevelCommas(prelude) {
  const parts = []
  let start = 0, depth = 0, quote = ''
  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '\\') { i++; continue }
    if (ch === '(' || ch === '[') { depth++; continue }
    if (ch === ')' || ch === ']') { if (depth > 0) depth--; continue }
    if (depth === 0 && ch === ',') {
      parts.push(prelude.slice(start, i))
      start = i + 1
    }
  }
  parts.push(prelude.slice(start))
  return parts
}

function isRootSelector(prelude) {
  return splitTopLevelCommas(prelude).some(part => rootSelector.test(part.trim()))
}

function addDecl(map, name, value) {
  let values = map.get(name)
  if (!values) { values = []; map.set(name, values) }
  if (!values.includes(value)) values.push(value)
}

function isColorLiteral(value) {
  const v = value.trim()
  // Tailwind v4's --alpha(color / 10%) is a color expression, compiled to color-mix().
  return hexColor.test(v) || colorFunc.test(v) || /^--alpha\(/.test(v) || namedColors.has(v.toLowerCase())
}

function parseVarRef(value) {
  const v = value.trim()
  if (!v.startsWith('var(') || !v.endsWith(')')) return null
  const inner = v.slice(4, -1)
  let depth = 0, quote = '', comma = -1
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; continue }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '\\') { i++; continue }
    if (ch === '(' || ch === '[') { depth++; continue }
    if (ch === ')' || ch === ']') { if (depth === 0) return null; depth--; continue }
    if (depth === 0 && ch === ',' && comma === -1) comma = i
  }
  if (depth !== 0 || quote) return null
  const target = (comma === -1 ? inner : inner.slice(0, comma)).trim()
  if (!validCustomProperty.test(target)) return null
  const fallback = comma === -1 ? null : inner.slice(comma + 1).trim()
  return { target, fallback }
}

function resolvesToColor(value, allDecls, seen = new Set()) {
  const v = value.trim()
  if (isColorLiteral(v)) return true
  const ref = parseVarRef(v)
  if (!ref) return false
  const { target, fallback } = ref
  if (/^--color-/.test(target)) return true
  if (seen.has(target)) return false
  seen.add(target)
  const targets = allDecls.get(target) ?? []
  if (targets.some(next => resolvesToColor(next, allDecls, seen))) return true
  return fallback ? resolvesToColor(fallback, allDecls, seen) : false
}

export function extractCssTokens(css) {
  const blocks = parseCssBlocks(css)
  const rootDecls = new Map(), themeDecls = new Map(), allDecls = new Map()
  const utilities = new Map()

  function record(target, declarations) {
    for (const { name, value } of declarations) {
      if (!validCustomProperty.test(name)) continue
      addDecl(target, name, value)
      addDecl(allDecls, name, value)
    }
  }

  function walk(nodes, scope) {
    for (const block of nodes) {
      const prelude = block.prelude.trim()
      if (/^@(?:-\w+-)?keyframes(?:\s|$)/i.test(prelude) || /^@custom-variant(?:\s|$)/i.test(prelude)) continue
      const utility = /^@utility\s+([\w-]+)$/.exec(prelude)
      if (utility) {
        const mapped = new Map()
        for (const { name, value } of block.declarations) {
          const ref = pureVarRef.exec(value)
          if (ref) mapped.set(name, ref[1])
        }
        const family = mapped.get('font-family')
        if (family?.endsWith('-font-family')) {
          const token = family.slice(0, -'-font-family'.length)
          if (textFields.every(field => mapped.get(field) === token + '-' + field)) {
            utilities.set(token, utility[1])
          }
        }
        continue
      }
      if (scope === null && themeAtRule.test(prelude)) {
        record(themeDecls, block.declarations)
        walk(block.children, 'theme')
      } else if (isRootSelector(prelude) || (scope === null && /^@variant\s+(?:light|dark)$/i.test(prelude))) {
        record(rootDecls, block.declarations)
        walk(block.children, 'root')
      } else if (wrapperAtRule.test(prelude)) {
        if (scope === 'theme') record(themeDecls, block.declarations)
        else if (scope === 'root') record(rootDecls, block.declarations)
        walk(block.children, scope === null ? 'wrapper' : scope)
      }
    }
  }
  walk(blocks, null)

  const colors = new Set(), colorAliases = {}, themeColors = new Set()
  const spacing = new Set(), spacingAliases = {}
  const styles = new Set(), families = new Set(), textSizes = new Map()
  const aliasedTargets = new Set()

  for (const [name, values] of themeDecls) {
    const latest = values.at(-1)
    const alias = latest ? pureVarRef.exec(latest.trim())?.[1] ?? null : null
    if (/^--color-/.test(name)) {
      if (alias && rootDecls.has(alias)) {
        colors.add(alias); themeColors.add(alias); aliasedTargets.add(alias)
        if (!colorAliases[alias]) colorAliases[alias] = name
      } else {
        colors.add(name); themeColors.add(name)
        if (alias) { colorAliases[name] = alias; aliasedTargets.add(alias) }
      }
    }
    if (/^--(?:space|spacing)(?:-|$)/.test(name)) {
      spacing.add(name)
      if (alias) spacingAliases[name] = alias
    }
  }

  for (const [name, values] of rootDecls) {
    if (/^--color-/.test(name)) colors.add(name)
    else if (!aliasedTargets.has(name) && values.some(v => resolvesToColor(v, allDecls))) colors.add(name)
    if (/^--(?:space|spacing)(?:-|$)/.test(name)) spacing.add(name)
  }

  for (const name of allDecls.keys()) {
    if (name.endsWith('-font-family')) {
      const prefix = name.slice(0, -'-font-family'.length)
      if (textFields.every(field => allDecls.has(prefix + '-' + field))) styles.add(prefix)
    }
  }

  for (const name of allDecls.keys()) {
    if (/^--font-/.test(name) && !/^--font-(?:size|weight|style|stretch|feature|variation)\b/.test(name) &&
        !compositeTextSuffix.test(name)) {
      families.add(name)
    }
    if (/^--text-/.test(name) && !compositeTextSuffix.test(name) && !name.slice(2).includes('--')) {
      const entry = { name }
      if (allDecls.has(name + '--line-height')) entry.lineHeight = name + '--line-height'
      if (allDecls.has(name + '--letter-spacing')) entry.letterSpacing = name + '--letter-spacing'
      if (allDecls.has(name + '--font-weight')) entry.fontWeight = name + '--font-weight'
      textSizes.set(name, entry)
    }
  }

  return {
    colorCatalog: [...colors].sort(),
    colorAliases,
    themeColors: [...themeColors].sort(),
    spacingCatalog: [...spacing].sort(),
    spacingAliases,
    textStyleCatalog: [...styles].sort(),
    typographyScale: {
      families: [...families].sort(),
      sizes: [...textSizes.values()].sort((a, b) => a.name.localeCompare(b.name)),
    },
    utilities,
  }
}
