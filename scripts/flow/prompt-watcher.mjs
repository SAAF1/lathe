import { rmSync, watch } from 'node:fs'
import { readdir, readFile, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import {
  hasCanvasContext, isMachinePrompt, matchesCanvasProject, processInboxPrompt, resolveGitRepoRoot, stripSystemReminders,
} from './prompt-decipher.mjs'
import {
  createCanvasHeartbeat, ensureInboxDirs, listFreshActiveCanvases, promptInboxPaths, sweepStaleInbox,
} from './prompt-dropbox.mjs'

const POLL_INTERVAL_MS = 5_000
const WATCH_DEBOUNCE_MS = 150
const HEARTBEAT_INTERVAL_MS = 15_000
const STALE_PENDING_MS = 2 * 60 * 60_000
// With several canvases on one repo, a canvas with nothing the prompt could be
// about leaves it for the others this long before claiming and dropping it.
const UNCLAIMED_GRACE_MS = 2 * 60_000

async function readPendingFile(file) {
  const [raw, info] = await Promise.all([readFile(file, 'utf8'), stat(file)])
  const parsed = JSON.parse(raw)
  return {
    ...parsed,
    receivedAt: typeof parsed?.receivedAt === 'string' ? parsed.receivedAt : new Date(info.mtimeMs).toISOString(),
    mtimeMs: info.mtimeMs,
  }
}

export async function drainPendingPrompts({
  canvasDir, appRoot, repoRoot, stateDir, allowAi = false, dryRun = false,
  maxGestureAgeMs, decipherRunner, onUpdated, now = Date.now(),
} = {}) {
  const paths = promptInboxPaths(stateDir)
  const resolvedRepo = repoRoot ?? (appRoot ? await resolveGitRepoRoot(appRoot) : null)
  const names = (await readdir(paths.pendingDir).catch(() => []))
    .filter(name => name.endsWith('.json') && !name.startsWith('.'))
    .sort()
  if (!names.length) return []

  const freshCanvases = await listFreshActiveCanvases(stateDir, { now })
  const singleActiveCanvas = freshCanvases.length <= 1
  const results = []

  for (const name of names) {
    const pendingFile = join(paths.pendingDir, name)
    let payload
    try {
      payload = await readPendingFile(pendingFile)
    } catch {
      if (!dryRun) await rm(pendingFile, { force: true }).catch(() => {})
      continue
    }

    const age = now - (payload.mtimeMs ?? now)
    const clean = stripSystemReminders(payload?.prompt)
    const machine = isMachinePrompt(clean)
    const matches = !machine && await matchesCanvasProject(payload?.cwd, {
      repoRoot: resolvedRepo, appRoot, singleActiveCanvas,
    })

    if (!matches && !machine && age <= STALE_PENDING_MS) continue
    if (matches && !singleActiveCanvas && age <= UNCLAIMED_GRACE_MS &&
        !await hasCanvasContext(canvasDir, payload, { maxGestureAgeMs }).catch(() => false)) continue

    if (dryRun) {
      if (!matches) continue
      const result = await processInboxPrompt(canvasDir, payload, {
        appRoot, repoRoot: resolvedRepo, allowAi, dryRun: true, singleActiveCanvas, maxGestureAgeMs, decipherRunner,
      })
      results.push({ file: name, ...result })
      continue
    }

    const claimedFile = join(paths.claimedDir, name)
    try {
      await rename(pendingFile, claimedFile)
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }

    try {
      if (!matches) {
        results.push({ file: name, status: 'skipped', reason: machine ? 'machine-or-empty' : 'stale-other-project' })
      } else {
        const result = await processInboxPrompt(canvasDir, payload, {
          appRoot, repoRoot: resolvedRepo, allowAi, dryRun: false, singleActiveCanvas, maxGestureAgeMs, decipherRunner, onUpdated,
        })
        results.push({ file: name, ...result })
      }
    } finally {
      await rm(claimedFile, { force: true }).catch(() => {})
    }
  }
  return results
}

export function startPromptWatcher({
  canvasDir, appRoot, stateDir, allowAi = false, onUpdated,
  pollIntervalMs = POLL_INTERVAL_MS, heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS, decipherRunner,
} = {}) {
  let stopped = false
  let busy = false
  let rerun = false
  let heartbeat = null
  let repoRoot = null
  let pendingWatcher = null
  let debounceTimer = null

  async function init() {
    const paths = await ensureInboxDirs(stateDir)
    await sweepStaleInbox(stateDir).catch(() => {})
    repoRoot = appRoot ? await resolveGitRepoRoot(appRoot) : null
    if (stopped) return
    heartbeat = createCanvasHeartbeat(canvasDir, { stateDir, appRoot, repoRoot })
    await heartbeat.refresh()
    if (stopped) return
    // The hook renames a finished file into pending/; react at once and keep
    // the interval as a backup for platforms where fs.watch is unreliable.
    try {
      pendingWatcher = watch(paths.pendingDir, () => {
        clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => { void tick() }, WATCH_DEBOUNCE_MS)
      })
      pendingWatcher.on('error', () => { pendingWatcher?.close(); pendingWatcher = null })
      pendingWatcher.unref?.()
    } catch { /* Polling still drains the inbox. */ }
  }

  async function tick() {
    if (stopped) return
    if (busy) { rerun = true; return }
    busy = true
    try {
      await drainPendingPrompts({ canvasDir, appRoot, repoRoot, stateDir, allowAi, decipherRunner, onUpdated })
    } catch { /* Keep background poll quiet and resilient. */ }
    finally {
      busy = false
      if (rerun && !stopped) { rerun = false; void tick() }
    }
  }

  void init().then(() => tick()).catch(() => {})

  const pollTimer = setInterval(() => { void tick() }, pollIntervalMs)
  pollTimer.unref?.()
  const heartbeatTimer = setInterval(() => {
    if (!stopped) void heartbeat?.refresh().catch(() => {})
  }, heartbeatIntervalMs)
  heartbeatTimer.unref?.()

  function removeHeartbeatSync() {
    if (heartbeat?.file) {
      try { rmSync(heartbeat.file, { force: true }) } catch { /* Ignore cleanup race. */ }
    }
  }

  function closeTimers() {
    clearInterval(pollTimer)
    clearInterval(heartbeatTimer)
    clearTimeout(debounceTimer)
    pendingWatcher?.close()
    pendingWatcher = null
  }

  async function stop() {
    if (stopped) return
    stopped = true
    closeTimers()
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    process.off('exit', removeHeartbeatSync)
    await heartbeat?.remove()
  }

  function handleSignal(signal) {
    stopped = true
    closeTimers()
    removeHeartbeatSync()
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
  }

  const onSigint = () => handleSignal('SIGINT')
  const onSigterm = () => handleSignal('SIGTERM')
  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)
  process.once('exit', removeHeartbeatSync)

  return { stop, tick }
}
