// Helper-side client for the read-only TypeScript prop-schema worker (source-prop-types-worker.mjs).
// The worker starts on first use, one per bound project, and stops on timeout, crash, idle, rebind or
// helper exit. Anything short of a clean answer reads as { available: false }, so callers keep using the
// local component catalog and plain-JS projects behave exactly as before.
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { isDeniedProp } from './source-prop-apply.mjs'

// Measured on a React 19 + MUI 5.18 + shared-kit fixture (927 program files): cold first lookup about 1 s,
// warm 5 ms, after an edit about 170 ms, peak RSS about 300 MB (175 MB heap). The caps leave room for a
// few times that program size and stay under the proxy's 10 s read timeout.
export const typeWorkerLimits = Object.freeze({ maxOldSpaceMb: 768, timeoutMs: 8000, idleMs: 5 * 60_000 })
const defaultWorker = fileURLToPath(new URL('./source-prop-types-worker.mjs', import.meta.url))
const unavailable = reason => ({ available: false, reason })

export function createPropTypesClient({ appRoot, repoRoot = appRoot, workerPath = defaultWorker, ...overrides } = {}) {
  const { maxOldSpaceMb, timeoutMs, idleMs } = { ...typeWorkerLimits, ...overrides }
  const pending = new Map()
  let child = null
  let nextId = 0
  let idleTimer = null
  let closed = false

  function settle(id, value) {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    clearTimeout(entry.timer)
    entry.resolve(value)
  }

  function start() {
    const current = fork(workerPath, [appRoot, repoRoot], {
      execArgv: ['--max-old-space-size=' + maxOldSpaceMb], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'json',
    })
    current.on('message', message => {
      settle(message?.id, message?.value && typeof message.value === 'object' ? message.value : unavailable('typescript-invalid-reply'))
      scheduleIdle()
    })
    current.once('exit', () => {
      if (child === current) child = null
      for (const [id, entry] of pending) if (entry.child === current) settle(id, unavailable('typescript-worker-exited'))
    })
    current.on('error', () => current.kill('SIGKILL'))
    child = current
  }

  function stop() {
    clearTimeout(idleTimer)
    if (!child) return
    const current = child
    child = null
    current.kill('SIGKILL')
  }

  function scheduleIdle() {
    clearTimeout(idleTimer)
    if (pending.size || !child) return
    idleTimer = setTimeout(stop, idleMs)
    idleTimer.unref?.()
  }

  function query(request) {
    if (closed) return Promise.resolve(unavailable('typescript-worker-closed'))
    clearTimeout(idleTimer)
    if (!child?.connected) start()
    const id = ++nextId
    const current = child
    return new Promise(resolve => {
      // A query past its budget is stuck in synchronous type checking: stop the worker; the next query starts fresh.
      const timer = setTimeout(() => {
        settle(id, unavailable('typescript-timeout'))
        if (child === current) stop()
      }, timeoutMs)
      pending.set(id, { resolve, timer, child: current })
      try { current.send({ id, file: request.file, line: request.line, column: request.column }) } catch {
        settle(id, unavailable('typescript-worker-exited'))
      }
    })
  }

  function dispose() {
    closed = true
    stop()
  }

  return { query, dispose, get pid() { return child?.pid ?? null } }
}

// Visual-prop curation is general, not a per-library name list: the worker already kept only string-literal
// unions and booleans declared outside React's DOM/ARIA typings. Drop the write deny-list plus props that are
// behavior, wiring or styling escape hatches, then cap what the Inspector shows.
const noiseNames = new Set(['sx', 'classes', 'className', 'style', 'ref', 'key', 'children', 'component', 'as', 'asChild', 'slot', 'slots', 'slotProps'])
const noise = name => noiseNames.has(name) || isDeniedProp(name) || /^on[A-Z]|^(?:aria|data)-|Props$|^disable/.test(name) || /ripple/i.test(name)
export const maxTypeProps = 12

export function curateTypeProps(result, max = maxTypeProps) {
  if (!result?.available || !Array.isArray(result.props)) return result?.available === false ? result : unavailable('typescript-invalid-reply')
  const kept = result.props.filter(prop => typeof prop?.name === 'string' && !noise(prop.name) &&
    (prop.kind === 'enum' || prop.kind === 'boolean') && Array.isArray(prop.options))
  // String choices read as Figma variants; booleans follow. Declaration order is kept within each group.
  const ordered = [...kept.filter(prop => prop.kind === 'enum'), ...kept.filter(prop => prop.kind === 'boolean')].slice(0, max)
  // Free-text rows come only from authored attributes, so they never count against the cap.
  const text = [...new Set((Array.isArray(result.text) ? result.text : []).filter(name => typeof name === 'string' && !noise(name)))]
  return { available: true, tag: result.tag, options: Object.fromEntries(ordered.map(prop => [prop.name, prop.options])), text }
}

// One worker per bound project. A rebind (new binding id or app directory for an origin) retires the old one.
export function createPropTypesRegistry(options = {}) {
  const clients = new Map()
  function forBinding(binding) {
    const key = JSON.stringify([binding.id, binding.source, binding.repoRoot ?? binding.source])
    const known = clients.get(binding.origin)
    if (known?.key === key) return known.client
    known?.client.dispose()
    const client = createPropTypesClient({ ...options, appRoot: binding.source, repoRoot: binding.repoRoot ?? binding.source })
    clients.set(binding.origin, { key, client })
    return client
  }
  return {
    forBinding,
    optionsFor: binding => async site => curateTypeProps(await forBinding(binding).query(site)),
    disposeAll() {
      for (const { client } of clients.values()) client.dispose()
      clients.clear()
    },
  }
}
