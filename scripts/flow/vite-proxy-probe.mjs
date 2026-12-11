// Child process for proxy-paths.mjs: resolves the app's Vite config (which runs its plugins) and prints one JSON
// line of sanitized proxy entries, then exits so plugin timers and workers cannot keep it alive.
// Destinations are evaluated here because JSON drops functions such as bypass, router and configure.
import { loadVite } from './load-vite.mjs'
import { proxyDestinations } from './proxy-paths.mjs'

const appRoot = process.argv[2]
let result
try {
  const vite = await loadVite(appRoot, { required: false })
  if (!vite) result = { ok: true, vite: false, entries: [] }
  else {
    const config = await vite.resolveConfig({ root: appRoot, logLevel: 'silent' }, 'serve')
    const entries = Object.entries(config.server?.proxy ?? {}).map(([key, value]) => ({ key, destinations: proxyDestinations(value) }))
    result = { ok: true, vite: true, entries }
  }
} catch (error) {
  result = { ok: false, message: String(error?.message ?? error).slice(0, 500) }
}
process.stdout.write(JSON.stringify(result) + '\n', () => process.exit(0))
