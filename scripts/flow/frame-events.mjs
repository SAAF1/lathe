import { watch } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const readJson = path => readFile(path, 'utf8').then(JSON.parse)
// Only fields a streamed card needs; a captured frame's checkpoint can be large.
const cardFields = ({ id, route, label, heading, status, gapReason, image, thumb, steps, checkpoint, checkpointVersion, theme, edgeState, reopenable }) =>
  ({ id, route, label, heading, status, gapReason, image, thumb, steps, checkpoint, checkpointVersion, theme, edgeState, reopenable })

// Server-sent `frames` events for a map that is still being captured. The first
// event carries every frame and preview entry; later events carry only changes.
// map.json and previews.json are replaced atomically by their writers, so a read
// sees either the previous or the next complete file.
export function streamFrameEvents(mapRoot, response) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  const sentFrames = new Map()
  const sentPreviews = new Map()
  let timer
  let running = Promise.resolve()
  async function publish() {
    const map = await readJson(join(mapRoot, 'map.json')).catch(() => null)
    if (!map || response.destroyed) return
    const previews = await readJson(join(mapRoot, 'previews.json')).catch(() => ({}))
    const currentIds = new Set()
    const frames = []
    for (const frame of map.frames ?? []) {
      currentIds.add(frame.id)
      const row = cardFields(frame)
      const signature = JSON.stringify(row)
      if (sentFrames.get(frame.id) === signature) continue
      sentFrames.set(frame.id, signature)
      frames.push(row)
    }
    const removed = []
    for (const id of [...sentFrames.keys()]) {
      if (currentIds.has(id)) continue
      sentFrames.delete(id)
      removed.push(id)
    }
    const changedPreviews = {}
    for (const [id, views] of Object.entries(previews && typeof previews === 'object' ? previews : {})) {
      const signature = JSON.stringify(views)
      if (sentPreviews.get(id) === signature) continue
      sentPreviews.set(id, signature)
      changedPreviews[id] = views
    }
    const capturing = map.capturing === true
    if ((frames.length || removed.length || Object.keys(changedPreviews).length || !capturing) && !response.destroyed && !response.writableEnded) {
      response.write('event: frames\ndata: ' + JSON.stringify({ frames, removed, previews: changedPreviews, capturing }) + '\n\n')
    }
    if (!capturing) close()
  }
  const schedule = () => {
    clearTimeout(timer)
    timer = setTimeout(() => { running = running.then(publish).catch(() => {}) }, 40)
  }
  const watcher = watch(mapRoot, (_, name) => {
    if (!name || /^(?:map|previews)\.json(?:\.|$)/.test(name)) schedule()
  })
  function close() {
    clearTimeout(timer)
    watcher.close()
    if (!response.destroyed) response.end()
  }
  watcher.on('error', close)
  response.on('close', close)
  schedule()
}
