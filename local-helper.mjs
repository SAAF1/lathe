import { constants } from 'node:fs'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { access, mkdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { singleListener } from './local-listener.mjs'
import { discoverComponentCatalog } from './component-catalog.mjs'
import { auditTokenCatalog, bindingRegistrations, copyTokenPolicy, readTokenPolicy } from './token-policy.mjs'
import { completeHandoff } from './complete-handoff.mjs'
import { declaresVariable, journalTarget, textStyleProperties, validRoute, variableName } from './journal-values.mjs'
import { completedEditIds } from './journal-edits.mjs'
import { journalValidators } from './journal-records.mjs'
import { applyJournalOperation, journalSnapshot, requireRevision } from './journal-operations.mjs'
import { buildSourceHandoff } from './source-handoff.mjs'
import { createSourceApplyManager, undoSnapshotWithAiFallback } from './source-apply-worker.mjs'
import { applyComponentPropEdit, inspectComponentCallSite } from './source-prop-apply.mjs'
import { createSourceLocator } from './source-locate.mjs'
import { createPropTypesRegistry } from './source-prop-types.mjs'
import { listSnapshots } from './source-snapshots.mjs'
import { addVisualEvidence, maxEvidenceLength, removeVisualEvidence, saveVisualEvidence } from './visual-evidence.mjs'

const exec = promisify(execFile)
const stateArgument = process.argv[2]
const root = stateArgument && resolve(stateArgument)
const helperPort = Number(process.env.INSPECTOR_HELPER_PORT || 5188)
const [mode, ...args] = process.argv.slice(3)
// CLI failures include top-level await rejections and server listen errors.
process.once('uncaughtException', error => {
  const message = error.code === 'EADDRINUSE' ? 'Helper port ' + helperPort + ' is already in use. Set INSPECTOR_HELPER_PORT to a free port.'
    : error.code === 'ENOENT' && error.path ? 'File or directory not found: ' + error.path
    : error.message
  console.error(message.replace(/[\r\n]+/g, ' '))
  process.exit(1)
})
const catalogKinds = new Map([
  ['register-colors', 'colors'],
  ['register-spacing', 'spacing'],
  ['register-font-families', 'font-families'],
  ['register-text-styles', 'text-styles'],
])
if (!root || (!['bind', 'status', 'handoff', 'token-policy', 'proposal-readiness', 'complete', 'serve', 'register-button-size', 'copy-registrations', 'visual-evidence'].includes(mode) && !catalogKinds.has(mode))) {
  throw Error('Usage: local-helper.mjs <state-dir> bind <port> <app-dir> [--repo <repo-root>] | register-colors/register-spacing/register-font-families/register-text-styles <port> <relative.css> <name>... | register-button-size <port> <target-key> <relative-source> | copy-registrations <original-port> <proposal-port> | status | token-policy <port> [verdicts.json] | handoff <port> | complete <port> <report.json> | visual-evidence <port> on|off | serve')
}
if (!['handoff', 'proposal-readiness', 'complete'].includes(mode)) await mkdir(root, { recursive: true, mode: 0o700 })
const configPath = join(root, 'bindings.json')
const keyPath = join(root, 'pairing-key')
const read = async (file, fallback) => readFile(file, 'utf8').then(JSON.parse).catch(error => {
  if (error.code === 'ENOENT') return fallback
  throw error
})
async function atomic(file, value) {
  const temp = file + '.' + randomUUID() + '.tmp'
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  await rename(temp, file)
}
function printJson(value) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(value, null, 2) + '\n', error => error ? reject(error) : resolve())
  })
}
function originFor(port) {
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535 || port === '5188') {
    throw Error('Expected a local development port')
  }
  return 'http://127.0.0.1:' + port
}
function canonicalOrigin(origin) {
  if (typeof origin !== 'string') return null
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname) || !parsed.port) return null
    return originFor(parsed.port)
  } catch { return null }
}
function isInside(root, path) {
  const child = relative(root, path)
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

async function readableRoot(binding) {
  const repoRoot = binding.repoRoot ?? binding.source
  if (await realpath(repoRoot) !== repoRoot || await realpath(binding.source) !== binding.source ||
      !isInside(repoRoot, binding.source) || !(await stat(binding.source)).isDirectory()) {
    throw Error('Expected repo root to be an ancestor of the connected app directory')
  }
  return repoRoot
}

async function verify(binding) {
  const repoRoot = await readableRoot(binding)
  const port = new URL(binding.origin).port
  const { pid, cwd } = await singleListener(port)
  if (cwd !== binding.source && cwd !== repoRoot) throw Error('This port is serving a different working copy')
  if (cwd !== binding.source && cwd === repoRoot) {
    const cmd = (await exec('/bin/ps', ['-p', pid, '-o', 'command='], { timeout: 1500 })
      .catch(() => ({ stdout: '' }))).stdout.trim()
    if (!cmd) throw Error('Could not verify monorepo server command for this port')
    if (binding.listenerCommand && binding.listenerCommand !== cmd) {
      throw Error('This port is serving a different working copy')
    }
    return cmd
  }
  return null
}
if (mode === 'bind') {
  const [port, path, ...rest] = args
  let repo, allowAi, replace = false
  const protectedDirs = []
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i]
    if (flag === '--repo' && rest[i + 1]) repo = rest[++i]
    else if (flag === '--protected' && rest[i + 1]) protectedDirs.push(rest[++i])
    else if (flag === '--replace') replace = true
    else if (flag === '--no-ai') allowAi = false
    else if (flag === '--allow-ai') allowAi = true
    else throw Error('Expected bind <port> <app-dir> [--repo <repo-root>] [--replace] [--no-ai]')
  }
  if (!port || !path) throw Error('Expected bind <port> <app-dir> [--repo <repo-root>] [--replace] [--no-ai]')
  const origin = originFor(port)
  const source = await realpath(path)
  const bindings = await read(configPath, {})
  const existing = bindings[origin]
  if (existing && existing.source !== source && !replace) {
    throw Error('This port is already paired to a different working copy')
  }
  const replacing = Boolean(existing && replace)
  const binding = (!existing || replacing) ? { id: randomUUID(), origin, source } : existing
  if (repo) binding.repoRoot = await realpath(repo)
  if (allowAi !== undefined) binding.allowAiFallback = allowAi
  if (protectedDirs.length) binding.protectedDirs = await Promise.all(protectedDirs.map(dir => realpath(dir)))
  const listenerCommand = await verify(binding)
  if (listenerCommand) binding.listenerCommand = listenerCommand
  bindings[origin] = binding
  await atomic(configPath, bindings)
  console.log(JSON.stringify(binding))
  process.exit(0)
}

const catalogPath = (binding, kind) => join(root, binding.id + '-' + kind + '.json')
async function verifyCatalog(binding, catalog, kind) {
  const { source, names } = catalog
  if (typeof source !== 'string' || !source.endsWith('.css') || source.length > 400 || isAbsolute(source) ||
      !Array.isArray(names) || (kind !== 'text-styles' && !names.length) || names.length > 100 ||
      names.some(name => typeof name !== 'string' || !variableName.test(name))) {
    throw Error('Expected one relative CSS source and a list of CSS variable names')
  }
  const file = await realpath(resolve(binding.source, source))
  const child = relative(binding.source, file)
  if (!child || !isInside(await readableRoot(binding), file)) {
    throw Error('Variable source must be inside the connected working copy')
  }
  const info = await stat(file)
  if (!info.isFile() || info.size > 1024 * 1024) throw Error('Expected a CSS file under 1 MB')
  const css = (await readFile(file, 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '')
  const declarations = kind === 'text-styles'
    ? names.flatMap(name => textStyleProperties.map(property => name + '-' + property))
    : names
  for (const name of declarations) {
    if (!declaresVariable(css, name)) throw Error('Variable source does not declare ' + name)
  }
  return { source: child, names: [...new Set(names)], file, css }
}

async function readCatalog(binding, kind = 'colors') {
  const catalog = await read(catalogPath(binding, kind), null)
  return catalog && verifyCatalog(binding, catalog, kind)
}

async function tokenPolicy(binding, patch) {
  return readTokenPolicy(root, binding, await bindingRegistrations(binding, readCatalog), patch)
}

async function verifyPublishedDefinitions(binding, edits, projectStyles = []) {
  for (const [kind, property, command] of [
    ['colors', 'pendingColor', 'register-colors'],
    ['text-styles', 'pendingTextStyle', 'register-text-styles'],
  ]) {
    const definitions = edits.flatMap(edit => edit[property] ? [edit[property]] : [])
    if (property === 'pendingTextStyle' && projectStyles.length) {
      const references = new Set(edits.map(edit => edit.pendingTextStyleName))
      definitions.push(...projectStyles.filter(style => references.has(style.name)))
    }
    if (!definitions.length) continue
    const catalog = await readCatalog(binding, kind)
    for (const { name, source } of definitions) {
      if (catalog?.source !== source || !catalog.names.includes(name)) {
        throw Error('Add ' + name + ' to the registered ' + kind + ' catalog with ' + command +
          ' before completing this handoff. Keep the previously registered names.')
      }
    }
  }
}

if (catalogKinds.has(mode)) {
  const [port, source, ...names] = args
  const origin = originFor(port)
  const bindings = await read(configPath, {})
  const binding = bindings[origin]
  if (!binding) throw Error('No saved project connection for this origin')
  await verify(binding)
  const kind = catalogKinds.get(mode)
  const { source: verifiedSource, names: verifiedNames } = await verifyCatalog(binding, { source, names }, kind)
  const catalog = { source: verifiedSource, names: verifiedNames }
  await atomic(catalogPath(binding, kind), catalog)
  console.log(JSON.stringify(catalog))
  process.exit(0)
}

const buttonSizePath = binding => join(root, binding.id + '-button-size.json')

async function verifiedButtonSize(binding, key, source) {
  if (typeof key !== 'string' || !/^[a-zA-Z0-9:_-]{1,120}$/.test(key) ||
      typeof source !== 'string' || source.length > 400 || isAbsolute(source) || !/\.[jt]sx$/.test(source)) {
    throw Error('Expected a stable Button key and one relative JSX or TSX source')
  }
  const file = await realpath(resolve(binding.source, source))
  const child = relative(binding.source, file)
  if (!child || child === '..' || child.startsWith('..' + sep) || isAbsolute(child) || !(await stat(file)).isFile()) {
    throw Error('Button source must be a file inside the connected working copy')
  }
  return { key, source: child }
}

async function readButtonSize(binding) {
  const registration = await read(buttonSizePath(binding), null)
  return registration && verifiedButtonSize(binding, registration.key, registration.source)
}

// Seed an isolated proposal with the original project's explicit design controls.
if (mode === 'copy-registrations') {
  const bindings = await read(configPath, {})
  const [original, proposal] = args.map(port => bindings[originFor(port)])
  if (!original || !proposal || original.id === proposal.id || args.length !== 2) throw Error('Expected two distinct bound apps')
  await Promise.all([verify(original), verify(proposal)])
  const skipped = []
  for (const kind of [...catalogKinds.values(), 'button-size']) {
    const path = binding => kind === 'button-size' ? buttonSizePath(binding) : catalogPath(binding, kind)
    const registration = await read(path(original), null)
    if (!registration || await read(path(proposal), null)) continue
    try {
      if (kind === 'button-size') await verifiedButtonSize(proposal, registration.key, registration.source)
      else await verifyCatalog(proposal, registration, kind)
    } catch (error) {
      skipped.push({ kind, reason: error.message })
      continue
    }
    await atomic(path(proposal), registration)
  }
  await copyTokenPolicy(root, original, proposal)
  await printJson({ skipped })
  process.exit(0)
}

if (mode === 'register-button-size') {
  const [port, key, source] = args
  const bindings = await read(configPath, {})
  const binding = bindings[originFor(port)]
  if (!binding) throw Error('No saved project connection for this origin')
  await verify(binding)
  const registration = await verifiedButtonSize(binding, key, source)
  await atomic(buttonSizePath(binding), registration)
  console.log(JSON.stringify(registration))
  process.exit(0)
}

if (mode === 'visual-evidence') {
  const [port, state] = args
  if (!['on', 'off'].includes(state) || args.length !== 2) throw Error('Expected a port and on or off')
  const origin = originFor(port)
  const bindings = await read(configPath, {})
  const binding = bindings[origin]
  if (!binding) throw Error('No saved project connection for this origin')
  binding.visualEvidence = state === 'on'
  await atomic(configPath, bindings)
  console.log('Visual evidence ' + state + ' for ' + origin)
  process.exit(0)
}

if (mode === 'status') {
  const bindings = await read(configPath, {})
  for (const binding of Object.values(bindings)) {
    const file = join(root, binding.id + '-changes.json')
    const journal = await read(file, null)
    const connection = await verify(binding).then(() => 'verified', error => error.message)
    console.log(JSON.stringify({ ...binding, connection, journal: file, revision: journal?.revision ?? 0 }))
  }
  process.exit(0)
}

if (mode === 'handoff' || mode === 'proposal-readiness') {
  const origin = originFor(args[0])
  const bindings = await read(configPath, {})
  const binding = bindings[origin]
  if (!binding) throw Error('No saved project connection for this origin')
  // A retained proposal can be closed. Its saved journal still belongs to the
  // original binding, independent of which process now owns the old port.
  if (mode === 'handoff') await verify(binding)
  else if (binding.id !== args[1] || binding.source !== await realpath(args[2])) throw Error('This journal belongs to a different proposal.')
  const file = join(root, binding.id + '-changes.json')
  const journal = await read(file, { version: 2, revision: 0, binding, edits: [] })
  assertJournalBinding(journal, binding)
  if (journal.version !== 2) throw Error('Open Inspector to migrate this journal before exporting a handoff')
  const handoff = buildSourceHandoff(binding, journal)
  if (journal.textStyleDefinitions?.length) {
    const catalog = await readCatalog(binding, 'text-styles')
    const pending = journal.textStyleDefinitions.filter(style =>
      catalog?.source !== style.source || !catalog.names.includes(style.name))
    if (pending.length) {
      handoff.textStyleDefinitions = pending
      handoff.instructions = [...handoff.instructions,
        'Publish textStyleDefinitions as reusable styles in their recorded source and register their names. Create no element bindings unless an operation calls for one.']
    }
  }
  if (mode === 'proposal-readiness') {
    await printJson({ revision: journal.revision, pending: handoff.operations.length + (handoff.textStyleDefinitions?.length || 0) })
    process.exit(0)
  }
  handoff.tokenPolicy = await tokenPolicy(binding)
  await addVisualEvidence(root, binding, handoff)
  await printJson(handoff)
  process.exit(0)
}

if (mode === 'complete' || mode === 'token-policy') {
  const [port, reportPath] = args
  if (mode === 'token-policy' && args.length === 1) {
    const binding = (await read(configPath, {}))[originFor(port)]
    if (!binding) throw Error('No saved project connection for this origin')
    await verify(binding)
    await printJson(await tokenPolicy(binding))
    process.exit(0)
  }
  if (args.length !== 2) throw Error('Expected a port and JSON file path')
  const origin = originFor(port)
  const report = await readFile(reportPath, 'utf8').then(JSON.parse)
  const pairingKey = (await readFile(keyPath, 'utf8')).trim()
  const response = await fetch('http://127.0.0.1:' + helperPort + '/inspector', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + pairingKey },
    body: JSON.stringify(mode === 'complete' ? { type: 'complete', origin, expectedRevision: report?.revision, report }
      : { type: 'setTokenVerdicts', origin, patch: report }),
    signal: AbortSignal.timeout(10_000),
  })
  const result = await response.json()
  if (!response.ok) {
    throw Error(result.code === 'STALE_JOURNAL'
      ? 'This handoff is stale. Export a fresh handoff and recheck the verified operations.' : result.error)
  }
  await printJson(result.value)
  process.exit(0)
}

try { await writeFile(keyPath, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }) }
catch (error) { if (error.code !== 'EEXIST') throw error }
const key = (await readFile(keyPath, 'utf8')).trim()
let tail = Promise.resolve()
const maxRequestLength = 64_000
const maxEvidenceRequestLength = maxEvidenceLength + 4096
function journalRoute(route) {
  // Keep routes with different query values isolated without saving the values.
  // A hash router can have its own query as well as the document query.
  const hashIndex = route.indexOf('#')
  const parts = hashIndex < 0 ? [route] : [route.slice(0, hashIndex), route.slice(hashIndex + 1)]
  return parts.map(part => {
    const index = part.indexOf('?')
    if (index < 0) return part
    const digest = createHmac('sha256', key).update(part.slice(index + 1)).digest('hex')
    return part.slice(0, index) + '?~' + digest
  }).join('#')
}
function assertJournalBinding(journal, binding) {
  if (journal.binding?.id !== binding.id || journal.binding.source !== binding.source ||
      journal.binding.origin !== binding.origin) throw Error('Journal binding mismatch')
}
function migrateJournal(journal) {
  journal.edits = journal.edits.filter(edit => !edit.undone).map(edit => {
    const target = journalTarget(edit.target)
    if (!target.key && target.id && edit.target.text) {
      target.textFingerprint = createHash('sha256').update(edit.target.text).digest('hex')
    }
    return { ...edit, route: journalRoute(edit.route), target }
  })
  journal.version = 2
  journal.revision++
}
const validators = journalValidators(journalRoute)

// Catalogs are independent source reads. Requests arriving during the same
// listener check can share its result; later reads and all writes verify anew.
const startupCatalogs = new Set(['colorCatalog', 'fontFamilyCatalog', 'spacingCatalog', 'textStyleCatalog', 'variablesCatalog', 'applyStatus'])
// Source lookups and prop-option reads only read the bound app's bundles and files. They run beside the write
// queue so a slow lookup or a cold TypeScript program never delays a save or Undo, and every queued request
// that can write drops the bundle caches. Writes re-verify the call site and its options themselves.
const readOnlyRequests = new Set([...startupCatalogs, 'locateSource', 'inspectComponentCallSite'])
const nonWritingRequests = new Set([...readOnlyRequests, 'ping', 'load', 'check', 'tokenPolicy'])
const sourceLocator = createSourceLocator()
// The target repo's TypeScript runs only in a separate worker process per bound project, never in this one.
const propTypes = createPropTypesRegistry()
process.once('exit', () => propTypes.disposeAll())
const pendingVerifications = new Map()
async function retireJournalEdits(binding, appliedIds) {
  if (!appliedIds.length) return
  const file = join(root, binding.id + '-changes.json')
  const journal = await read(file, { version: 2, revision: 0, binding, edits: [] })
  const retired = completedEditIds(journal.edits, appliedIds)
  if (!retired.length) return
  const retiredSet = new Set(retired)
  journal.edits = journal.edits.filter(edit => !retiredSet.has(edit.id))
  journal.revision++
  await atomic(file, journal)
  await removeVisualEvidence(root, binding, retired).catch(() => {})
}
const helperNoAi = args.includes('--no-ai') || process.env.INSPECTOR_NO_AI === '1'
const helperManualSave = args.includes('--manual-save') || process.env.INSPECTOR_MANUAL_SAVE === '1'
const sourceApply = createSourceApplyManager({
  stateDir: root,
  allowAiFallback: helperNoAi ? false : undefined,
  async onApplied(binding, appliedIds, { mode } = {}) {
    sourceLocator.invalidate()
    if (!appliedIds.length) return
    if (mode === 'direct') {
      await retireJournalEdits(binding, appliedIds)
      return
    }
    const run = tail.then(() => retireJournalEdits(binding, appliedIds))
    tail = run.catch(() => {})
    await run
  },
})
function verifyRead(binding) {
  const key = JSON.stringify([binding.origin, binding.id, binding.source, binding.repoRoot])
  if (!pendingVerifications.has(key)) {
    pendingVerifications.set(key, verify(binding).finally(() => pendingVerifications.delete(key)))
  }
  return pendingVerifications.get(key)
}

async function handle(message) {
  if (message.type === 'ping') return true
  const bindings = await read(configPath, {})
  const lookupOrigin = Object.hasOwn(bindings, message.origin) ? message.origin : canonicalOrigin(message.origin)
  const binding = lookupOrigin && Object.hasOwn(bindings, lookupOrigin) ? bindings[lookupOrigin] : null
  if (!binding) throw Error('No saved project connection for this origin')
  if (message.expectedBindingId && message.expectedBindingId !== binding.id) throw Error('Canvas helper binding changed')
  if (readOnlyRequests.has(message.type) || message.type === 'load') await verifyRead(binding)
  else await verify(binding)
  if (message.type === 'locateSource') return sourceLocator.locate(binding, message.request)
  if (message.type === 'tokenPolicy') return tokenPolicy(binding)
  if (message.type === 'setTokenVerdicts') {
    if (!message.patch) throw Error('Expected a token verdict update')
    return tokenPolicy(binding, message.patch)
  }
  if (message.type === 'variablesCatalog') {
    const registrations = await bindingRegistrations(binding, readCatalog)
    const policy = await readTokenPolicy(root, binding, registrations)
    return auditTokenCatalog({ ...registrations, componentCatalog: await discoverComponentCatalog(binding.source) }, policy)
  }
  if (message.type === 'colorCatalog') {
    const catalog = await readCatalog(binding)
    if (!catalog) return null
    const { source, names, file } = catalog
    const canCreate = isInside(binding.source, file) && await access(file, constants.W_OK).then(() => true, () => false)
    return { source, names, canCreate }
  }
  if (message.type === 'fontFamilyCatalog') {
    const catalog = await readCatalog(binding, 'font-families')
    if (!catalog) return []
    return catalog.names.map(name => {
      // An inlined theme token may disappear from the served CSS. Only use
      // its source fallback when all declarations agree on the same value.
      const declaration = new RegExp('(?:^|[;{])\\s*' + name + '\\s*:\\s*([^;{}]+)', 'g')
      const values = new Set(Array.from(catalog.css.matchAll(declaration), match => match[1].trim()))
      return { name, fallback: values.size === 1 ? [...values][0] : null }
    })
  }
  if (message.type === 'spacingCatalog') {
    const catalog = await readCatalog(binding, 'spacing')
    return catalog && { source: catalog.source, names: catalog.names }
  }
  if (message.type === 'textStyleCatalog') {
    const catalog = await readCatalog(binding, 'text-styles')
    if (!catalog) return null
    const canCreate = isInside(binding.source, catalog.file) && await access(catalog.file, constants.W_OK).then(() => true, () => false)
    return { source: catalog.source, names: catalog.names, canCreate, canCreateDefinition: canCreate }
  }
  if (message.type === 'check') return { id: binding.id, visualEvidence: binding.visualEvidence === true }
  if (message.type === 'applyStatus') {
    const aiAllowed = !helperNoAi && binding.allowAiFallback !== false
    return { ...sourceApply.getStatus(binding.id), supported: Boolean(binding.source),
      autoSave: !helperManualSave, allowAiFallback: aiAllowed, snapshots: await listSnapshots(root, binding.id) }
  }
  if (message.type === 'inspectComponentCallSite') {
    const catalog = await discoverComponentCatalog(binding.source)
    return inspectComponentCallSite(binding.source, message.request, {
      protectedDirs: binding.protectedDirs ?? [],
      catalogDefs: catalog.definitions,
      typeOptions: propTypes.optionsFor(binding),
    })
  }
  if (message.type === 'undoSourceSnapshot') {
    if (sourceApply.getStatus(binding.id)?.status === 'applying') {
      throw Error('A background source apply is already running for this project')
    }
    const result = await undoSnapshotWithAiFallback(root, binding.id, binding.source, message.snapshotId)
    return { ...result, snapshots: await listSnapshots(root, binding.id) }
  }
  if (message.type === 'applyComponentProp') {
    if (sourceApply.getStatus(binding.id)?.status === 'applying') {
      throw Error('A background source apply is already running for this project')
    }
    const catalog = await discoverComponentCatalog(binding.source)
    const result = await applyComponentPropEdit(binding.source, message.request, {
      stateDir: root, bindingId: binding.id, protectedDirs: binding.protectedDirs ?? [],
      requireFileHash: true, catalogDefs: catalog.definitions, typeOptions: propTypes.optionsFor(binding),
    })
    return { ...result, snapshots: await listSnapshots(root, binding.id) }
  }
  const file = join(root, binding.id + '-changes.json')
  const journal = await read(file, { version: 2, revision: 0, binding, edits: [] })
  assertJournalBinding(journal, binding)
  if (journal.version === 1) {
    migrateJournal(journal)
    await atomic(file, journal)
  }
  if (journal.version !== 2) throw Error('Unknown journal version')
  if (message.type === 'applyToSource') {
    const filter = Array.isArray(message.editIds) && message.editIds.length ? new Set(message.editIds) : null
    const selected = filter && new Set(journal.edits.filter(edit => filter.has(edit.id) || filter.has(edit.group))
      .map(edit => edit.group ?? edit.id))
    const pending = journal.edits.filter(edit => !edit.undone && (!selected || selected.has(edit.group ?? edit.id)))
    const aiOpt = helperNoAi || binding.allowAiFallback === false || message.allowAiFallback === false ? false : undefined
    const job = await sourceApply.startApply(binding, pending, { allowAiFallback: aiOpt })
    const updated = await read(file, journal)
    return { ...job, revision: updated.revision, snapshots: await listSnapshots(root, binding.id) }
  }
  if (message.type === 'load') {
    return journalSnapshot(message, journal, journalRoute, await readButtonSize(binding).catch(() => null))
  }
  if (message.type === 'saveEvidence') {
    if (!validRoute(message.route)) return false
    return saveVisualEvidence(root, binding, journal, message.id, journalRoute(message.route), message.image)
  }
  requireRevision(message, journal)
  if (message.type === 'complete') {
    const originalEdits = journal.edits
    const { completed, retired } = completeHandoff(binding, journal, message.report, new Date().toISOString())
    const retiredIds = new Set(retired)
    await verifyPublishedDefinitions(binding, originalEdits.filter(edit => retiredIds.has(edit.id)), journal.textStyleDefinitions)
    journal.revision++
    await atomic(file, journal)
    const imageCleanupFailed = await removeVisualEvidence(root, binding, retired)
    return { revision: journal.revision, completed, imageCleanupFailed, reloadInspector: true }
  }
  const { changed, removed, value } = await applyJournalOperation(message, journal, { validators, journalRoute,
    readCatalog: kind => readCatalog(binding, kind), readButtonSize: () => readButtonSize(binding) })
  if (!changed) return { file, ...value }
  await atomic(file, journal)
  if (removed.length) await removeVisualEvidence(root, binding, removed.map(edit => edit.id))
  return { file, ...value,
    ...(binding.visualEvidence === true && ['save', 'saveTextStyle', 'saveSharedPadding', 'savePairedPadding', 'saveCornerRadii', 'saveFlexLayout', 'saveGap', 'saveStroke'].includes(message.type) ? { visualEvidence: true } : {}),
  }
}
let helperHost
const server = createServer(async (req, res) => {
  const authorization = Buffer.from(req.headers.authorization ?? '')
  const expected = Buffer.from('Bearer ' + key)
  const reply = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)) }
  if (req.method !== 'POST' || req.url !== '/inspector' || req.headers.host !== helperHost ||
      authorization.length !== expected.length || !timingSafeEqual(authorization, expected)) {
    reply(403, { error: 'Pairing required' })
    return
  }
  try {
    let body = ''
    for await (const chunk of req) {
      body += chunk
      if (body.length > maxEvidenceRequestLength) throw Error('Request too large')
    }
    const message = JSON.parse(body)
    if (body.length > maxRequestLength && message?.type !== 'saveEvidence') throw Error('Request too large')
    if (readOnlyRequests.has(message.type)) {
      reply(200, { value: await handle(message) })
      return
    }
    const task = tail.then(() => handle(message))
      .finally(() => { if (!nonWritingRequests.has(message.type)) sourceLocator.invalidate() })
    tail = task.catch(() => {})
    reply(200, { value: await task })
  } catch (error) { reply(409, { error: error.message, code: error.code ?? 'WRITE_REJECTED' }) }
})
server.listen(helperPort, '127.0.0.1', () => {
  const port = server.address().port
  helperHost = '127.0.0.1:' + port
  console.log('Local inspector helper listening on ' + helperHost)
  process.send?.({ port })
})
