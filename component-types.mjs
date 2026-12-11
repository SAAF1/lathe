// Resolve a component's declared prop shape from local TypeScript without
// importing or running the inspected project (including its configuration).
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, join, relative, sep } from 'node:path'
import { parse } from '@babel/parser'

import { localImportPaths } from './local-import-paths.mjs'

const identifier = node => node?.name ?? node?.value
const extensions = ['.ts', '.tsx', '.d.ts', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const reactSlots = new Set(['ReactNode', 'ReactElement', 'ElementType', 'ComponentType', 'FC', 'FunctionComponent'])

function extractCvaDimensions(call) {
  const options = call.arguments[1]?.properties?.find(p => identifier(p.key) === 'variants')
  const dimensions = new Map()
  for (const dimension of options?.value?.properties ?? []) {
    if (dimension.computed || dimension.value?.type !== 'ObjectExpression') continue
    if (dimension.value.properties.some(p => p.type !== 'ObjectProperty' || p.computed)) continue
    const names = dimension.value.properties.map(p => String(identifier(p.key)))
    dimensions.set(identifier(dimension.key), names.map(name => ['true', 'false'].includes(name) ? name === 'true' : name))
  }
  return dimensions
}

export function typeModule(ast, file) {
  const declarations = new Map(), imports = new Map(), exports = new Map()
  const objectKeys = new Map(), recipes = new Map(), cvaImports = new Set()
  for (const statement of ast.program.body) {
    if (statement.type === 'ImportDeclaration') {
      for (const spec of statement.specifiers) {
        imports.set(spec.local.name, { name: identifier(spec.imported) ?? 'default', from: statement.source.value })
        if (statement.source.value === 'class-variance-authority' && spec.imported?.name === 'cva') {
          cvaImports.add(spec.local.name)
        }
      }
    }
  }
  for (const statement of ast.program.body) {
    const declaration = statement.declaration ?? statement
    if (['TSTypeAliasDeclaration', 'TSInterfaceDeclaration'].includes(declaration.type)) {
      declarations.set(declaration.id.name, declaration)
      if (statement.type === 'ExportNamedDeclaration') exports.set(declaration.id.name, { name: declaration.id.name })
      if (statement.type === 'ExportDefaultDeclaration') exports.set('default', { name: declaration.id.name })
    }
    if (declaration.type === 'FunctionDeclaration' && declaration.id?.name) {
      if (statement.type === 'ExportNamedDeclaration') exports.set(declaration.id.name, { name: declaration.id.name })
      if (statement.type === 'ExportDefaultDeclaration') exports.set('default', { name: declaration.id.name })
    }
    if (declaration.type === 'VariableDeclaration') {
      for (const item of declaration.declarations) {
        if (item.id?.type !== 'Identifier') continue
        const name = item.id.name
        let init = item.init
        if (init?.type === 'TSAsExpression' || init?.type === 'TSSatisfiesExpression') init = init.expression
        if (init?.type === 'ObjectExpression' && !init.properties.some(p => p.type !== 'ObjectProperty' || p.computed)) {
          objectKeys.set(name, init.properties.map(p => identifier(p.key)).filter(k => k !== undefined))
        }
        if (init?.type === 'CallExpression' && cvaImports.has(init.callee.name)) {
          recipes.set(name, extractCvaDimensions(init))
        }
        if (statement.type === 'ExportNamedDeclaration') exports.set(name, { name })
      }
    }
    if (statement.type === 'ExportNamedDeclaration') for (const spec of statement.specifiers) {
      if (spec.local) exports.set(identifier(spec.exported), { name: identifier(spec.local), from: statement.source?.value })
    }
  }
  return { declarations, imports, exports, objectKeys, recipes, file }
}

export function createComponentTypeResolver(root) {
  const base = realpathSync(root), cache = new Map()
  const resolveCandidatePaths = localImportPaths(base)
  return (from, specifier) => {
    for (const start of resolveCandidatePaths(from, specifier)) {
      if (!start.startsWith(base + sep)) continue
      // NodeNext source imports often use ".js" for a corresponding ".ts" file.
      const stem = /\.[cm]?js$/.test(start) ? start.slice(0, -extname(start).length) : start
      const candidates = [...extensions.map(ext => stem + ext), start, ...extensions.map(ext => join(start, 'index' + ext))]
      for (const path of candidates) {
        if (!extensions.some(ext => path.endsWith(ext))) continue
        const info = statSync(path, { throwIfNoEntry: false })
        if (!info?.isFile() || info.size > 1024 * 1024 || !realpathSync(path).startsWith(base + sep)) continue
        const stamp = [path, info.ino, info.ctimeMs, info.mtimeMs, info.size].join(':')
        if (cache.get(path)?.stamp === stamp) return cache.get(path)
        let module
        try {
          const ast = parse(readFileSync(path, 'utf8'), { sourceType: 'unambiguous', plugins: ['jsx', 'typescript', 'decorators-legacy'] })
          module = typeModule(ast, relative(base, path))
        } catch { /* A failed local type import cannot establish a slot. */ }
        const result = { module, stamp }
        cache.set(path, result)
        return result
      }
    }
  }
}

function literalKeys(type) {
  if (!type) return new Set()
  if (type.type === 'TSLiteralType' && typeof type.literal?.value === 'string') return new Set([type.literal.value])
  if (type.type === 'TSUnionType') {
    const out = new Set()
    for (const t of type.types) {
      const keys = literalKeys(t)
      if (!keys.size) return new Set()
      for (const k of keys) out.add(k)
    }
    return out
  }
  return new Set()
}

export function classifyComponentProps(annotation, module, resolveImport) {
  const content = new Set(), choices = new Map(), text = new Set(), booleans = new Set(), strings = new Set()
  let hostProps = false
  const seen = new Set()
  function lookup(name, scope, exported = false, bucket = 'declarations') {
    if (!scope || !name) return
    const link = exported ? scope.exports.get(name) : scope.imports.get(name)
    if (exported && !link) return
    if (link?.from) {
      const cycle = [scope.file, link.from, link.name, bucket].join('\0')
      if (seen.has(cycle)) return
      seen.add(cycle)
      try { return lookup(link.name, resolveImport?.(scope.file, link.from)?.module, true, bucket) }
      finally { seen.delete(cycle) }
    }
    const local = link?.name ?? name
    if (exported && scope.imports.has(local)) return lookup(local, scope, false, bucket)
    const decl = scope[bucket]?.get(local)
    if (decl) return { decl, scope }
  }
  function reactType(type, scope) {
    const ref = type?.typeName
    if (ref?.type === 'TSQualifiedName') {
      const prefix = ref.left
      if (identifier(prefix) === 'React' || scope.imports.get(identifier(prefix))?.from === 'react') return identifier(ref.right)
      if ((identifier(prefix) === 'JSX' || identifier(prefix?.right) === 'JSX') && identifier(ref.right) === 'Element') return 'ReactElement'
    }
    const named = scope.imports.get(identifier(ref))
    if (named?.from === 'react') return named.name
  }
  function unwrapNullable(type) {
    if (!type) return type
    if (type.type === 'TSParenthesizedType') return unwrapNullable(type.typeAnnotation)
    if (type.type === 'TSTypeReference' && identifier(type.typeName) === 'NonNullable') {
      return unwrapNullable(type.typeParameters?.params[0])
    }
    if (type.type === 'TSUnionType') {
      const nonNull = type.types.filter(t => t.type !== 'TSUndefinedKeyword' && t.type !== 'TSNullKeyword')
      if (nonNull.length === 1) return unwrapNullable(nonNull[0])
      if (nonNull.length !== type.types.length) return { ...type, types: nonNull }
    }
    return type
  }
  function resolveVariantPropsMap(type, scope) {
    const unwrapped = unwrapNullable(type)
    if (unwrapped?.type !== 'TSTypeReference') return null
    const refName = identifier(unwrapped.typeName)
    if (refName !== 'VariantProps') return null
    const param = unwrapped.typeParameters?.params[0]
    if (param?.type !== 'TSTypeQuery') return null
    const target = lookup(identifier(param.exprName), scope, false, 'recipes')
    return target?.decl ?? null
  }
  function resolveValueChoices(type, scope) {
    const t = unwrapNullable(type)
    if (!t || seen.has(t)) return null
    seen.add(t)
    try {
      if (t.type === 'TSUnionType' && t.types.length && t.types.every(part => part.type === 'TSLiteralType' &&
          ['string', 'number', 'boolean'].includes(typeof part.literal.value))) {
        return t.types.map(part => part.literal.value)
      }
      if (t.type === 'TSTypeOperator' && t.operator === 'keyof' && t.typeAnnotation?.type === 'TSTypeQuery') {
        const target = lookup(identifier(t.typeAnnotation.exprName), scope, false, 'objectKeys')
        if (target?.decl?.length) return [...target.decl]
      }
      if (t.type === 'TSIndexedAccessType' && t.indexType?.type === 'TSLiteralType') {
        const keyName = t.indexType.literal.value
        const map = resolveVariantPropsMap(t.objectType, scope)
        if (map?.has(keyName)) return [...map.get(keyName)]
      }
      if (t.type === 'TSTypeReference') {
        const target = lookup(identifier(t.typeName), scope)
        if (target?.decl?.type === 'TSTypeAliasDeclaration') return resolveValueChoices(target.decl.typeAnnotation, target.scope)
      }
      return null
    } finally { seen.delete(t) }
  }
  function slot(type, scope) {
    const t = unwrapNullable(type)
    if (!t || seen.has(t)) return false
    seen.add(t)
    try {
      if (t.type === 'TSUnionType') return t.types.some(part => slot(part, scope))
      if (t.type === 'TSFunctionType') return slot(t.typeAnnotation?.typeAnnotation, scope)
      if (reactSlots.has(reactType(t, scope))) return true
      const target = t.type === 'TSTypeReference' && lookup(identifier(t.typeName), scope)
      return target ? slot(target.decl.typeAnnotation, target.scope) : false
    } finally { seen.delete(t) }
  }
  function isHostPropsRef(type, scope) {
    const react = reactType(type, scope)
    if (['ComponentProps', 'ComponentPropsWithRef', 'ComponentPropsWithoutRef'].includes(react) &&
        type.typeParameters?.params[0]?.literal?.type === 'StringLiteral') return true
    const ref = type.typeName ?? type.expression
    if (ref?.type === 'TSQualifiedName' && identifier(ref.right) === 'ComponentProps' &&
        type.typeParameters?.params[0]?.literal?.type === 'StringLiteral') return true
    return false
  }
  function shape(type, scope, filter) {
    if (!type || seen.has(type)) return
    seen.add(type)
    try {
      if (type.type === 'TSPropertySignature') {
        const name = identifier(type.key), value = unwrapNullable(type.typeAnnotation?.typeAnnotation)
        if (filter && !filter(name)) return
        if (slot(value, scope)) content.add(name)
        if (value?.type === 'TSStringKeyword' || value?.type === 'TSNumberKeyword') text.add(name)
        // Free text a call site may author as a string literal: exactly string or React's ReactNode.
        if (value?.type === 'TSStringKeyword' || (value?.type === 'TSTypeReference' && reactType(value, scope) === 'ReactNode')) strings.add(name)
        if (value?.type === 'TSBooleanKeyword') booleans.add(name)
        const resolved = resolveValueChoices(value, scope)
        if (resolved?.length) choices.set(name, resolved)
        return
      }
      if (type.type === 'TSTypeReference' || type.type === 'TSExpressionWithTypeArguments') {
        if (isHostPropsRef(type, scope)) hostProps = true
        const refName = identifier(type.typeName ?? type.expression)
        const react = reactType(type, scope)
        if (react === 'PropsWithChildren') {
          if (!filter || filter('children')) content.add('children')
          for (const t of type.typeParameters?.params ?? []) shape(t, scope, filter)
          return
        }
        if (['Partial', 'Required', 'Readonly', 'NonNullable'].includes(refName)) {
          shape(type.typeParameters?.params[0], scope, filter)
          return
        }
        if (refName === 'Omit' || refName === 'Pick') {
          const keys = literalKeys(type.typeParameters?.params[1])
          if (refName === 'Omit' && !keys.size) return
          const next = key => (!filter || filter(key)) && (refName === 'Omit' ? !keys.has(key) : keys.has(key))
          shape(type.typeParameters?.params[0], scope, next)
          return
        }
        const variants = resolveVariantPropsMap(type, scope)
        if (variants) {
          for (const [k, vals] of variants) if (!filter || filter(k)) choices.set(k, [...vals])
          return
        }
        const target = lookup(refName, scope)
        if (target) shape(target.decl, target.scope, filter)
        return
      }
      for (const child of type.members ?? type.types ?? type.extends ?? []) shape(child, scope, filter)
      for (const child of [type.typeAnnotation, type.body]) {
        if (Array.isArray(child)) child.forEach(t => shape(t, scope, filter))
        else shape(child, scope, filter)
      }
    } finally { seen.delete(type) }
  }
  shape(annotation, module)
  return { content, choices, text, booleans, strings, hostProps }
}
