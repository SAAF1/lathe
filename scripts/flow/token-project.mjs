// Read only files belonging to the app or its enclosing workspace.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseCssBlocks } from '../../css-tokens.mjs'
import { packageBoundarySync } from './package-boundary.mjs'

function json(file, boundary) {
  if (boundary && !localFile(boundary, file)) return {}
  try { return JSON.parse(readFileSync(file, 'utf8')) ?? {} } catch { return {} }
}

function within(root, path) {
  const child = relative(root, path)
  return child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child)
}

export function localFile(root, file) {
  try {
    const path = realpathSync(file)
    if (within(root, path) && statSync(path).isFile()) return path
  } catch { /* Missing or inaccessible source. */ }
}

const ignored = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', 'storybook-static'])

export function* projectFiles(dir, pattern, skipPackages = false, isForeign = skipPackages ? null : packageBoundarySync(dir), rel = '') {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || ignored.has(entry.name)) continue
    const path = join(dir, entry.name)
    const nextRel = rel ? join(rel, entry.name) : entry.name
    if (entry.isFile() && pattern.test(entry.name)) yield path
    if (entry.isDirectory() && !(skipPackages ? existsSync(join(path, 'package.json')) : isForeign(nextRel))) {
      yield* projectFiles(path, pattern, skipPackages, isForeign, nextRel)
    }
  }
}

function workspaceRoot(root) {
  for (let dir = root;; dir = dirname(dir)) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml')) || json(join(dir, 'package.json')).workspaces) return dir
    if (existsSync(join(dir, '.git')) || dirname(dir) === dir) return root
  }
}

function dependencies(root, boundary) {
  const pkg = json(join(root, 'package.json'), boundary)
  return { ...pkg.peerDependencies, ...pkg.devDependencies, ...pkg.dependencies }
}

export function major(version) {
  return Number(/^[~^=v\s]*(\d+)(?:\.|$)/.exec(version)?.[1]) || null
}

export function inspectProject(repoRoot, readRoot) {
  const root = realpathSync(repoRoot)
  const workspace = readRoot ? realpathSync(readRoot) : workspaceRoot(root)
  if (!within(workspace, root)) throw Error('Expected app directory inside repository')
  const deps = { ...dependencies(workspace, workspace), ...dependencies(root, workspace) }
  const unresolved = [], sheets = new Map(), entries = []
  const source = path => relative(root, path)
  function sheet(path) {
    if (!sheets.has(path)) {
      const statements = []
      const blocks = parseCssBlocks(readFileSync(path, 'utf8'), statements)
      const imports = statements.map(s => /^@import\s+(?:url\(\s*)?["']([^"']+)["']/.exec(s)?.[1]).filter(Boolean)
      const v4 = imports.includes('tailwindcss')
      const v3 = statements.some(s => /^@tailwind\s+utilities$/.test(s))
      sheets.set(path, { blocks, imports, directive: v4 ? 4 : v3 ? 3 : null })
    }
    return sheets.get(path)
  }
  const tw = deps.tailwindcss
  if (tw) {
    const configured = json(join(root, 'components.json'), workspace).tailwind?.css
    const entry = typeof configured === 'string' && localFile(workspace, resolve(root, configured))
    if (entry && entry.endsWith('.css')) entries.push(entry)
    else for (const path of projectFiles(root, /\.css$/, true)) {
      if (/(?:^|\/)(?:__tests__|__fixtures__|fixtures|mocks|test|tests)\//.test(source(path))) continue
      if (sheet(path).directive) entries.push(path)
    }
  }

  const files = [], visited = new Set()
  function visit(path) {
    if (visited.has(path)) return
    visited.add(path)
    for (const spec of sheet(path).imports) {
      if (!spec.startsWith('.') && !spec.endsWith('.css')) continue
      const target = localFile(workspace, resolve(dirname(path), spec))
      if (target?.endsWith('.css')) visit(target)
      else if (spec.startsWith('.')) unresolved.push({ file: source(path), message: 'Unresolved CSS import: ' + spec })
    }
    files.push(path)
  }
  entries.forEach(visit)
  const directive = files.map(path => sheet(path).directive).find(Boolean)
  const version = major(tw) ?? directive
  const tailwind = tw && [3, 4].includes(version) ? { major: version } : null
  const mui = deps['@mui/material'] ? { major: major(deps['@mui/material']), cssVariables: false } : null
  const styling = { tailwind, mui, directApply: tailwind && directive ? 'tailwind' : null }
  return { root, workspace, styling, entries, files, sheet, source, unresolved }
}
