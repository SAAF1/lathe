import { relative, sep } from 'node:path'
import { parse } from '@babel/parser'
import MagicString from 'magic-string'

export const sourceTagAttribute = 'data-inspector-source'

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) walkAst(item, visit)
    } else if (value && typeof value.type === 'string') {
      walkAst(value, visit)
    }
  }
}

export function transformSourceTags(code, relativePath) {
  if (!code || !relativePath || !/\.[jt]sx$/i.test(relativePath)) return null
  let ast
  try {
    ast = parse(code, {
      sourceType: 'module',
      plugins: ['jsx', 'typescript', 'decorators-legacy', 'importAttributes'],
    })
  } catch {
    return null
  }
  const normalized = relativePath.split(sep).join('/')
  const magic = new MagicString(code)
  let changed = false
  walkAst(ast, node => {
    if (node.type !== 'JSXOpeningElement') return
    if (node.name?.type !== 'JSXIdentifier') return
    // Tag native HTML/SVG elements (lowercase) so the attribute always reaches the DOM.
    if (!/^[a-z][a-z0-9-]*$/.test(node.name.name)) return
    if (node.attributes.some(attr => attr.type === 'JSXAttribute' && attr.name?.name === sourceTagAttribute)) return
    const loc = node.loc?.start
    if (!loc || typeof node.name.end !== 'number') return
    const value = `${normalized}:${loc.line}:${loc.column}`
    magic.appendLeft(node.name.end, ` ${sourceTagAttribute}="${value}"`)
    changed = true
  })
  if (!changed) return null
  return { code: magic.toString(), map: magic.generateMap({ hires: true }) }
}

export function inspectorSourceTaggerPlugin({ root } = {}) {
  let projectRoot = root || process.cwd()
  return {
    name: 'localhost-inspector-source-tagger',
    apply: 'serve',
    enforce: 'pre',
    configResolved(config) {
      if (!root && config.root) projectRoot = config.root
    },
    transform(code, id) {
      const cleanId = id.split('?')[0]
      if (!/\.[jt]sx$/i.test(cleanId) || cleanId.includes('/node_modules/')) return null
      const rel = relative(projectRoot, cleanId).split(sep).join('/')
      if (!rel || rel.startsWith('..')) return null
      return transformSourceTags(code, rel)
    },
  }
}
