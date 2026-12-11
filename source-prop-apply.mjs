import { createHash } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { discoverComponentCatalog } from './component-catalog.mjs'
import { resolveCatalogDef } from './source-prop-identity.mjs'
import { editJsxProp, findOpening, parseJsx, readProp } from './source-prop-jsx.mjs'
import { createFileSnapshot, finalizeFileSnapshot, removeSnapshot, verifyAndGuardSnapshot } from './source-snapshots.mjs'
import { checkFastRefreshSafeModule } from './source-direct-apply.mjs'

const PROTECTED_RE = /(?:^|\/)(?:node_modules|components\/ui|packages\/ui|lib\/ui-components|components-common)(?:\/|$)/i
const fail = reason => ({ ok: false, reason, applied: false })
const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')

const deniedProps = new Set(`
  type role name id href src action method formMethod formAction formTarget target rel autoComplete inputMode
  enterKeyHint dir lang slot as asChild className style key ref children dangerouslySetInnerHTML value defaultValue
  component contentEditable disabled checked defaultChecked open defaultOpen selected defaultSelected pressed defaultPressed
  expanded defaultExpanded indeterminate required readOnly autoFocus hidden multiple inert formNoValidate portal modal
  controlled loading isLoading pending isPending submitting error invalid isInvalid
`.trim().split(/\s+/))

export function isDeniedProp(prop) {
  return deniedProps.has(prop) || /^on[A-Z]/.test(prop) || /^(?:aria|data)-/i.test(prop)
}
const denied = isDeniedProp
const jsxTag = name => name.type === 'JSXIdentifier' ? name.name
  : name.type === 'JSXMemberExpression' ? jsxTag(name.object) + '.' + name.property.name : null

// Read-only TypeScript options for a call site the local catalog cannot verify (for example a component
// from node_modules). Only the options are read from the library; the edit still targets the app file.
async function typedDefinition(typeOptions, resolved, opening) {
  if (typeof typeOptions !== 'function') return null
  const name = jsxTag(opening.name)
  if (!name || !/^[A-Z]/.test(name)) return null
  const typed = await typeOptions({ file: resolved.absolute, line: opening.loc.start.line, column: opening.loc.start.column }).catch(() => null)
  if (!typed?.available || typed.tag !== name || !typed.options) return null
  if (!Object.keys(typed.options).length && !typed.text?.length) return null
  return { name, source: 'typescript', typescript: true, options: typed.options, text: typed.text ?? [], defaults: {} }
}

const multiline = /[\r\n\u2028\u2029]/
// Free-text props: TypeScript lists authored string-typed attributes, the local catalog lists declared ones.
const textProps = def => [...(def.text ?? []), ...(def.strings ?? [])]

function optionType(options) {
  if (!Array.isArray(options) || !options.length) return null
  if (options.every(v => typeof v === 'string')) return 'string'
  if (options.length === 2 && options.includes(true) && options.includes(false)) return 'boolean'
  return null
}

export async function resolveSafeFile(repoRoot, rawFile, protectedDirs = []) {
  if (typeof rawFile !== 'string' || !rawFile.trim()) return { error: 'invalid-file-path' }
  const normalized = rawFile.trim().replace(/\\/g, '/')
  let root, target
  try {
    root = await realpath(repoRoot)
    const candidate = isAbsolute(normalized) ? normalized : resolve(root, normalized)
    const check = relative(root, candidate)
    if (!isAbsolute(normalized) && (!check || check === '..' || check.startsWith(`..${sep}`) || isAbsolute(check))) {
      return { error: 'path-escapes-repo' }
    }
    target = await realpath(candidate)
  } catch { return { error: isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized) ? 'invalid-file-path' : 'source-file-unreadable' } }
  const rel = relative(root, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return { error: isAbsolute(normalized) ? 'invalid-file-path' : 'path-escapes-repo' }
  }
  const posixRel = rel.split(sep).join('/')
  if (PROTECTED_RE.test(posixRel) || PROTECTED_RE.test(target.split(sep).join('/'))) return { error: 'protected-ui-root' }
  for (const dir of protectedDirs) {
    if (typeof dir !== 'string' || !dir) continue
    const realDir = await realpath(isAbsolute(dir) ? dir : resolve(root, dir)).catch(() => (isAbsolute(dir) ? dir : resolve(root, dir)))
    if (target === realDir || target.startsWith(realDir + sep)) return { error: 'protected-ui-root' }
  }
  return { root, absolute: target, relative: posixRel }
}

async function analyzeCallSite(repoRoot, { file, line, column, columnBase = 1, componentName }, { protectedDirs = [], requireFastRefreshSafe = true, catalogDefs = null, typeOptions = null } = {}) {
  if (typeof componentName !== 'string' || !componentName.trim()) return { error: 'invalid-component-name' }
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 0) return { error: 'invalid-source-location' }
  if ((columnBase !== 0 && columnBase !== 1) || (columnBase === 1 && column < 1)) return { error: 'invalid-source-location' }
  const resolved = await resolveSafeFile(repoRoot, file, protectedDirs)
  if (resolved.error) return { error: resolved.error }
  let code
  try { code = await readFile(resolved.absolute, 'utf8') } catch { return { error: 'source-file-unreadable' } }
  let ast
  try { ast = parseJsx(code) } catch { return { error: 'source-parse-failed' } }
  const fileSha256 = sha256(code)
  // Guardrail: see docs/decisions/fast-refresh-safe-exports.md
  if (requireFastRefreshSafe && !checkFastRefreshSafeModule(ast).safe) return { error: 'not-fast-refresh-safe', fileSha256 }
  const targetCol = columnBase === 1 ? column - 1 : column
  const hit = findOpening(ast, node => node.loc?.start?.line === line && node.loc.start.column === targetCol)
  if (!hit) return { error: 'jsx-element-not-found', fileSha256 }
  const defs = catalogDefs ?? (await discoverComponentCatalog(resolved.root)).definitions
  const catalog = resolveCatalogDef(ast, hit.opening, resolved, defs)
  const def = catalog.def ?? await typedDefinition(typeOptions, resolved, hit.opening)
  if (hit.opening.name.type === 'JSXIdentifier' && hit.opening.name.name !== componentName && def?.name !== componentName) {
    return { error: 'component-tag-mismatch', fileSha256 }
  }
  if (def?.typescript && def.name !== componentName && hit.opening.name.type !== 'JSXIdentifier') return { error: 'component-tag-mismatch', fileSha256 }
  if (!def) return { error: catalog.error ?? 'unverified-component-options', fileSha256 }
  return { resolved, code, fileSha256, ...hit, def }
}

function literalStyleValue(node) {
  if (!node) return null
  if (node.type === 'StringLiteral') return node.value
  if (node.type === 'NumericLiteral') return node.value
  if (node.type === 'UnaryExpression' && node.operator === '-' && node.argument?.type === 'NumericLiteral') return -node.argument.value
  return null
}

const fixedDimension = value => value !== undefined && (typeof value === 'number' || (typeof value === 'string' && !/^(?:auto|inherit|initial|unset|fit-content|max-content|min-content)$|%$/.test(value.trim())))

// Reads literal top-level visual keys from sx={{...}} / style={{...}} so the Inspector can warn when
// a fixed inline style may hide a component prop (without executing code or guessing CSS specificity).
function fixedStyleOverrides(opening) {
  const found = Object.create(null)
  for (const attr of opening.attributes ?? []) {
    if (attr.type !== 'JSXAttribute' || (attr.name?.name !== 'sx' && attr.name?.name !== 'style')) continue
    const expr = attr.value?.type === 'JSXExpressionContainer' ? attr.value.expression : null
    const objects = expr?.type === 'ObjectExpression' ? [expr]
      : expr?.type === 'ArrayExpression' ? expr.elements.filter(item => item?.type === 'ObjectExpression') : []
    for (const obj of objects) {
      for (const prop of obj.properties ?? []) {
        if (prop.type !== 'ObjectProperty' || prop.computed) continue
        const key = prop.key.type === 'Identifier' ? prop.key.name : prop.key.type === 'StringLiteral' ? prop.key.value : null
        const value = literalStyleValue(prop.value)
        if (key && value !== null) found[key] = value
      }
    }
  }
  const overrides = Object.create(null)
  const fill = found.bgcolor ?? found.backgroundColor ?? found.background
  if (fill !== undefined) overrides.color = { label: 'Fixed fill', value: String(fill) }
  else if (found.color !== undefined) overrides.color = { label: 'Fixed color', value: String(found.color) }
  const hasWidth = fixedDimension(found.width), hasHeight = fixedDimension(found.height)
  const boxSize = hasWidth && hasHeight ? found.width + ' × ' + found.height : null
  const namedSize = ['height', 'minHeight', 'padding', 'p', 'px', 'py', 'fontSize']
    .map(key => fixedDimension(found[key]) ? key + ' ' + found[key] : null).find(Boolean)
  if (boxSize) {
    overrides.size = { label: 'Fixed size', value: boxSize }
    overrides.variant = { label: 'Fixed size', value: boxSize }
  } else if (namedSize) {
    overrides.size = { label: 'Fixed size', value: namedSize }
  }
  return overrides
}

export async function inspectComponentCallSite(repoRoot, request, options = {}) {
  const site = await analyzeCallSite(repoRoot, request || {}, options)
  if (site.error) return { ok: false, reason: site.error, fileSha256: site.fileSha256 ?? null }
  const { opening, inMap, fileSha256, def } = site
  const block = inMap ? 'inside-repeated-map' : opening.attributes.some(a => a.type === 'JSXSpreadAttribute') ? 'uses-spread-props' : null
  const fixedStyles = fixedStyleOverrides(opening)
  const props = Object.create(null)
  const names = new Set(Object.keys(def.options ?? {}))
  if (opening.attributes.some(a => a.name?.name === 'disabled')) names.add('disabled')
  for (const name of names) {
    const options = def.options?.[name]
    const type = optionType(options)
    const current = readProp(opening, name, type)
    const reason = block ?? current.reason ?? (denied(name) || !type ? 'unsupported-prop' : null)
    if (reason && current.authored === 'omitted') continue
    // TypeScript knows a prop's type, not its runtime default: leave it unknown so the Inspector shows Default.
    const defaultValue = def.typescript ? undefined : type === 'boolean' ? def.defaults?.[name] === true : def.defaults?.[name]
    props[name] = { authored: current.authored, value: current.value, defaultValue, options: reason ? [] : options, reason,
      ...(!reason && fixedStyles[name] ? { fixedStyle: fixedStyles[name] } : {}) }
  }
  // Only text already written at the call site as a single-line literal; omitted or dynamic text is not offered.
  for (const name of textProps(def)) {
    if (names.has(name) || denied(name) || props[name]) continue
    const current = readProp(opening, name, 'string')
    if (current.authored !== 'present' || typeof current.value !== 'string' || multiline.test(current.value)) continue
    props[name] = { authored: 'present', value: current.value, defaultValue: undefined, options: [], text: true, reason: block }
  }
  return { ok: true, fileSha256, reason: block, definition: { name: def.name, source: def.source, ...(def.typescript ? { typed: true } : {}) }, props }
}

export async function applyComponentPropEdit(repoRoot, request, {
  stateDir, bindingId, protectedDirs = [], allowedOptions, catalogDefs, typeOptions, requireFastRefreshSafe = true, requireFileHash = false,
} = {}) {
  if (!request || typeof request !== 'object') return fail('invalid-request')
  const { requested, authored, before, componentName, prop } = request
  if (typeof prop !== 'string' || denied(prop)) return fail('unsupported-prop')
  if (typeof requested !== 'boolean' && typeof requested !== 'string') return fail('invalid-prop-value')
  if (authored !== 'present' && authored !== 'omitted') return fail('invalid-authored-mode')
  if (authored === 'present' && !['string', 'boolean'].includes(typeof before)) return fail('missing-before-value')
  if (!stateDir || !bindingId) return fail('missing-snapshot-config')

  const site = await analyzeCallSite(repoRoot, request, { protectedDirs, requireFastRefreshSafe, catalogDefs, typeOptions })
  if (site.error) return fail(site.error)
  const { code, fileSha256, opening, inMap, def } = site
  if ((requireFileHash || request.fileSha256 !== undefined) && fileSha256 !== request.fileSha256) return fail('stale-file-version')
  if (inMap) return fail('inside-repeated-map')
  if (opening.attributes.some(attr => attr.type === 'JSXSpreadAttribute')) return fail('uses-spread-props')
  const options = def.options?.[prop]
  const type = optionType(options)
  if (!type && textProps(def).includes(prop)) return applyTextProp(site, request, { stateDir, bindingId, repoRoot })
  if (!type) return fail('unverified-component-options')
  const limit = Array.isArray(allowedOptions) || allowedOptions instanceof Set ? allowedOptions : allowedOptions?.[prop]
  for (const list of [options, limit, request.validOptions]) {
    if (list === null || list === undefined) continue
    if (!(list instanceof Set ? list.has(requested) : Array.isArray(list) && list.includes(requested))) return fail('invalid-prop-option')
  }
  const current = readProp(opening, prop, type)
  if (current.reason) return fail(current.reason)
  if (authored !== current.authored) return fail(authored === 'present' ? 'prop-not-found' : 'prop-already-present')
  if (authored === 'present' && before !== current.value) return fail('stale-prop-value')
  // A parsed local component's omitted boolean is false unless it declares a default. A TypeScript-only
  // definition has no known default, so a boolean is always written explicitly and never removed.
  const knownDefault = def.typescript ? undefined : type === 'boolean' ? def.defaults?.[prop] === true : def.defaults?.[prop]
  const edit = editJsxProp(code, opening, prop, current, requested, knownDefault)
  if (edit.error) return fail(edit.error)
  if (edit.nextCode === code) return { ok: true, applied: false, authored, value: requested, fileSha256 }

  const label = edit.authored === 'omitted'
    ? `Remove ${componentName} ${prop}`
    : typeof requested === 'boolean'
      ? `${requested ? 'Enable' : 'Disable'} ${componentName} ${prop}`
      : `Set ${componentName} ${prop}="${requested}"`
  return writeSnapshotted(site, edit, request, label, { stateDir, bindingId, repoRoot })
}

// A free-text edit replaces one authored single-line literal in place; "" is written explicitly, never removed.
async function applyTextProp(site, request, config) {
  const { code, fileSha256, opening } = site
  const { requested, authored, before, componentName, prop } = request
  if (authored !== 'present' || typeof before !== 'string') return fail('prop-not-found')
  if (typeof requested !== 'string' || requested.length > 500 ||
      /[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(requested) ||
      !requested.isWellFormed()) return fail('invalid-prop-value')
  const current = readProp(opening, prop, 'string')
  if (current.reason) return fail(current.reason)
  if (current.authored !== 'present' || multiline.test(current.value)) return fail('prop-not-found')
  if (before !== current.value) return fail('stale-prop-value')
  const edit = editJsxProp(code, opening, prop, current, requested, undefined)
  if (edit.error) return fail(edit.error)
  if (edit.nextCode === code) return { ok: true, applied: false, authored, value: requested, fileSha256 }
  const chars = [...requested]
  const shown = chars.length > 40 ? chars.slice(0, 39).join('') + '…' : requested
  const label = requested === '' ? `Clear ${componentName} ${prop}` : `Set ${componentName} ${prop}="${shown}"`
  return writeSnapshotted(site, edit, request, label, config)
}

async function writeSnapshotted({ resolved, code }, { nextCode, authored }, request, label, { stateDir, bindingId, repoRoot }) {
  const { requested, before, componentName, prop } = request
  const snapshot = await createFileSnapshot(stateDir, bindingId, repoRoot, [resolved.relative], {
    label,
    mode: 'direct-prop',
    changes: [{ element: componentName, property: prop, before: request.authored === 'present' ? before : '(default)', requested }],
  })
  if (snapshot.files[0].content !== code) {
    await removeSnapshot(stateDir, bindingId, snapshot.id)
    return fail('stale-file-version')
  }
  await writeFile(resolved.absolute, nextCode, 'utf8')
  const guard = await verifyAndGuardSnapshot(repoRoot, snapshot)
  if (!guard.ok) {
    await removeSnapshot(stateDir, bindingId, snapshot.id)
    return { ok: false, reason: guard.error, applied: false, reverted: true }
  }
  await finalizeFileSnapshot(stateDir, bindingId, repoRoot, snapshot.id)
  return {
    ok: true, applied: true, file: resolved.relative, snapshotId: snapshot.id,
    fileSha256: sha256(nextCode), authored, value: requested,
  }
}
