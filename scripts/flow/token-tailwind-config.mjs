import { join } from 'node:path'
import { plain } from './token-theme-ast.mjs'
import { localFile } from './token-project.mjs'
import { variableValues } from './token-css.mjs'

function configNode(stmt) {
  if (stmt.type === 'ExportDefaultDeclaration') return stmt.declaration
  const expr = stmt.expression, left = expr?.left
  if (expr?.operator === '=' && left?.object?.name === 'module' && left.property?.name === 'exports') return expr.right
}

export function configTokens(project, reader, variables) {
  const path = ['js', 'ts', 'cjs', 'mjs'].map(ext => localFile(project.workspace, join(project.root, 'tailwind.config.' + ext))).find(Boolean)
  if (!path) return []
  const context = reader.module(path)
  const node = context.body.map(configNode).find(Boolean)
  const config = reader.evaluate(node, context, ['theme'])
  const theme = config instanceof Map && config.get('theme')
  if (!(theme instanceof Map)) {
    reader.issue(path, node, 'No static theme in Tailwind config')
    return []
  }
  const tokens = new Map()
  function add(category, kind, name, item) {
    if (!name) return
    if (item instanceof Map) {
      for (const [key, child] of item) add(category, kind, key === 'DEFAULT' ? name : name + '-' + key, child)
      return
    }
    const value = plain(item)
    const token = { name, category, kind, file: item.file ?? project.source(path), value, proof: null }
    const alias = typeof value === 'string' && /var\(\s*(--[\w-]+)\s*\)/.exec(value)
    if (alias) {
      token.proof = { var: alias[1] }
      token.values = Object.fromEntries(Object.entries(variableValues(variables, alias[1])).map(([mode, raw]) =>
        [mode, value.replace(alias[0], () => raw)]))
    }
    tokens.set(kind + ':' + name, token)
  }
  for (const section of [theme, theme.get('extend')]) {
    if (!(section instanceof Map)) continue
    for (const [key, category, kind] of [
      ['colors', 'color', 'color'], ['spacing', 'spacing', 'spacing'],
      ['fontFamily', 'typography', 'family'], ['fontSize', 'typography', 'size'],
      ['fontWeight', 'typography', 'weight'], ['lineHeight', 'typography', 'line-height'], ['letterSpacing', 'typography', 'letter-spacing'],
    ]) {
      const table = section.get(key)
      if (table instanceof Map) for (const [name, value] of table) add(category, kind, name, value)
    }
  }
  return [...tokens.values()]
}
