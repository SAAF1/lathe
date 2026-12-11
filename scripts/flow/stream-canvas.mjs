import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { routeTopology } from './discover.mjs'
import { frameKey, stableFrameId } from './frame-id.mjs'
import { atomicWrite } from './json-merge.mjs'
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

// An initialized canvas with no screens and no pending capture cards, for a workspace opened without one.
export async function prepareEmptyCanvas(canvasDir, { projectName, origin }) {
  await mkdir(join(canvasDir, 'variants'), { recursive: true })
  await writeFile(join(canvasDir, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvasDir, 'map.json'), JSON.stringify({ projectName, origin,
    viewport: { width: 1440, height: 900 }, frames: [], connections: [], gaps: [] }))
}

// A canvas seeded above, with no screen captured yet.
export const isPendingScaffold = map => map?.capturing === true && Array.isArray(map.frames) &&
  map.frames.every(frame => frame.status === 'pending')

// A stopped capture must not leave cards on "Capturing…" forever: the run
// ends and each card still waiting becomes a visible gap.
export async function settleInterruptedCapture(canvasDir, reason, { scaffoldOnly = false } = {}) {
  const file = join(canvasDir, 'map.json')
  const map = await readFile(file, 'utf8').then(JSON.parse).catch(() => null)
  if (map?.capturing !== true || !Array.isArray(map.frames) || (scaffoldOnly && !isPendingScaffold(map))) return false
  for (const frame of map.frames) {
    if (frame.status === 'pending') Object.assign(frame, { status: 'gap', gapReason: reason })
  }
  map.capturing = false
  await atomicWrite(file, JSON.stringify(map, null, 2))
  return true
}

export function spawnStreamingMap(appRoot, targetOrigin, canvasDir, { data, bootstrapUrl } = {}) {
  const args = [mapScript, appRoot, targetOrigin, canvasDir, '--stream', '--into-canvas']
  if (data) args.push('--data', data)
  if (bootstrapUrl) args.push('--bootstrap-url', bootstrapUrl)
  return spawn(process.execPath, args, { stdio: ['ignore', 2, 2], env: { ...process.env } })
}

// Resolves when the mapper exits. A failed or stopped run is reported and its
// remaining cards are settled, so the canvas never waits on a dead capture.
export function watchStreamingMap(mapper, canvasDir, isStopping) {
  return new Promise(done => {
    let settled = false
    const finish = async failure => {
      if (settled) return
      settled = true
      if (failure) {
        if (!isStopping()) console.error('Live capture stopped (' + failure + '). The canvas stays open; screens not captured are marked.')
        await settleInterruptedCapture(canvasDir, 'Capture stopped before this screen').catch(() => {})
      }
      done(failure)
    }
    mapper.once('error', error => { void finish(error.message) })
    mapper.once('close', (code, signal) => { void finish(code === 0 ? null : 'exit ' + (signal ?? code)) })
  })
}
