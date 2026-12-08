// Only canvases prepared for pictured previews opt into refreshing them on save.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

function startWorker(directory, ids) {
  return spawn(process.execPath, [fileURLToPath(new URL('./prepare-variant-previews.mjs', import.meta.url)),
    directory, '--step', ...ids], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
}

export function queueVariantCapture(directory, publish, start = startWorker) {
  const pending = new Map()
  let timer
  let wakeAt = Infinity
  let child

  function schedule(dueAt) {
    if (child || dueAt >= wakeAt) return
    clearTimeout(timer)
    wakeAt = dueAt
    timer = setTimeout(run, Math.max(0, dueAt - Date.now()))
  }

  function run() {
    wakeAt = Infinity
    const now = Date.now()
    const ids = []
    let earliest = Infinity
    for (const [id, dueAt] of pending) {
      if (dueAt <= now) {
        ids.push(id)
        pending.delete(id)
        if (ids.length === 16) break
      } else earliest = Math.min(earliest, dueAt)
    }
    if (!ids.length) return schedule(earliest)
    child = start(directory, ids)
    child.on('message', message => { if (message === 'saved') publish() })
    child.on('error', error => console.error('Could not refresh variant preview:', error.message))
    child.once('close', () => {
      child = undefined
      run()
    })
  }
  process.once('exit', () => child?.kill())
  return (id, reason) => {
    if (!existsSync(join(directory, 'variant-previews.json')) &&
        !existsSync(join(directory, 'variant-previews', 'steps'))) return
    if (reason === 'publish' && pending.has(id)) return
    const dueAt = Date.now() + (reason === 'edit' ? 4000 : 700)
    pending.set(id, dueAt)
    schedule(dueAt)
  }
}
