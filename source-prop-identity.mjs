import { readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import { localImportPaths } from './local-import-paths.mjs'
import { parseJsx } from './source-prop-jsx.mjs'

const extensions = ['.tsx', '.jsx', '.ts', '.js', '.mts', '.cts', '.mjs', '.cjs']
const key = node => node?.name ?? node?.value

function localModule(root, starts) {
  const matches = new Set()
  for (const start of starts) {
    if (!start.startsWith(root + sep) || start.split(sep).includes('node_modules')) return null
    const ext = extname(start)
    const paths = ext && extensions.includes(ext) ? [start] :
      extensions.flatMap(suffix => [start + suffix, join(start, 'index' + suffix)])
    for (const path of paths) {
      if (/\.d\.[cm]?ts$/.test(path)) continue
      const info = statSync(path, { throwIfNoEntry: false })
      if (!info?.isFile()) continue
      const real = realpathSync(path)
      if (real !== path || info.size > 1024 * 1024) return null
      matches.add(path)
    }
  }
  if (matches.size !== 1) return null
  const [path] = matches
  return { file: relative(root, path), body: parseJsx(readFileSync(path, 'utf8')).program.body }
}

function binds(pattern, name) {
  switch (pattern?.type) {
    case 'Identifier': return pattern.name === name
    case 'ObjectPattern': return pattern.properties.some(p => binds(p.value ?? p.argument, name))
    case 'ArrayPattern': return pattern.elements.some(p => binds(p, name))
    case 'AssignmentPattern': return binds(pattern.left, name)
    case 'RestElement': return binds(pattern.argument, name)
    default: return false
  }
}

function isShadowed(ast, opening, name) {
  // Check lexical scopes containing this JSX use, including hoisted var bindings.
  let shadowed = false
  function visit(node, scope, fnScope) {
    if (shadowed) return false
    const contains = n => n.start <= opening.start && n.end >= opening.end
    const inner = scope.type !== 'Program' && contains(scope)
    if (node.type === 'VariableDeclaration') {
      const owner = node.kind === 'var' ? fnScope : scope
      if (owner.type !== 'Program' && contains(owner) && node.declarations.some(d => binds(d.id, name))) shadowed = true
    }
    if (['FunctionDeclaration', 'ClassDeclaration', 'TSEnumDeclaration', 'TSModuleDeclaration'].includes(node.type) && inner && binds(node.id, name)) shadowed = true
    if (node.params || ['ClassExpression', 'CatchClause'].includes(node.type)) {
      if (!contains(node)) return false
      if (node.params?.some(p => binds(p, name)) || binds(node.param, name) || binds(node.id, name) && node.type.endsWith('Expression')) shadowed = true
      if (node.params) fnScope = node
      scope = node
    }
    if (['BlockStatement', 'SwitchStatement', 'ForStatement', 'ForOfStatement', 'ForInStatement'].includes(node.type)) scope = node
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) visit(item, scope, fnScope)
      } else if (child?.type) visit(child, scope, fnScope)
    }
  }
  visit(ast.program, ast.program, ast.program)
  return shadowed
}

function localBinding(body, name) {
  for (const stmt of body) {
    if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type') {
      const spec = stmt.specifiers.find(s => s.local.name === name && s.importKind !== 'type')
      if (spec && spec.type !== 'ImportNamespaceSpecifier') return { from: stmt.source.value, name: key(spec.imported) ?? 'default' }
    }
    const decl = stmt.declaration ?? stmt
    if (decl.declare) continue
    if (decl.type === 'FunctionDeclaration' && decl.id?.name === name) return { name, declaration: decl }
    if (decl.type === 'VariableDeclaration') {
      const declaration = decl.declarations.find(d => d.id.name === name)
      if (declaration && decl.kind === 'const') return { name, declaration }
    }
  }
}

function exportedBinding(body, name) {
  for (const stmt of body) {
    if (stmt.type === 'ExportDefaultDeclaration' && name === 'default') {
      const local = stmt.declaration.id?.name ?? stmt.declaration.name
      if (local) return localBinding(body, local)
    }
    if (stmt.type !== 'ExportNamedDeclaration' || stmt.exportKind === 'type') continue
    if (stmt.declaration) {
      const binding = localBinding([stmt], name)
      if (binding) return binding
    }
    const spec = stmt.specifiers.find(s => key(s.exported) === name && s.exportKind !== 'type' && s.type === 'ExportSpecifier')
    if (spec) return stmt.source ? { from: stmt.source.value, name: key(spec.local) } : localBinding(body, key(spec.local))
  }
}

// The catalog can also contain functions nested inside other declarations.
function uniqueDeclaration(body, binding) {
  if (!binding?.declaration) return false
  let implementation = binding.declaration.init ?? binding.declaration
  while (implementation.type === 'CallExpression') {
    const callee = implementation.callee
    const imported = localBinding(body, callee.object?.name ?? callee.name)
    const wrapper = callee.property?.name ?? imported?.name
    const reactNamespace = callee.object && body.some(s => s.source?.value === 'react' &&
      s.specifiers?.some(p => p.type === 'ImportNamespaceSpecifier' && p.local.name === callee.object.name))
    if ((!reactNamespace && imported?.from !== 'react') || !['memo', 'forwardRef'].includes(wrapper)) return false
    implementation = implementation.arguments[0]
    if (!implementation) return false
  }
  if (!['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(implementation.type)) return false
  function conflicts(node) {
    if (!node?.type) return false
    if (node !== binding.declaration && node !== implementation && node.id?.name === binding.name) return true
    return Object.values(node).some(child => Array.isArray(child) ? child.some(conflicts) : conflicts(child))
  }
  return !body.some(conflicts)
}

export function resolveCatalogDef(ast, opening, resolved, defs) {
  if (opening.name.type !== 'JSXIdentifier' || /^[a-z]/.test(opening.name.name)) return {}
  const name = opening.name.name
  if (isShadowed(ast, opening, name)) return {}
  let body = ast.program.body
  let binding = localBinding(body, name)
  if (!binding) return { error: 'unresolved-component-import' }
  let file = resolved.relative
  const paths = localImportPaths(resolved.root)
  const seen = new Set()
  try {
    while (binding?.from) {
      const mod = localModule(resolved.root, paths(file, binding.from))
      if (!mod || seen.has(mod.file + '\0' + binding.name)) return {}
      seen.add(mod.file + '\0' + binding.name)
      file = mod.file
      body = mod.body
      binding = exportedBinding(body, binding.name)
    }
  } catch { return {} }
  const matches = defs.filter(d => d.source === file && d.name === binding?.name)
  return { def: matches.length === 1 && uniqueDeclaration(body, binding) ? matches[0] : null }
}
