import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs']
export const packageRoot = spec => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')
export const repoPath = (root, path) => relative(root, path).split(sep).join('/')

// Common JSONC tsconfigs, including package-local configs extending a shared file.
export function importResolver(root, diagnostics = []) {
  const physicalRoot = realpathSync(root)
  const configs = new Map(), directories = new Map(), sources = new Map()
  function config(file) {
    if (configs.has(file)) return configs.get(file)
    configs.set(file, {})
    try {
      if (repoPath(physicalRoot, realpathSync(file)).startsWith('../')) throw Error('Config outside repository')
      const json = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
      const tokens = json.match(/"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|[^\s]/g) ?? []
      const clean = tokens.filter(token => !token.startsWith('//') && !token.startsWith('/*'))
      const data = JSON.parse(clean.filter((token, i) => token !== ',' || !['}', ']'].includes(clean[i + 1])).join(''))
      let inherited = {}
      for (const ref of [data.extends ?? []].flat()) {
        if (!ref.startsWith('.')) {
          diagnostics.push({ file: repoPath(root, file), message: 'Unsupported tsconfig extends: ' + ref })
          continue
        }
        const base = resolve(dirname(file), ref)
        inherited = { ...inherited, ...config(existsSync(base) && statSync(base).isFile() ? base : base + '.json') }
      }
      const opts = data.compilerOptions ?? {}
      const baseUrl = opts.baseUrl === undefined ? inherited.baseUrl : resolve(dirname(file), opts.baseUrl)
      const paths = opts.paths ?? inherited.paths
      const pathsDir = opts.paths ? dirname(file) : inherited.pathsDir
      configs.set(file, { baseUrl, paths, pathsDir })
    } catch (error) {
      diagnostics.push({ file: repoPath(root, file), message: error.message })
    }
    return configs.get(file)
  }
  function nearest(dir) {
    if (!directories.has(dir)) {
      const file = join(dir, 'tsconfig.json')
      directories.set(dir, existsSync(file) ? config(file) : dir === root ? {} : nearest(dirname(dir)))
    }
    return directories.get(dir)
  }
  function local(start) {
    const stem = start.replace(/\.[cm]?js$/, '')
    const candidates = [start, ...extensions.map(ext => stem + ext), ...extensions.map(ext => join(start, 'index' + ext))]
    for (const path of candidates) {
      const file = repoPath(root, path)
      if (!file.startsWith('../') && statSync(path, { throwIfNoEntry: false })?.isFile() &&
          !repoPath(physicalRoot, realpathSync(path)).startsWith('../')) return file
    }
  }
  return (dir, spec) => {
    const key = JSON.stringify([dir, spec])
    if (sources.has(key)) return sources.get(key)
    let file, matched = false
    if (spec.startsWith('.')) file = local(resolve(dir, spec))
    else {
      const { paths = {}, baseUrl, pathsDir } = nearest(dir)
      const pattern = Object.keys(paths).filter(alias => {
        const [prefix, suffix] = alias.split('*')
        return suffix === undefined ? spec === alias : spec.startsWith(prefix) && spec.endsWith(suffix)
      }).sort((a, b) => (b === spec) - (a === spec) || b.split('*')[0].length - a.split('*')[0].length)[0]
      if (pattern) {
        matched = true
        const [prefix, suffix = ''] = pattern.split('*')
        const inner = spec.slice(prefix.length, spec.length - suffix.length)
        for (const target of paths[pattern]) {
          file = local(resolve(baseUrl ?? pathsDir, target.replace('*', () => inner)))
          if (file) break
        }
      }
      if (!file && baseUrl) file = local(resolve(baseUrl, spec))
    }
    let result
    if (file) result = { source: file, sourceGroup: dirname(file) }
    else if (!matched && /^(?:@[\w.-]+\/[\w.-]+|[\w-][\w.-]*)(?:\/|$)/.test(spec)) {
      result = { source: packageRoot(spec), sourceGroup: packageRoot(spec) }
    }
    sources.set(key, result)
    return result
  }
}
