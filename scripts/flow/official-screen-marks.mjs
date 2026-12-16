// Feedback on official mapped screens (map.json frames), stored apart from variants.
// Guardrail: see docs/decisions/official-screen-feedback.md
// Target ID `screen:<frameId>` keeps it distinct from every variant ID (a colon is
// never valid in a variant ID). Files live in screens/<frameId>/marks.json and use
// the same document as variant marks, plus an optional `detached` record that
// canvas refresh writes when the screen leaves the map, so comments are never lost.
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { VALID_ID } from './context-docs.mjs'

export const SCREEN_PREFIX = 'screen:'
export const SCREENS_DIR = 'screens'
const missing = error => { if (error.code !== 'ENOENT') throw error }

export const screenTargetId = frameId => SCREEN_PREFIX + frameId

// The frame ID inside a screen target, or null when the ID names something else.
export function screenFrameId(id) {
  if (typeof id !== 'string' || !id.startsWith(SCREEN_PREFIX)) return null
  const frameId = id.slice(SCREEN_PREFIX.length)
  if (!VALID_ID.test(frameId)) throw Error(`Invalid official screen ID: ${id}`)
  return frameId
}

export const screenLabel = frame => frame.label || frame.title || frame.heading || frame.route || frame.id

async function readDetached(storeDir) {
  const file = join(storeDir, 'marks.json')
  const info = await lstat(file).catch(missing)
  if (!info?.isFile()) return null
  try {
    const detached = JSON.parse(await readFile(file, 'utf8'))?.detached
    return detached && typeof detached === 'object' ? detached : null
  } catch { return null }
}

function makeScreenStore(storeDir, frameId, frame, detached) {
  return {
    kind: 'screen',
    storeDir,
    entry: {
      id: screenTargetId(frameId),
      frameId,
      label: frame ? screenLabel(frame) : (detached?.label || frameId),
      route: (frame ? frame.route : detached?.route) ?? null,
      section: null,
      detached: frame ? null : detached,
    },
  }
}

async function readFrames(canvasDir) {
  const map = JSON.parse(await readFile(join(canvasDir, 'map.json'), 'utf8'))
  return new Map((Array.isArray(map.frames) ? map.frames : []).map(frame => [frame.id, frame]))
}

// A screen resolves while it is in the map, or while refresh has kept it as detached.
export async function resolveScreenStore(canvasDir, id, frames) {
  const frameId = screenFrameId(id)
  if (!frameId) throw Error(`Expected an official screen ID: ${id}`)
  const storeDir = join(canvasDir, SCREENS_DIR, frameId)
  const frame = (frames ?? await readFrames(canvasDir)).get(frameId)
  if (frame) return makeScreenStore(storeDir, frameId, frame, null)
  const detached = await readDetached(storeDir)
  if (!detached) throw Error(`Unknown official screen: ${id}`)
  return makeScreenStore(storeDir, frameId, null, detached)
}

// Every official screen with saved feedback, including detached ones.
export async function listScreenStores(canvasDir) {
  const entries = await readdir(join(canvasDir, SCREENS_DIR), { withFileTypes: true }).catch(missing)
  if (!entries) return []
  const frames = await readFrames(canvasDir).catch(() => new Map())
  const stores = await Promise.all(entries
    .filter(item => item.isDirectory() && VALID_ID.test(item.name))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(item => resolveScreenStore(canvasDir, screenTargetId(item.name), frames).catch(() => null)))
  return stores.filter(Boolean)
}
