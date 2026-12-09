// Read generated dev-server code: source-map column accuracy, source names, the sourceMappingURL comment,
// webpack module wrappers and the JSX factory calls with their development source argument.
import { parse } from '@babel/parser'

const factoryName = /^(?:_?jsxDEV|_?jsxs?|createElement)(?:_[A-Za-z0-9]+|\$?\d+)?$/
const moduleHeader = /^\/\*\*\*\/ "(.+?)":\s*$/

// A map is column-accurate when some segment records a non-zero original column. Cheap (line-only)
// webpack maps record column 0 for every segment.
const base64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
export function mappingsHaveColumns(mappings) {
  if (typeof mappings !== 'string') return false
  let column = 0
  for (const line of mappings.split(';')) {
    for (const segment of line.split(',')) {
      if (!segment) continue
      const values = []
      let value = 0
      let shift = 0
      for (const char of segment) {
        const digit = base64.indexOf(char)
        if (digit < 0) return false
        value += (digit & 31) << shift
        if (digit & 32) shift += 5
        else {
          values.push(value & 1 ? -(value >>> 1) : value >>> 1)
          value = 0
          shift = 0
        }
      }
      if (values.length < 4) continue
      column += values[3]
      if (column !== 0) return true
    }
  }
  return false
}

// Source names become a path relative to the app root, or an absolute filesystem path (file:// URLs and
// absolute map sources). resolveSafeFile later decides whether either one is inside the bound working copy.
export function normalizeSource(raw, scriptPath = null) {
  if (typeof raw !== 'string' || !raw) return null
  let source = raw.replace(/\\/g, '/').replace(/[?#].*$/, '')
  const webpack = /^webpack:\/\/[^/]*\/(.*)$/.exec(source)
  if (webpack) source = webpack[1]
  else if (source.startsWith('file://')) source = decodeURIComponent(new URL(source).pathname)
  else if (/^[a-z][a-z0-9+.-]*:/i.test(source)) return null
  else if (scriptPath && !source.startsWith('/')) source = decodeURIComponent(new URL(source, 'http://x' + scriptPath).pathname).slice(1)
  source = source.replace(/^\/__parcel_source_root\//, '')
  source = source.slice(source.lastIndexOf('!') + 1).replace(/^(?:\.\/)+/, '')
  return source || null
}

export function sourceMappingRef(text) {
  const index = text.lastIndexOf('sourceMappingURL=')
  if (index < 4 || !/\n\/\/[#@] $/.test(text.slice(Math.max(0, index - 5), index))) return null
  const ref = /^\S+/.exec(text.slice(index + 17))?.[0]
  // Only a trailing sourceURL comment (and webpack's closing eval block brace) may follow the map comment.
  return ref && /^\s*(?:\/\/[#@] sourceURL=\S*\s*)?\}?\s*$/.test(text.slice(index + 17 + ref.length)) ? ref : null
}

export function lineStarts(text) {
  const starts = [0]
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  return starts
}

// Collect JSX factory calls with their development source argument (jsxDEV's fifth argument or
// createElement's __source prop). The frame position is matched against [call start, open paren].
export function factoryCalls(text) {
  let ast
  try {
    ast = parse(text, { sourceType: 'unambiguous', errorRecovery: true, allowReturnOutsideFunction: true,
      allowAwaitOutsideFunction: true, allowImportExportEverywhere: true, allowUndeclaredExports: true })
  } catch { return null }
  const fileNames = new Map()
  const calls = []
  const calleeName = callee => {
    if (callee?.type === 'SequenceExpression') return calleeName(callee.expressions.at(-1))
    if (callee?.type === 'Identifier') return callee.name
    if (callee?.type === 'MemberExpression' && !callee.computed) return callee.property?.name
    return null
  }
  const number = node => node?.type === 'NumericLiteral' ? node.value : null
  const visit = node => {
    if (!node || typeof node.type !== 'string') return
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init?.type === 'StringLiteral') {
      fileNames.set(node.id.name, node.init.value)
    }
    if (node.type === 'CallExpression' && factoryName.test(calleeName(node.callee) ?? '')) {
      const createElement = calleeName(node.callee) === 'createElement'
      const source = createElement
        ? node.arguments[1]?.properties?.find(p => p.key?.name === '__source' || p.key?.value === '__source')?.value
        : node.arguments[4]
      let literal = null
      if (source?.type === 'ObjectExpression') {
        const prop = name => source.properties.find(p => p.type === 'ObjectProperty' && (p.key?.name ?? p.key?.value) === name)?.value
        const line = number(prop('lineNumber'))
        const column = number(prop('columnNumber'))
        const file = prop('fileName')
        if (Number.isSafeInteger(line) && Number.isSafeInteger(column)) {
          literal = { line, column, fileName: file?.type === 'StringLiteral' ? file.value : file?.type === 'Identifier' ? file.name : null }
        }
      }
      const parenAt = text.indexOf('(', node.callee.end + (node.callee.extra?.parenthesized ? 1 : 0))
      calls.push({ start: node.start, parenAt, literal })
    }
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments' || key === 'extra') continue
      const value = node[key]
      if (Array.isArray(value)) for (const child of value) visit(child)
      else if (value && typeof value.type === 'string') visit(value)
    }
  }
  visit(ast.program)
  for (const call of calls) {
    if (call.literal?.fileName && fileNames.has(call.literal.fileName)) call.literal.fileName = fileNames.get(call.literal.fileName)
  }
  return { calls, starts: lineStarts(text) }
}

// webpack eval devtools keep each module as eval("…//# sourceURL=<frame url>\n"), JSON-escaped.
export function evalModule(text, frameUrl) {
  const marker = JSON.stringify('//# sourceURL=' + frameUrl).slice(1, -1)
  for (let at = text.indexOf(marker); at >= 0; at = text.indexOf(marker, at + 1)) {
    const after = text.slice(at + marker.length, at + marker.length + 2)
    if (after !== '\\n' && after[0] !== '"') continue
    let open = at - 1
    for (; open >= 0; open--) {
      if (text[open] !== '"') continue
      let slashes = 0
      while (text[open - 1 - slashes] === '\\') slashes++
      if (slashes % 2 === 0) break
    }
    let close = at + marker.length
    for (; close < text.length; close++) {
      if (text[close] === '\\') { close++; continue }
      if (text[close] === '"') break
    }
    if (open < 0 || close >= text.length || !/eval\(\s*(?:\/\*[\s\S]*?\*\/\s*)?$/.test(text.slice(Math.max(0, open - 4096), open))) continue
    try { return JSON.parse(text.slice(open, close + 1)) } catch { /* not a module string */ }
  }
  return null
}

// webpack non-eval development bundles separate modules with /***/ "id": headers.
export function headerModule(text, line) {
  const starts = lineStarts(text)
  const lineText = index => text.slice(starts[index], (starts[index + 1] ?? text.length + 1) - 1)
  let header = -1
  for (let i = Math.min(line, starts.length) - 1; i >= 0; i--) if (moduleHeader.test(lineText(i))) { header = i; break }
  if (header < 0) return null
  let end = starts.length
  for (let i = line; i < starts.length; i++) if (moduleHeader.test(lineText(i)) || lineText(i).startsWith('/******/')) { end = i; break }
  const body = text.slice(starts[header + 1] ?? text.length, starts[end] ?? text.length).replace(/,\s*$/, '')
  return { id: moduleHeader.exec(lineText(header))[1], text: body, lineOffset: header + 1 }
}
