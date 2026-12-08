import { readFileSync, statSync } from 'node:fs'
import { dirname, resolve, join } from 'node:path'

function parseJsonc(text) {
  const tokens = /"(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|,(?=\s*[}\]])/g
  const uncommented = text.replace(tokens, token => token.startsWith('/') ? ' ' : token)
  const clean = uncommented.replace(tokens, token => token === ',' ? '' : token)
  return JSON.parse(clean)
}

function loadTsPathAliases(base) {
  const aliases = []
  try {
    const info = statSync(join(base, 'tsconfig.json'), { throwIfNoEntry: false })
    if (!info?.isFile()) return aliases
    const config = parseJsonc(readFileSync(join(base, 'tsconfig.json'), 'utf8'))
    const opts = config?.compilerOptions ?? {}
    const baseDir = resolve(base, opts.baseUrl ?? '.')
    for (const [pattern, targets] of Object.entries(opts.paths ?? {})) {
      if (!Array.isArray(targets) || !targets.length || !targets.every(t => typeof t === 'string')) continue
      const star = pattern.indexOf('*')
      const prefix = star >= 0 ? pattern.slice(0, star) : pattern
      const suffix = star >= 0 ? pattern.slice(star + 1) : ''
      aliases.push({ prefix, suffix, exact: star < 0, targets: targets.map(t => ({ baseDir, target: t })) })
    }
  } catch { /* Ignore malformed or missing tsconfig. */ }
  return aliases
}

export function localImportPaths(base) {
  const aliases = loadTsPathAliases(base)
  return function resolveCandidatePaths(from, specifier) {
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      return [resolve(base, dirname(from), specifier)]
    }
    const matched = []
    for (const alias of aliases) {
      if (alias.exact ? specifier !== alias.prefix : (!specifier.startsWith(alias.prefix) || !specifier.endsWith(alias.suffix))) continue
      const inner = alias.exact ? '' : specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length)
      for (const { baseDir, target } of alias.targets) {
        matched.push(resolve(baseDir, target.replace('*', inner)))
      }
    }
    return matched
  }
}
