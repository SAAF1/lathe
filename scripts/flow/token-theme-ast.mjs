// Evaluate a small literal subset. Maps are object literals, leaves retain their source.
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parse } from '@babel/parser'
import { importResolver } from './component-usage.mjs'
import { localFile } from './token-project.mjs'

export function plain(node) {
  if (node instanceof Map) return Object.fromEntries([...node].map(([key, child]) => [key, plain(child)]))
  if (Array.isArray(node)) return node.map(plain)
  return node?.value
}

const keyOf = node => node?.name ?? node?.value
const wrappers = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'ParenthesizedExpression'])

export function themeReader(project) {
  const { workspace, source, unresolved } = project
  const resolveImport = importResolver(workspace, unresolved)
  const modules = new Map(), evaluating = new Set(), rampSources = new Map()
  function issue(file, node, message) {
    unresolved.push({ file: source(file), line: node?.loc?.start.line, message })
  }

  function module(file) {
    if (modules.has(file)) return modules.get(file)
    const locals = new Map(), exports = new Map()
    let body = []
    try {
      body = parse(readFileSync(file, 'utf8'), { sourceType: 'unambiguous', plugins: ['jsx', 'typescript', 'decorators-legacy'] }).program.body
    } catch (error) { issue(file, null, error.message) }
    for (const stmt of body) {
      const decl = stmt.declaration ?? stmt
      if (stmt.type === 'ExportDefaultDeclaration') exports.set('default', { node: decl })
      if (decl.type === 'VariableDeclaration') for (const item of decl.declarations) {
        if (!item.id.name) continue
        locals.set(item.id.name, { node: item.init })
        if (stmt.type === 'ExportNamedDeclaration') exports.set(item.id.name, { name: item.id.name })
      }
      if (stmt.type === 'ImportDeclaration' && stmt.importKind !== 'type') for (const spec of stmt.specifiers) {
        locals.set(spec.local.name, { from: stmt.source.value, name: keyOf(spec.imported) ?? 'default' })
      }
      if (stmt.type === 'ExportNamedDeclaration') for (const spec of stmt.specifiers) {
        exports.set(keyOf(spec.exported), { from: stmt.source?.value, name: keyOf(spec.local) })
      }
    }
    const result = { body, file, locals, exports }
    modules.set(file, result)
    return result
  }

  function importedFile(file, spec) {
    const origin = resolveImport(dirname(file), spec)
    if (origin) return localFile(workspace, resolve(workspace, origin.source))
  }

  function binding(ref, context, keys, name, opts = {}) {
    if (!ref || evaluating.has(ref)) return
    evaluating.add(ref)
    try {
      if (ref.from) {
        const target = importedFile(context.file, ref.from)
        if (!target) return
        const imported = module(target)
        return binding(imported.exports.get(ref.name), imported, keys, ref.name, opts)
      }
      if (!ref.node) return binding(context.locals.get(ref.name), context, keys, ref.name, opts)
      const value = evaluate(ref.node, context, keys, opts)
      if (!keys && value instanceof Map && value.size && [...value].every(([shade, item]) =>
        /^(?:A?\d+)$/.test(shade) && typeof item?.value === 'string')) {
        rampSources.set(JSON.stringify([source(context.file), name]), { name, values: plain(value), file: source(context.file) })
        return new Map([...value].map(([shade, item]) => [shade, { ...item, aliasOf: name + '.' + shade, aliasFile: source(context.file) }]))
      }
      return value
    } finally { evaluating.delete(ref) }
  }

  function evaluate(node, context, keys, { keepBeforeSpread = false } = {}) {
    const { file } = context
    if (!node) return
    if (wrappers.has(node.type)) return evaluate(node.expression, context, keys, { keepBeforeSpread })
    if (node.type === 'ObjectExpression') {
      const result = new Map()
      for (const prop of node.properties) {
        if (prop.type === 'SpreadElement') {
          const spread = evaluate(prop.argument, context, keys, { keepBeforeSpread })
          if (spread instanceof Map) for (const [key, val] of spread) result.set(key, val)
          else {
            if (!keepBeforeSpread) result.clear()
            issue(file, prop, 'Unresolved object spread')
          }
          continue
        }
        const key = keyOf(prop.key)
        if (key === undefined || (prop.computed && !['NumericLiteral', 'StringLiteral'].includes(prop.key.type))) {
          issue(file, prop, 'Unresolved computed property')
          continue
        }
        if (keys && !keys.includes(String(key))) continue
        const val = evaluate(prop.value, context, undefined, { keepBeforeSpread: keepBeforeSpread || String(key) === 'typography' })
        if (val !== undefined) result.set(String(key), val)
        else { result.delete(String(key)); issue(file, prop, 'Dynamic value: ' + key) }
      }
      return result
    }
    if (['StringLiteral', 'NumericLiteral', 'BooleanLiteral'].includes(node.type)) return { value: node.value, file: source(file) }
    if (node.type === 'UnaryExpression' && (node.operator === '-' || node.operator === '+')) {
      const arg = evaluate(node.argument, context)
      if (typeof arg?.value === 'number') return { value: node.operator === '-' ? -arg.value : +arg.value, file: source(file) }
    }
    if (node.type === 'BinaryExpression' && ['+', '-', '*', '/'].includes(node.operator)) {
      const left = evaluate(node.left, context), right = evaluate(node.right, context)
      if (typeof left?.value === 'number' && typeof right?.value === 'number' && !(node.operator === '/' && right.value === 0)) {
        const value = node.operator === '+' ? left.value + right.value : node.operator === '-' ? left.value - right.value
          : node.operator === '*' ? left.value * right.value : left.value / right.value
        if (Number.isFinite(value)) return { value: Math.round(value * 10000) / 10000, file: source(file) }
      }
    }
    if (node.type === 'CallExpression' && node.arguments.length === 1) {
      const callee = node.callee.type === 'Identifier' ? node.callee.name
        : node.callee.type === 'MemberExpression' && !node.callee.computed ? node.callee.property.name : null
      // Evaluate standard 16px pxToRem(n) helper unless shadowed by a local definition in this file.
      if (callee === 'pxToRem' && !(node.callee.type === 'Identifier' && context.locals.get('pxToRem')?.node)) {
        const arg = evaluate(node.arguments[0], context)
        if (typeof arg?.value === 'number' && Number.isFinite(arg.value)) {
          return { value: Math.round((arg.value / 16) * 10000) / 10000 + 'rem', file: source(file) }
        }
      }
    }
    if (node.type === 'ArrayExpression') {
      const items = node.elements.map(item => evaluate(item, context))
      return items.includes(undefined) ? undefined : items
    }
    if (node.type === 'Identifier') return binding(context.locals.get(node.name), context, keys, node.name, { keepBeforeSpread })
    if (node.type === 'MemberExpression' && (!node.computed || ['NumericLiteral', 'StringLiteral'].includes(node.property.type))) {
      const obj = evaluate(node.object, context)
      if (obj instanceof Map) {
        const member = obj.get(String(keyOf(node.property)))
        return member?.aliasOf ? { ...member, file: source(file) } : member
      }
    }
  }

  return { module, evaluate, issue, rampSources, importedFile }
}

// Resolve local options declared inside a theme factory in its own lexical scope.
export function visitThemeCalls(node, scope, visit) {
  if (!node?.type) return
  if (node.params || node.type === 'BlockStatement') {
    const locals = new Map(scope.locals)
    for (const param of node.params ?? []) locals.set(param.name, {})
    if (node.type === 'BlockStatement') for (const stmt of node.body) {
      for (const decl of stmt.declarations ?? []) locals.set(decl.id.name, { node: decl.init })
    }
    scope = { ...scope, locals }
  }
  if (node.type === 'CallExpression') visit(node, scope)
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.forEach(item => visitThemeCalls(item, scope, visit))
    else if (child?.type) visitThemeCalls(child, scope, visit)
  }
}
