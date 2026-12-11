// Read-only TypeScript prop-schema worker. source-prop-types.mjs forks it once per bound project so the
// target repo's own `typescript` package and its program never share a process with the helper's pairing
// key or source writes. It answers one question: which string-literal unions and booleans does the real
// JSX call site at (file, line, column) accept, and which of its authored string literals are free text?
// It never writes files.
// Usage: node source-prop-types-worker.mjs <app-root> <repo-ceiling>
import { statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

const [appRoot, ceiling = appRoot] = process.argv.slice(2)
const maxOptions = 24
const maxOptionLength = 60
const configRefreshMs = 5000
// React's own HTML/DOM/ARIA attribute typings and TypeScript's lib files never describe a design prop.
const builtinTypings = /[\\/]node_modules[\\/](?:@types[\\/]react(?:-dom)?|typescript[\\/]lib)[\\/]/
const vendorFile = /[\\/]node_modules[\\/]/
const services = new Map()
let ts
let unavailable

const failure = reason => Object.assign(Error(reason), { reason })
const inside = (root, path) => {
  const child = relative(root, path)
  return child === '' || (child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child))
}
const mtime = file => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? -1

function findInstalledTypeScript() {
  for (let dir = appRoot; inside(ceiling, dir); dir = dirname(dir)) {
    const pkg = join(dir, 'node_modules', 'typescript', 'package.json')
    if (mtime(pkg) >= 0) return pkg
    if (dir === dirname(dir)) break
  }
  return null
}

function loadTypeScript() {
  if (ts || unavailable) return
  const installed = findInstalledTypeScript()
  if (!installed) {
    unavailable = 'typescript-not-installed'
    return
  }
  try { ts = createRequire(installed)('./') } catch {
    unavailable = 'typescript-not-installed'
    return
  }
  // Contextual JSX attribute types and the language-service API used here are stable from 4.7 on.
  const [major, minor] = String(ts?.version ?? '').split('.').map(Number)
  if (!(major > 4 || (major === 4 && minor >= 7)) || typeof ts.createLanguageService !== 'function') {
    unavailable = 'typescript-unsupported'
    ts = null
  }
}

function parseConfig(configPath) {
  const read = ts.readConfigFile(configPath, ts.sys.readFile)
  if (read.error) throw failure('tsconfig-unreadable')
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath), undefined, configPath)
  const references = (parsed.projectReferences ?? []).map(ref => {
    const raw = ref.path
    const candidate = statSync(raw, { throwIfNoEntry: false })?.isDirectory() ? join(raw, 'tsconfig.json') : raw
    return mtime(candidate) >= 0 && inside(ceiling, candidate) ? candidate : null
  }).filter(Boolean)
  return { options: { ...parsed.options, noEmit: true }, fileNames: parsed.fileNames, references }
}

// Find the nearest tsconfig.json (following project references such as create-vite's
// tsconfig.json -> tsconfig.app.json) that actually includes `file`, never above `ceiling`.
function configCovering(file) {
  const seen = new Set()
  const queue = []
  for (let dir = dirname(file); inside(ceiling, dir); dir = dirname(dir)) {
    const candidate = join(dir, 'tsconfig.json')
    if (mtime(candidate) >= 0) queue.push(candidate)
    if (dir === dirname(dir)) break
  }
  while (queue.length && seen.size < 16) {
    const candidate = queue.shift()
    if (seen.has(candidate)) continue
    seen.add(candidate)
    let entry
    try { entry = project(candidate) } catch { continue }
    if (entry.names.has(file)) return { configPath: candidate, entry }
    for (const ref of entry.references) if (!seen.has(ref)) queue.push(ref)
  }
  return null
}

// One language service per tsconfig. Script versions follow file mtimes outside node_modules, so a source
// edit re-checks only what changed while declaration files and module augmentations stay cached.
function project(configPath) {
  const version = mtime(configPath)
  let entry = services.get(configPath)
  if (entry && entry.version === version) {
    if (Date.now() - entry.parsedAt > configRefreshMs) {
      const refreshed = parseConfig(configPath)
      entry.fileNames = refreshed.fileNames
      entry.names = new Set(refreshed.fileNames)
      entry.references = refreshed.references
      entry.parsedAt = Date.now()
    }
    return entry
  }
  entry?.service.dispose()
  const { options, fileNames, references } = parseConfig(configPath)
  entry = { version, fileNames, names: new Set(fileNames), references, parsedAt: Date.now() }
  const host = {
    getScriptFileNames: () => entry.fileNames,
    getScriptVersion: file => vendorFile.test(file) ? '0' : String(mtime(file)),
    getScriptSnapshot: file => {
      const text = ts.sys.readFile(file)
      return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text)
    },
    getCurrentDirectory: () => dirname(configPath),
    getCompilationSettings: () => options,
    getDefaultLibFileName: settings => ts.getDefaultLibFilePath(settings),
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
  }
  entry.service = ts.createLanguageService(host, ts.createDocumentRegistry())
  services.set(configPath, entry)
  return entry
}

function openingAt(sourceFile, position) {
  let hit = null
  const visit = node => {
    if (hit || node.pos > position || node.end <= position) return
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.getStart(sourceFile) === position) {
      hit = node
      return
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(sourceFile, visit)
  return hit
}

function attributesType(checker, opening) {
  const contextual = checker.getContextualType(opening.attributes)
  if (contextual && !contextual.isUnion()) return contextual
  // Several overloads can leave a union contextual type; the resolved signature names the chosen props.
  const parameter = checker.getResolvedSignature(opening)?.parameters?.[0]
  return parameter ? checker.getTypeOfSymbolAtLocation(parameter, opening) : contextual
}

function describe(checker, symbol, opening) {
  const type = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(symbol, opening))
  const parts = type.isUnion() ? type.types : [type]
  if (type.flags & ts.TypeFlags.Boolean || (parts.length === 2 && parts.every(part => part.flags & ts.TypeFlags.BooleanLiteral))) {
    return { kind: 'boolean', options: [true, false] }
  }
  if (parts.length >= 2 && parts.length <= maxOptions &&
      parts.every(part => part.isStringLiteral() && !(part.flags & ts.TypeFlags.EnumLiteral) && part.value && part.value.length <= maxOptionLength)) {
    return { kind: 'enum', options: parts.map(part => part.value) }
  }
  return null
}

const builtin = (program, symbol) => {
  const sources = (symbol.declarations ?? []).map(declaration => declaration.getSourceFile())
  return !sources.length || sources.every(source => program.isSourceFileDefaultLibrary(source) || builtinTypings.test(source.fileName))
}

// Authored single-line string literals (prop="..." or prop={"..."}) whose declared type admits plain `string`
// (string or ReactNode, never any, a literal union or `string & {}`). The Inspector only offers them when the
// page visibly shows the value.
function authoredText(program, checker, type, opening) {
  const text = []
  for (const attribute of opening.attributes.properties) {
    if (!ts.isJsxAttribute(attribute) || !ts.isIdentifier(attribute.name)) continue
    const init = attribute.initializer
    const literal = init && ts.isJsxExpression(init) ? init.expression : init
    if (!literal || !ts.isStringLiteral(literal) || /[\r\n\u2028\u2029]/.test(literal.text)) continue
    const symbol = type.getProperty(attribute.name.text)
    if (!symbol || builtin(program, symbol)) continue
    const declared = checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(symbol, opening))
    const parts = declared.isUnion() ? declared.types : [declared]
    if (parts.some(part => (part.flags & ts.TypeFlags.String) !== 0)) text.push(symbol.getName())
  }
  return text
}

function query({ file, line, column }) {
  loadTypeScript()
  if (unavailable) return { available: false, reason: unavailable }
  if (typeof file !== 'string' || !isAbsolute(file) || !inside(ceiling, file) || vendorFile.test(file)) return { available: false, reason: 'invalid-file-path' }
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(column) || column < 0) return { available: false, reason: 'invalid-source-location' }
  const resolved = configCovering(file)
  if (!resolved) return { available: false, reason: 'no-tsconfig' }
  const { configPath, entry } = resolved
  const program = entry.service.getProgram()
  const sourceFile = program?.getSourceFile(file)
  if (!sourceFile) return { available: false, reason: 'file-not-in-program' }
  if (line > sourceFile.getLineStarts().length) return { available: false, reason: 'jsx-element-not-found' }
  let position
  try { position = sourceFile.getPositionOfLineAndCharacter(line - 1, column) } catch { return { available: false, reason: 'jsx-element-not-found' } }
  const opening = openingAt(sourceFile, position)
  if (!opening) return { available: false, reason: 'jsx-element-not-found' }
  const checker = program.getTypeChecker()
  const type = attributesType(checker, opening)
  if (!type) return { available: false, reason: 'no-props-type' }
  const props = []
  for (const symbol of type.getProperties()) {
    if (builtin(program, symbol)) continue
    const described = describe(checker, symbol, opening)
    if (described) props.push({ name: symbol.getName(), ...described })
  }
  return { available: true, tag: opening.tagName.getText(sourceFile), config: relative(ceiling, configPath).split(sep).join('/'), props,
    text: authoredText(program, checker, type, opening) }
}

process.on('message', message => {
  let value
  try { value = query(message ?? {}) } catch (error) { value = { available: false, reason: error.reason ?? 'typescript-query-failed' } }
  process.send?.({ id: message?.id, value })
})
// The helper owns this process: when its IPC channel closes (helper exit, crash or dispose), stop too.
process.on('disconnect', () => process.exit(0))
