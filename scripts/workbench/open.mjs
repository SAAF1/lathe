// Real Lathe-in-Lathe: runs Inner Lathe (the sample app's Canvas, Inspector and Design System Sheet)
// and opens it inside Outer Lathe, so Lathe's own UI is edited with Lathe. Outer's board connects the
// core states and the verified deep recipes; --map rebuilds it from a fresh crawl with the real mapper. Inner works on a
// disposable copy of designs/canvas. Refuses generated publish mirrors and occupied ports;
// stops both servers together.
// Guardrail: see docs/decisions/real-lathe-in-lathe.md
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { listenerPids, singleListener } from '../../local-listener.mjs'
import { linkedCanvas } from '../flow/canvas.mjs'
import { workbenchCanvasMap } from './fixtures.mjs'

const serveScript = fileURLToPath(new URL('../flow/serve.mjs', import.meta.url))
const openScript = fileURLToPath(new URL('../flow/open.mjs', import.meta.url))
export const outerFlowPath = '/__lathe-outer/'

export function isGeneratedMirror(directory) {
  try {
    return execFileSync('git', ['config', '--bool', '--get', 'lathe.generatedMirror'],
      { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true'
  } catch {
    return false
  }
}

// Inner Lathe serves designs/shadcn-admin with its own Vite, as npm run preview:study does.
export const sampleAppInstalled = root => existsSync(join(root, 'designs/shadcn-admin/node_modules/vite/package.json'))

// Only reuse a saved linked canvas if its map already targets Real Inner Lathe (/__inspector-flow),
// never an older fake-workbench canvas whose /canvas, /inspector and /design-system routes were deleted.
export async function isNestedWorkbenchCanvas(directory) {
  try {
    const map = JSON.parse(await readFile(join(directory, 'map.json'), 'utf8'))
    return Array.isArray(map?.frames) && map.frames.some(frame => typeof frame?.route === 'string' && frame.route.startsWith('/__inspector-flow'))
  } catch {
    return false
  }
}

function parsePort(raw, fallback, flag) {
  const port = Number(raw ?? fallback)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Supply ' + flag + ' between 1 and 65535')
  return port
}

async function assertPortFree(port) {
  if (!(await listenerPids(port)).length) return
  const holder = await singleListener(port).catch(() => null)
  const owner = holder ? ' by ' + holder.cwd : ''
  throw Error('Port ' + port + ' is already in use' + owner + '. Stop that server before running npm run workbench.')
}

// Each server gets only its own role's variables, never the other's.
function roleEnv(extra) {
  const env = { ...process.env, ...extra }
  for (const name of ['INSPECTOR_FLOW_PATH', 'LATHE_INNER_OPEN_SHADOW', 'LATHE_INNER_PUBLIC_ORIGIN']) if (!(name in extra)) delete env[name]
  return env
}

// Resolves with the first stdout line that `isReady` accepts; later output is drained.
function startChild(script, args, { cwd, env, label, isReady, onUnexpectedExit }) {
  const child = spawn(process.execPath, [script, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000) })
  const closed = new Promise(done => {
    child.once('error', error => { onUnexpectedExit(error); done() })
    child.once('close', (code, signal) => {
      onUnexpectedExit(Error(label + ' exited unexpectedly (' + (signal ?? code) + ')' + (stderr.trim() ? ':\n' + stderr.trim() : '')))
      done()
    })
  })
  const lines = createInterface({ input: child.stdout })
  const ready = Promise.race([
    new Promise(resolve => lines.on('line', line => {
      const value = isReady(line)
      if (value) resolve(value)
    })),
    closed.then(() => { throw Error(stderr.trim() || label + ' exited before becoming ready') }),
  ])
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    return closed
  }
  return { ready, closed, stop }
}

async function run() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      'workbench-port': { type: 'string' },
      'no-ai': { type: 'boolean' },
      // A fresh crawl with the real mapper plus live recipe verification, instead of the saved board.
      map: { type: 'boolean' },
    },
  })
  if (positionals.length) throw Error('npm run workbench takes no folder argument — it always runs from its own checkout.')
  const root = await realpath(fileURLToPath(new URL('../../', import.meta.url)))
  if (isGeneratedMirror(root)) {
    throw Error('Refusing to run the workbench inside a generated publish mirror (' + root + '). Run npm run workbench from your master repository instead.')
  }
  const port = parsePort(values.port, 5485, '--port')
  const innerPort = parsePort(values['workbench-port'], 5490, '--workbench-port')
  if (port === innerPort) throw Error('--port and --workbench-port must be different')
  await assertPortFree(innerPort)
  await assertPortFree(port)
  if (!sampleAppInstalled(root)) {
    throw Error('Inner Lathe runs the bundled sample app. Install its dependencies first: pnpm --dir designs/shadcn-admin install')
  }

  const controller = new AbortController()
  const stopped = new Promise(done => controller.signal.addEventListener('abort', done, { once: true }))
  let failure = null
  const running = []
  function stop(reason = null) {
    if (controller.signal.aborted) return
    if (reason) failure = reason
    controller.abort()
    for (const child of running) child.stop()
  }
  const onSignal = () => stop()
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, onSignal)

  const temp = await realpath(await mkdtemp(join(tmpdir(), 'lathe-workbench-')))
  try {
    const outerOrigin = 'http://127.0.0.1:' + port
    const innerOrigin = 'http://127.0.0.1:' + innerPort
    // Inner Lathe saves sketches, marks and edits into its canvas; keep the repository's copy untouched
    // and skip gitignored local SQLite journals so Inner always starts with a clean Edits tab.
    const innerCanvas = join(temp, 'inner-canvas')
    await cp(join(root, 'designs/canvas'), innerCanvas, {
      recursive: true,
      filter: source => !/\.sqlite(?:-(?:wal|shm))?$/i.test(source),
    })
    const innerEnv = roleEnv({ INSPECTOR_NO_AI: '1', INSPECTOR_SKIP_CAPTURE: '1', LATHE_INNER_OPEN_SHADOW: '1', LATHE_INNER_PUBLIC_ORIGIN: outerOrigin })
    const innerReady = 'Inspector project preview listening on ' + innerPort
    const inner = startChild(serveScript, ['--source', join(root, 'designs/shadcn-admin'), String(innerPort), innerCanvas],
      { cwd: root, env: innerEnv, label: 'Inner Lathe', isReady: line => line === innerReady, onUnexpectedExit: error => stop(error) })
    running.push(inner)
    await inner.ready
    controller.signal.throwIfAborted()

    // --map always writes a temporary canvas, never a linked one.
    const linked = values.map ? null : await linkedCanvas(root)
    let canvas = linked && await isNestedWorkbenchCanvas(linked) ? linked : null
    const temporaryCanvas = !canvas
    const shouldCapture = temporaryCanvas && process.env.INSPECTOR_SKIP_CAPTURE !== '1'
    if (temporaryCanvas) {
      canvas = join(temp, 'outer-canvas')
      await mkdir(join(canvas, 'variants'), { recursive: true })
      await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
      await writeFile(join(canvas, 'previews.json'), '{}')
      await writeFile(join(canvas, 'map.json'), JSON.stringify(workbenchCanvasMap(innerOrigin, { capturing: shouldCapture })))
    }

    const openArgs = [innerOrigin, '--app', root, '--canvas', canvas, '--port', String(port), ...(values['no-ai'] ? ['--no-ai'] : [])]
    const outer = startChild(openScript, openArgs, { cwd: root, env: roleEnv({ INSPECTOR_FLOW_PATH: outerFlowPath }), label: 'Outer Lathe',
      isReady: line => { try { return JSON.parse(line) } catch { return null } }, onUnexpectedExit: error => stop(error) })
    running.push(outer)
    const ready = await outer.ready
    controller.signal.throwIfAborted()

    console.log(JSON.stringify({ ...ready, workbenchOrigin: innerOrigin, workbenchPort: innerPort, innerCanvas, ...(temporaryCanvas ? { temporaryCanvas: true } : {}) }))
    // Outer serves the saved connected board at once; --map replaces it with a fresh crawl, then previews stream in.
    // A failed crawl keeps the saved board, which still gets its previews.
    const report = stage => error => { if (!controller.signal.aborted) console.error('Workbench ' + stage + ' failed: ' + error.message) }
    const capturing = (async () => {
      if (values.map) {
        await import('./map-workbench.mjs')
          .then(({ mapWorkbench }) => mapWorkbench({ root, origin: outerOrigin, mapOrigin: innerOrigin, canvas, temp,
            flowPath: outerFlowPath, capturing: shouldCapture, signal: controller.signal }))
          .then(mapped => console.log(JSON.stringify({ mapped })), report('map'))
      }
      if (!shouldCapture || controller.signal.aborted) return
      const { captureWorkbenchPreviews } = await import('./capture.mjs')
      await captureWorkbenchPreviews({ origin: outerOrigin, canvas, signal: controller.signal, flowPath: outerFlowPath })
    })().catch(report('capture'))
    await stopped
    await capturing
  } finally {
    stop()
    await Promise.all(running.map(child => child.closed))
    await rm(temp, { recursive: true, force: true })
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, onSignal)
  }
  if (failure) throw failure
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run().catch(error => {
    console.error(error.message)
    process.exit(1)
  })
}
