import { existsSync, realpathSync } from 'node:fs'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse } from '@babel/parser'
import { detectStyling } from './scripts/flow/token-inventory.mjs'
import MagicString from 'magic-string'
import { createFileSnapshot, finalizeFileSnapshot, removeSnapshot, verifyAndGuardSnapshot } from './source-snapshots.mjs'
import { applyTailwindTokens, tailwindUpdateForEdit } from './tailwind-class-map.mjs'

export const defaultProtectedUiPattern = /(?:^|\/)(?:components\/ui|packages\/ui|lib\/ui-components|components-common)(?:\/|$)/i
const componentWrappers = new Set(['memo', 'forwardRef', 'lazy', 'observer', 'styled'])

const resolveReal = path => { try { return realpathSync(path) } catch { return resolve(path) } }
const isInsideDir = (dir, target) => {
  const rel = relative(dir, target)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function protectedReason(root, absoluteTarget, protectedDirs = []) {
  const realRoot = resolveReal(root)
  const realTarget = resolveReal(isAbsolute(absoluteTarget) ? absoluteTarget : resolve(realRoot, absoluteTarget))
  if (defaultProtectedUiPattern.test(relative(realRoot, realTarget).split(sep).join('/'))) return 'shared-ui-primitive'
  for (const dir of protectedDirs ?? []) {
    if (typeof dir !== 'string' || !dir.trim()) continue
    if (isInsideDir(resolveReal(isAbsolute(dir) ? dir : resolve(realRoot, dir)), realTarget)) return 'protected-root'
  }
  return null
}

export const isProtectedPath = (root, absoluteTarget, protectedDirs = []) => protectedReason(root, absoluteTarget, protectedDirs) !== null
const terminalFallback = (edit, reason) => Object.defineProperty({ edit, reason }, 'terminal', { value: true })

export function parseSourceLocation(raw, columnBase = 0) {
  if (typeof raw !== 'string') return null
  const match = /^([^:\s][^:]*\.[jt]sx):(\d+)(?::(\d+))?$/.exec(raw.trim())
  if (!match) return null
  const line = Number.parseInt(match[2], 10)
  let column = match[3] !== undefined ? Number.parseInt(match[3], 10) : null
  if (!Number.isSafeInteger(line) || line < 1) return null
  if (column !== null && columnBase === 1 && --column < 0) return null
  return { file: match[1], line, column }
}

const mapMethods = new Set(['map', 'flatMap', 'forEach'])
function walkAst(node, visit, inMap = false) {
  if (!node || typeof node !== 'object') return
  const nextMap = inMap || (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' &&
    !node.callee.computed && mapMethods.has(node.callee.property?.name))
  visit(node, inMap)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const item of value) walkAst(item, visit, nextMap)
    else if (value && typeof value.type === 'string') walkAst(value, visit, nextMap)
  }
}

function isComponentInit(node) {
  if (!node) return false
  if (['TSAsExpression', 'TSSatisfiesExpression', 'TypeCastExpression'].includes(node.type)) return isComponentInit(node.expression)
  if (['ArrowFunctionExpression', 'FunctionExpression', 'ClassExpression'].includes(node.type)) return true
  if (node.type === 'CallExpression') {
    const { callee } = node
    if (callee?.type === 'Identifier' && componentWrappers.has(callee.name)) return true
    if (callee?.type === 'MemberExpression' && !callee.computed && componentWrappers.has(callee.property?.name)) return true
    if (callee?.type === 'CallExpression' && isComponentInit(callee)) return true
  }
  if (node.type === 'TaggedTemplateExpression') {
    const { tag } = node
    return (tag?.type === 'MemberExpression' && tag.object?.name === 'styled') || (tag?.type === 'CallExpression' && tag.callee?.name === 'styled')
  }
  return false
}

export function checkFastRefreshSafeModule(ast) {
  let rootMount = false
  walkAst(ast, node => {
    if (rootMount || node.type !== 'CallExpression') return
    const { callee } = node
    if (callee?.type === 'Identifier' && callee.name === 'createRoot') rootMount = true
    else if (callee?.type === 'MemberExpression' && !callee.computed && callee.property?.type === 'Identifier' &&
      (callee.property.name === 'createRoot' || (callee.object?.name === 'ReactDOM' && callee.property.name === 'render'))) rootMount = true
  })
  if (rootMount) return { safe: false, reason: 'fast-refresh-unsafe-root-mount' }

  const body = ast?.program?.body ?? []
  const locals = new Map()
  for (const stmt of body) {
    if (stmt.type === 'VariableDeclaration') {
      for (const decl of stmt.declarations) if (decl.id?.type === 'Identifier') locals.set(decl.id.name, decl.init)
    }
  }
  const unsafe = name => ({ safe: false, reason: /^use[A-Z]/.test(name ?? '') ? 'fast-refresh-unsafe-hook-export' : 'fast-refresh-unsafe-non-component-export' })
  for (const stmt of body) {
    if (stmt.type !== 'ExportNamedDeclaration' || stmt.exportKind === 'type') continue
    const decl = stmt.declaration
    if (decl) {
      if (decl.type === 'TSTypeAliasDeclaration' || decl.type === 'TSInterfaceDeclaration') continue
      if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
        if (!/^[A-Z]/.test(decl.id?.name ?? '')) return unsafe(decl.id?.name)
      } else if (decl.type === 'VariableDeclaration') {
        for (const item of decl.declarations) {
          if (item.id?.type !== 'Identifier' || !/^[A-Z]/.test(item.id.name)) return unsafe(item.id?.name)
          if (!isComponentInit(item.init)) return { safe: false, reason: 'fast-refresh-unsafe-non-component-export' }
        }
      } else return { safe: false, reason: 'fast-refresh-unsafe-non-component-export' }
    }
    for (const spec of stmt.specifiers ?? []) {
      if (spec.exportKind === 'type') continue
      const exported = spec.exported?.name ?? spec.exported?.value
      if (!/^[A-Z]/.test(exported ?? '')) return unsafe(exported)
      if (spec.local?.name && locals.has(spec.local.name) && !isComponentInit(locals.get(spec.local.name))) {
        return { safe: false, reason: 'fast-refresh-unsafe-non-component-export' }
      }
    }
  }
  return { safe: true }
}

function jsxElementName(name) {
  if (!name) return null
  if (name.type === 'JSXIdentifier') return name.name
  if (name.type === 'JSXMemberExpression') return `${jsxElementName(name.object)}.${name.property?.name}`
  if (name.type === 'JSXNamespacedName') return `${name.namespace?.name}:${name.name?.name}`
  return null
}

function findJsxOpeningElement(ast, line, column) {
  const candidates = []
  walkAst(ast, (node, inMap) => {
    if (node.type === 'JSXOpeningElement' && node.loc?.start?.line === line) candidates.push({ opening: node, inMap })
  })
  if (!candidates.length) return null
  if (column !== null) return candidates.find(item => item.opening.loc.start.column === column) ?? null
  return candidates.length === 1 ? candidates[0] : null
}

function conflictsWithTarget(opening, name, expected) {
  if (!expected) return false
  // A later spread can override a literal, and a component can supply an absent attribute.
  const attr = opening.attributes.findLast(attr => attr.name?.name === name || attr.type === 'JSXSpreadAttribute')
  if (attr?.type !== 'JSXAttribute') return false
  if (!attr.value) return expected !== 'true'
  const literal = attr.value.type === 'JSXExpressionContainer' ? attr.value.expression : attr.value
  if (literal.type === 'TemplateLiteral' && !literal.expressions.length) return literal.quasis[0].value.cooked !== expected
  return ['StringLiteral', 'NumericLiteral', 'BooleanLiteral'].includes(literal.type) && String(literal.value) !== expected
}

function readLiteralClassName(opening) {
  const attr = opening.attributes.find(item => item.type === 'JSXAttribute' && item.name?.name === 'className')
  if (!attr) return { kind: 'missing', opening }
  const lit = attr.value?.type === 'StringLiteral'
    ? attr.value
    : attr.value?.type === 'JSXExpressionContainer' && attr.value.expression?.type === 'StringLiteral'
      ? attr.value.expression : null
  return lit ? { kind: 'literal', value: lit.value, start: lit.start, end: lit.end } : { kind: 'dynamic' }
}

async function resolveRepoFile(repoRoot, filePath) {
  const root = await realpath(repoRoot)
  const target = await realpath(isAbsolute(filePath) ? filePath : resolve(root, filePath))
  const rel = relative(root, target)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw Error('Source file escapes repository')
  return { absolute: target, relative: rel.split(sep).join('/') }
}

export async function applyDirectSourceEdits(repoRoot, edits, { stateDir, bindingId, protectedDirs = [], requireFastRefreshSafe = false } = {}) {
  const root = await realpath(repoRoot).catch(() => null)
  const styling = new Map()
  const usesTailwind = dir => {
    if (!styling.has(dir)) {
      try { styling.set(dir, detectStyling(dir).directApply === 'tailwind') } catch { styling.set(dir, false) }
    }
    return styling.get(dir)
  }
  const eligibleByFile = new Map()
  const fallback = []
  const rootHasTailwind = Boolean(root && usesTailwind(root))

  for (const edit of edits) {
    const columnBase = edit.sourceColumnBase ?? edit.target?.sourceColumnBase ?? 0
    const loc = parseSourceLocation(edit.sourceLocation ?? edit.target?.sourceLocation, columnBase)
    const preProtected = loc && (defaultProtectedUiPattern.test(loc.file)
      ? 'shared-ui-primitive'
      : root ? protectedReason(root, loc.file, protectedDirs) : null)
    if (preProtected) {
      fallback.push(terminalFallback(edit, preProtected))
      continue
    }
    if (!rootHasTailwind) {
      fallback.push({ edit, reason: 'styling-not-tailwind' })
      continue
    }
    const update = tailwindUpdateForEdit(edit)
    if (!loc || !update) {
      fallback.push({ edit, reason: !loc ? 'missing-source-location' : 'unsupported-direct-property' })
      continue
    }
    if (!eligibleByFile.has(loc.file)) eligibleByFile.set(loc.file, [])
    eligibleByFile.get(loc.file).push({ edit, loc, update })
  }

  const plannedFiles = []
  const appliedEdits = []

  for (const [relativeFile, items] of eligibleByFile) {
    let resolved
    let code
    try {
      resolved = await resolveRepoFile(root, relativeFile)
      const blocked = protectedReason(root, resolved.absolute, protectedDirs)
      if (blocked) {
        for (const item of items) fallback.push(terminalFallback(item.edit, blocked))
        continue
      }
      let owner = dirname(resolved.absolute)
      while (owner !== root && !existsSync(join(owner, 'package.json'))) owner = dirname(owner)
      if (!usesTailwind(owner)) {
        for (const item of items) fallback.push({ edit: item.edit, reason: 'styling-not-tailwind' })
        continue
      }
      code = await readFile(resolved.absolute, 'utf8')
    } catch {
      const blocked = protectedReason(root, relativeFile, protectedDirs)
      for (const item of items) fallback.push(blocked ? terminalFallback(item.edit, blocked) : { edit: item.edit, reason: 'source-file-unreadable' })
      continue
    }

    let ast
    try {
      ast = parse(code, { sourceType: 'module', plugins: ['jsx', 'typescript', 'decorators-legacy', 'importAttributes'] })
    } catch {
      for (const item of items) fallback.push({ edit: item.edit, reason: 'source-parse-failed' })
      continue
    }
    if (requireFastRefreshSafe) {
      const check = checkFastRefreshSafeModule(ast)
      if (!check.safe) {
        for (const item of items) fallback.push(terminalFallback(item.edit, check.reason))
        continue
      }
    }

    const byElement = new Map()
    for (const item of items) {
      const hit = findJsxOpeningElement(ast, item.loc.line, item.loc.column)
      if (!hit) { fallback.push({ edit: item.edit, reason: 'jsx-element-not-found' }); continue }
      const { opening, inMap } = hit
      if (inMap) { fallback.push(terminalFallback(item.edit, 'inside-repeated-map')); continue }
      const target = item.edit.target
      if (conflictsWithTarget(opening, 'id', target?.id) || conflictsWithTarget(opening, 'data-slot', target?.slot) ||
          conflictsWithTarget(opening, 'data-inspector-target', target?.key)) {
        fallback.push(terminalFallback(item.edit, 'jsx-target-mismatch')); continue
      }
      const expectedTag = target?.expectedTag
      if (typeof expectedTag === 'string' && expectedTag && jsxElementName(opening.name) !== expectedTag) {
        fallback.push({ edit: item.edit, reason: 'jsx-tag-mismatch' }); continue
      }
      if (opening.attributes.some(attr => attr.type === 'JSXSpreadAttribute')) {
        fallback.push({ edit: item.edit, reason: 'uses-spread-props' }); continue
      }
      if (opening.attributes.some(attr => attr.type === 'JSXAttribute' && attr.name?.name === 'sx')) {
        fallback.push({ edit: item.edit, reason: 'jsx-sx-attribute' }); continue
      }
      const classInfo = readLiteralClassName(opening)
      if (classInfo.kind === 'dynamic') { fallback.push({ edit: item.edit, reason: 'dynamic-classname-expression' }); continue }
      const key = `${opening.start}:${opening.end}`
      if (!byElement.has(key)) byElement.set(key, { classInfo, updates: [], edits: [] })
      const group = byElement.get(key)
      group.updates.push(item.update)
      group.edits.push(item.edit)
    }

    if (!byElement.size) continue
    const magic = new MagicString(code)
    for (const { classInfo, updates, edits: groupEdits } of byElement.values()) {
      if (classInfo.kind === 'literal') {
        magic.overwrite(classInfo.start, classInfo.end, JSON.stringify(applyTailwindTokens(classInfo.value, updates)))
      } else {
        magic.appendLeft(classInfo.opening.name.end, ` className=${JSON.stringify(applyTailwindTokens('', updates))}`)
      }
      appliedEdits.push(...groupEdits)
    }
    plannedFiles.push({ resolved, nextCode: magic.toString() })
  }

  if (!plannedFiles.length) return { applied: [], fallback, snapshotId: null }

  const snapshot = await createFileSnapshot(
    stateDir, bindingId, repoRoot,
    plannedFiles.map(item => item.resolved.relative),
    {
      label: appliedEdits.length === 1 ? `Direct ${appliedEdits[0].property} edit` : `Direct ${appliedEdits.length} style edits`,
      mode: 'direct',
      editIds: appliedEdits.map(edit => edit.id),
      changes: appliedEdits.map(edit => ({
        id: edit.id,
        element: edit.target?.slot || edit.target?.id || edit.target?.tag || 'Element',
        property: edit.property,
        before: edit.before,
        requested: edit.effectSourceValue ?? edit.requested,
      })),
    },
  )

  for (const { resolved, nextCode } of plannedFiles) await writeFile(resolved.absolute, nextCode, 'utf8')

  const guard = await verifyAndGuardSnapshot(repoRoot, snapshot)
  if (!guard.ok) {
    await removeSnapshot(stateDir, bindingId, snapshot.id)
    return {
      applied: [],
      fallback: [...fallback, ...appliedEdits.map(edit => ({ edit, reason: guard.error }))],
      snapshotId: null, reverted: true, error: guard.error,
    }
  }

  await finalizeFileSnapshot(stateDir, bindingId, repoRoot, snapshot.id)
  return { applied: appliedEdits, fallback, snapshotId: snapshot.id, files: plannedFiles.map(item => item.resolved.relative) }
}
