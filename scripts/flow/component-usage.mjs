// Static JSX call sites. Never load modules or run configuration from the scanned app.
import { readFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parse } from '@babel/parser'
import { importResolver, packageRoot, repoPath } from './component-imports.mjs'
import { packageBoundarySync } from './package-boundary.mjs'
export { importResolver } from './component-imports.mjs'

const skipDirs = new Set(['node_modules', 'dist', 'build', '.next', '.git', 'coverage'])
export const iconPackages = new Set([
  'lucide-react', '@mui/icons-material', '@tabler/icons-react', '@tabler/icons-react-native',
  '@radix-ui/react-icons', '@phosphor-icons/react', '@heroicons/react', 'react-icons',
])
const reactPlumbing = new Set(['Fragment', 'React.Fragment', 'StrictMode', 'React.StrictMode', 'Suspense', 'React.Suspense', 'Profiler', 'React.Profiler'])
const variantProps = new Set(['variant', 'size', 'color', 'tone', 'intent', 'appearance', 'disabled', 'orientation'])
const nativeControls = new Set(['button', 'input', 'select', 'table'])
const primitiveFolder = /(^|\/)(components\/ui|src\/ui|packages\/ui)(\/|$)/
const byName = (a, b) => a.name.localeCompare(b.name)
function* jsxFiles(dir, root = dir, isForeign = packageBoundarySync(root), rel = '') {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort(byName)) {
    const path = join(dir, entry.name)
    const nextRel = rel ? join(rel, entry.name) : entry.name
    if (entry.isDirectory() && !skipDirs.has(entry.name) && !isForeign(nextRel)) yield* jsxFiles(path, root, isForeign, nextRel)
    if (entry.isFile() && /\.[jt]sx$/.test(entry.name) && !/\.(test|spec|stories)\./.test(entry.name)) yield path
  }
}

function jsxName(node) {
  if (node.type === 'JSXIdentifier') return node.name
  if (node.type === 'JSXMemberExpression') return jsxName(node.object) + '.' + node.property.name
}

function literal(attr) {
  if (!attr.value) return true
  const node = attr.value.expression ?? attr.value
  if (node.type === 'BooleanLiteral' || (node.type === 'StringLiteral' && node.value.length <= 64)) return node.value
}

function record(map, key, data, file, line) {
  if (!map.has(key)) map.set(key, { ...data, uses: 0, files: new Set(), folders: new Set(), locations: [] })
  const row = map.get(key)
  row.uses++
  row.files.add(file)
  row.folders.add(dirname(file))
  const location = file + ':' + line
  if (row.locations.length < 3 && !row.locations.includes(location)) row.locations.push(location)
  return row
}

function boundNames(node, names) {
  if (!node) return
  if (node.type === 'Identifier') names.add(node.name)
  else if (node.type === 'ObjectPattern') node.properties.forEach(p => boundNames(p.value ?? p.argument, names))
  else if (node.type === 'ArrayPattern') node.elements.forEach(e => boundNames(e, names))
  else boundNames(node.left ?? node.argument, names)
}

function visitJsx(node, shadowed, visit, owner) {
  if (!node?.type) return
  if (['VariableDeclarator', 'FunctionDeclaration'].includes(node.type) && /^[A-Z]/.test(node.id?.name)) owner = node.id.name
  if (node.params || node.type === 'BlockStatement' || node.type === 'CatchClause') {
    shadowed = new Set(shadowed)
    for (const param of node.params ?? []) boundNames(param, shadowed)
    boundNames(node.param ?? node.id, shadowed)
    if (node.type === 'BlockStatement') for (const stmt of node.body) {
      boundNames(stmt.id, shadowed)
      for (const decl of stmt.declarations ?? []) boundNames(decl.id, shadowed)
    }
  }
  if (node.type === 'JSXOpeningElement') visit(node, shadowed, owner)
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) child.forEach(item => visitJsx(item, shadowed, visit, owner))
    else if (child?.type) visitJsx(child, shadowed, visit, owner)
  }
}

function summarize(map, sheetEvidence = false) {
  return [...map.values()].map(row => ({ ...row, ...(sheetEvidence && { usageFiles: [...row.files] }), files: row.files.size, folders: row.folders.size }))
    .sort((a, b) => b.folders - a.folders || b.files - a.files || b.uses - a.uses || byName(a, b))
}

function groupTotals(rows) {
  const groups = new Map()
  for (const { sourceGroup, uses } of rows) {
    if (!groups.has(sourceGroup)) groups.set(sourceGroup, { name: sourceGroup, components: 0, uses: 0 })
    const group = groups.get(sourceGroup)
    group.components++
    group.uses += uses
  }
  return [...groups.values()].sort((a, b) => b.uses - a.uses || byName(a, b))
}

export function scanComponentUsage(repoRoot, { top = 30, sheetEvidence = false } = {}) {
  if (!Number.isSafeInteger(top) || top < 0) throw Error('--top requires a nonnegative integer')
  const root = resolve(repoRoot), diagnostics = []
  const resolveImport = importResolver(root, diagnostics)
  const components = new Map(), controls = new Map()
  let scannedFiles = 0, unattributedUses = 0
  for (const path of jsxFiles(root)) {
    const file = repoPath(root, path)
    let ast
    try {
      ast = parse(readFileSync(path, 'utf8'), { sourceType: 'unambiguous', plugins: ['jsx', 'typescript', 'decorators-legacy'] })
    } catch (error) {
      diagnostics.push({ file, message: error.message })
      continue
    }
    scannedFiles++
    const imports = new Map()
    for (const stmt of ast.program.body) {
      if (stmt.type !== 'ImportDeclaration' || stmt.importKind === 'type') continue
      for (const spec of stmt.specifiers) {
        if (spec.importKind !== 'type') imports.set(spec.local.name, { spec, from: stmt.source.value })
      }
    }
    const primitive = primitiveFolder.test(dirname(file))
    visitJsx(ast.program, new Set(), (node, shadowed, owner) => {
      const tag = jsxName(node.name)
      if (!tag) return
      if (!tag.includes('.') && !/^[A-Z]/.test(tag)) {
        const clickable = ['div', 'span'].includes(tag) && node.attributes.some(a =>
          a.name?.name === 'onClick' || (a.name?.name === 'role' && literal(a) === 'button'))
        if (!primitive && (nativeControls.has(tag) || clickable)) {
          record(controls, tag, { name: tag, kind: clickable ? 'clickable' : 'native' }, file, node.loc.start.line)
        }
        return
      }
      const [base, ...members] = tag.split('.')
      const binding = !shadowed.has(base) && imports.get(base)
      const origin = binding && resolveImport(dirname(path), binding.from)
      if (!origin) {
        unattributedUses++
        if (binding && !binding.warned) {
          diagnostics.push({ file, message: 'Unresolved import: ' + binding.from })
          binding.warned = true
        }
        return
      }
      const imported = binding.spec.imported
      let name = imported?.name ?? imported?.value ?? base
      const leaf = basename(binding.from)
      if (binding.spec.type === 'ImportDefaultSpecifier' && origin.source === packageRoot(binding.from) &&
          binding.from !== origin.source && /^[A-Z]/.test(leaf)) name = leaf
      name = [name, ...members].join('.')
      if (origin.source === 'react' && reactPlumbing.has(name)) return
      const row = record(components, JSON.stringify([name, origin.source]), { name, ...origin }, file, node.loc.start.line)
      if (sheetEvidence && origin.source !== origin.sourceGroup) {
        if (!binding.from.startsWith('.')) {
          row.importPaths ??= new Set()
          row.importPaths.add(binding.from)
        }
        if (binding.spec.type === 'ImportNamespaceSpecifier') row.exportName = members.join('.')
        else row.exportName = binding.spec.type === 'ImportDefaultSpecifier' ? 'default' : name
      } else if (origin.source === origin.sourceGroup && /^(?:@radix-ui\/|@base-ui(?:-components)?\/|radix-ui$)/.test(origin.source) && !iconPackages.has(origin.source)) {
        row.wrappedUses ??= 0
        row.directUses ??= 0
        if (primitive) {
          row.wrappedUses++
          if (sheetEvidence) {
            row.wrapperOwners ??= new Map()
            const owners = row.wrapperOwners.get(file) ?? new Set()
            owners.add(owner)
            row.wrapperOwners.set(file, owners)
          }
        } else row.directUses++
      }
      row.variants ??= {}
      for (const attr of node.attributes) {
        const prop = attr.name?.name
        if (!variantProps.has(prop)) continue
        const value = literal(attr)
        if (value === undefined) continue
        const counts = row.variants[prop] ??= Object.create(null)
        counts[value] = (counts[value] ?? 0) + 1
      }
    })
  }
  const all = summarize(components, sheetEvidence), names = new Map()
  for (const { name, source } of all) {
    if (!names.has(name)) names.set(name, [])
    names.get(name).push(source)
  }
  const duplicateNames = [...names].filter(([, sources]) => sources.length > 1)
    .map(([name, sources]) => ({ name, sources: sources.sort() })).sort(byName)
  const icons = all.filter(row => iconPackages.has(row.source))
  const regular = all.filter(row => !iconPackages.has(row.source))
  return { scannedFiles, unattributedUses, diagnostics, sources: groupTotals(all), duplicateNames,
    topReusable: regular.filter(row => row.files > 1).slice(0, top), iconSummary: groupTotals(icons),
    featureSpecific: regular.filter(row => row.files === 1).length, handBuilt: summarize(controls), components: all }
}

function report(result) {
  const sections = []
  function section(title, rows) { sections.push([title, ...(rows.length ? rows : ['  None'])].join('\n')) }
  const totals = rows => rows.map(r => `  ${r.name}  ${r.components} components, ${r.uses} uses`)
  section('Sources (including icons)', totals(result.sources))
  section('Duplicate names', result.duplicateNames.map(r => '  ' + r.name + '  ' + r.sources.join(', ')))
  section('Top ' + result.topReusable.length + ' reusable components', result.topReusable.map((r, i) => {
    const variants = Object.entries(r.variants).map(([k, values]) =>
      k + '=' + Object.entries(values).map(([v, n]) => v + '×' + n).join('/')).join('  ')
    return `  ${i + 1}. ${r.name}  ${r.uses} uses, ${r.files} files, ${r.folders} folders  ${r.sourceGroup}  ${variants}`.trimEnd()
  }))
  section('Icons', totals(result.iconSummary))
  sections.push(`Feature-specific (one usage file, excluding icons)  ${result.featureSpecific}`)
  section('Possible hand-built controls', result.handBuilt.map(r =>
    `  ${r.kind} <${r.name}>  ${r.uses} uses, ${r.files} files  ${r.locations.join(', ')}`))
  sections.push(`Scanned ${result.scannedFiles} JSX/TSX files. ${result.unattributedUses} component uses without an attributable import.`)
  if (result.diagnostics.length) section('Diagnostics', result.diagnostics.map(d => '  ' + d.file + '  ' + d.message))
  return sections.join('\n\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
      json: { type: 'boolean' }, top: { type: 'string', default: '30' },
    } })
    if (positionals.length !== 1 || !/^\d+$/.test(values.top)) throw Error('Usage: component-usage.mjs REPO_DIR [--json] [--top N]')
    const result = scanComponentUsage(positionals[0], { top: Number(values.top) })
    console.log(values.json ? JSON.stringify(result, null, 2) : report(result))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
