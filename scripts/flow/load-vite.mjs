// The app's own Vite (or vite-plus), resolved from the app folder. Vite 5 ships a
// CommonJS entry whose functions live on `default`; Vite 6+ is ESM with named exports.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export async function loadVite(appRoot, { required = true } = {}) {
  const localRequire = createRequire(join(appRoot, 'package.json'))
  for (const pkg of ['vite', 'vite-plus']) {
    let path
    try { path = localRequire.resolve(pkg) } catch { continue }
    const mod = await import(pathToFileURL(path).href)
    const read = name => mod[name] ?? mod.default?.[name]
    return { createServer: read('createServer'), build: read('build'), resolveConfig: read('resolveConfig') }
  }
  if (required) throw Error('Could not resolve vite or vite-plus from ' + appRoot)
  return null
}
