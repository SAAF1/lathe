// Directory walks stop at nested standalone packages (a demo app, an example, a
// docs site) so their routes, components and tokens are not mistaken for the
// scanned app's own. Declared workspace members (package.json workspaces or
// pnpm-workspace.yaml; Lerna/Rush/Nx-only configs are outside scope) stay in scope,
// so a monorepo root keeps its packages/ui kit. Explicit imports and registrations
// still reach any file; only directory discovery is bounded.
import { existsSync, readFileSync } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { pnpmPackagePatterns } from './setup.mjs'

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch { return null }
}

function readJsonSync(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

function expandBraces(pattern) {
  const match = /\{([^{}]+)\}/.exec(pattern)
  if (!match) return [pattern]
  const prefix = pattern.slice(0, match.index)
  const suffix = pattern.slice(match.index + match[0].length)
  return match[1].split(',').flatMap(part => expandBraces(prefix + part.trim() + suffix))
}

function globToRegExp(pattern) {
  const clean = pattern.replace(/^\.\//, '').replace(/\/+$/, '')
  const parts = clean.split('/')
  let body = ''
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (part === '**') {
      if (i === 0 && parts.length === 1) body += '.*'
      else if (i === 0) body += '(?:.*/)?'
      else if (i === parts.length - 1) body += '(?:/.*)?'
      else body += '(?:/.*)?'
    } else {
      const seg = part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
      body += (i > 0 && parts[i - 1] !== '**' ? '/' : i > 0 && parts[i - 1] === '**' && i === 1 ? '' : i > 0 ? '/' : '') + seg
    }
  }
  return new RegExp('^' + body + '$')
}

function compilePatterns(patterns) {
  const include = patterns.filter(p => !p.startsWith('!')).flatMap(expandBraces).map(globToRegExp)
  const exclude = patterns.filter(p => p.startsWith('!')).flatMap(p => expandBraces(p.slice(1))).map(globToRegExp)
  return rel => include.some(re => re.test(rel)) && !exclude.some(re => re.test(rel))
}

// A package.json that only redirects an entry point ({ "name": "Header", "main": "./Header.js" })
// or marks module type is not a separate project.
function isStandaloneManifest(pkg) {
  return Boolean(pkg && (pkg.scripts || pkg.dependencies || pkg.devDependencies || pkg.peerDependencies || pkg.workspaces))
}

const normalizeRel = relDir => relDir.split(sep).join('/').replace(/^\.\/?/, '').replace(/\/+$/, '')

export async function workspacePatterns(root) {
  const pkg = await readJson(join(root, 'package.json'))
  const declared = Array.isArray(pkg?.workspaces) ? pkg.workspaces : pkg?.workspaces?.packages ?? []
  const yaml = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8').catch(() => '')
  return [...declared, ...pnpmPackagePatterns(yaml)].filter(pattern => typeof pattern === 'string')
}

export function workspacePatternsSync(root) {
  const pkg = readJsonSync(join(root, 'package.json'))
  const declared = Array.isArray(pkg?.workspaces) ? pkg.workspaces : pkg?.workspaces?.packages ?? []
  let yaml = ''
  try { yaml = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8') } catch { /* Optional. */ }
  return [...declared, ...pnpmPackagePatterns(yaml)].filter(pattern => typeof pattern === 'string')
}

// Returns an async check for directories below root (relative path) that hold
// their own package (not a declared workspace member) or a saved Lathe canvas.
export async function packageBoundary(root) {
  const isMember = compilePatterns(await workspacePatterns(root))
  return async function isForeignPackage(relDir) {
    const rel = normalizeRel(relDir)
    if (!rel || rel === '.' || rel.startsWith('..')) return false
    if (await access(join(root, relDir, 'canvas-project.json')).then(() => true, () => false)) return true
    if (!isStandaloneManifest(await readJson(join(root, relDir, 'package.json')))) return false
    return !isMember(rel)
  }
}

export function packageBoundarySync(root) {
  const isMember = compilePatterns(workspacePatternsSync(root))
  return function isForeignPackageSync(relDir) {
    const rel = normalizeRel(relDir)
    if (!rel || rel === '.' || rel.startsWith('..')) return false
    if (existsSync(join(root, relDir, 'canvas-project.json'))) return true
    if (!isStandaloneManifest(readJsonSync(join(root, relDir, 'package.json')))) return false
    return !isMember(rel)
  }
}
