import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { routeTopology } from './discover.mjs'
import { frameKey, stableFrameId } from './frame-id.mjs'
import { flowRoute } from './page-state.mjs'

const mapScript = fileURLToPath(new URL('./map.mjs', import.meta.url))

// Seed a brand-new canvas with pending "Capturing..." cards from static route
// discovery so the workspace opens immediately and flips cards in place live.
export async function prepareStreamingCanvas(appRoot, origin, canvasDir) {
  const start = new URL(origin)
  const topology = await routeTopology(appRoot).catch(() => ({ routes: [], dynamicRoutes: [] }))
  const seen = new Set()
  const frames = []
  for (const raw of ['/', ...(topology.routes ?? []).filter(path => !path.includes('$'))]) {
    let route
    try { route = flowRoute(new URL(raw, start)) } catch { continue }
    if (seen.has(route)) continue
    seen.add(route)
    const key = frameKey({ route })
    frames.push({ id: stableFrameId(key), frameKey: key, route, label: route, steps: [], checkpoint: [], status: 'pending' })
  }
  let projectName = basename(resolve(appRoot))
  try {
    const pkg = JSON.parse(await readFile(join(appRoot, 'package.json'), 'utf8'))
    if (typeof pkg.name === 'string' && pkg.name.trim()) projectName = pkg.name.trim()
  } catch { /* App may have no package manifest. */ }
  await mkdir(join(canvasDir, 'variants'), { recursive: true })
  await writeFile(join(canvasDir, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvasDir, 'map.json'), JSON.stringify({
    projectName,
    origin: start.origin,
    viewport: { width: 1440, height: 900 },
    frames,
    connections: [],
    gaps: (topology.dynamicRoutes ?? []).map(route => ({ route, reason: 'A concrete example URL is needed' })),
    coverage: {},
    capturing: true,
  }, null, 2))
}

export function spawnStreamingMap(appRoot, targetOrigin, canvasDir, { data, bootstrapUrl } = {}) {
  const args = [mapScript, appRoot, targetOrigin, canvasDir, '--stream', '--into-canvas']
  if (data) args.push('--data', data)
  if (bootstrapUrl) args.push('--bootstrap-url', bootstrapUrl)
  return spawn(process.execPath, args, { stdio: ['ignore', 2, 2], env: { ...process.env } })
}
