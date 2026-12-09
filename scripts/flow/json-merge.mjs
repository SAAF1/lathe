import { randomUUID } from 'node:crypto'
import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { setTimeout as pause } from 'node:timers/promises'

export async function atomicWrite(path, bytes) {
  const tmp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(tmp, bytes, { flag: 'wx' })
    await rename(tmp, path)
  } finally { await rm(tmp, { force: true }) }
}

const staleLockMs = 15_000
const chains = new Map()

async function acquire(lock, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const handle = await open(lock, 'wx')
      await handle.writeFile(String(process.pid))
      await handle.close()
      return
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const age = await stat(lock).then(info => Date.now() - info.mtimeMs).catch(() => 0)
      if (age > staleLockMs) await rm(lock, { force: true })
      else if (Date.now() > deadline) throw Error('Timed out waiting for ' + lock)
      else await pause(20)
    }
  }
}

// Read-modify-write a JSON file under a cross-process lock file, so concurrent
// writers (background Pass 2, user recapture) never drop each other's entries.
// `update` receives the current value (or `fallback`) and returns the next value,
// or undefined to leave the file unchanged.
export function mergeJsonFile(path, update, { fallback = null, timeoutMs = 20_000 } = {}) {
  const run = (chains.get(path) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const lock = path + '.lock'
    await acquire(lock, timeoutMs)
    try {
      const current = await readFile(path, 'utf8').then(JSON.parse).catch(() => structuredClone(fallback))
      const next = await update(current)
      if (next !== undefined) await atomicWrite(path, JSON.stringify(next))
      return next
    } finally { await rm(lock, { force: true }) }
  })
  chains.set(path, run)
  void run.finally(() => { if (chains.get(path) === run) chains.delete(path) }).catch(() => {})
  return run
}
