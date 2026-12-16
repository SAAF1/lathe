import { cp, readFile, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { copyComponentPhotos } from './component-photo-files.mjs'
import { remapFrameIds } from './frame-id.mjs'
import { atomicWrite, mergeJsonFile } from './json-merge.mjs'
import { validateMap } from './map-validate.mjs'

const captureFile = /^(audit\.json|frame-\d+(?:\.png|-thumb\.webp|-(desktop|tablet|phone)(-hug)?(-2x)?\.webp))$/
const json = async path => JSON.parse(await readFile(path, 'utf8'))

// Replace a saved canvas's mapped screens with a newer capture without detaching
// saved Variants. An anchor whose screen has the same identity in the new capture
// (route, clicks, theme, state) moves to the new stable ID. An anchor with no match
// keeps its old frame record and pictures, so the Variant stays attached.
export async function refreshCanvas(directory, captureDirectory) {
  const root = await realpath(captureDirectory)
  const next = await json(join(root, 'map.json'))
  if (next.capturing) throw Error('Wait for the capture to finish before refreshing a canvas')
  if (!Array.isArray(next.frames)) throw Error('Expected a captured canvas map')
  next.frames = next.frames.map(frame => ({ steps: [], checkpoint: [], ...frame }))
  validateMap(next, { strict: true })
  const current = await json(join(directory, 'map.json'))
  const remap = remapFrameIds(current.frames, next.frames)
  const owners = (await readdir(join(directory, 'variants'), { withFileTypes: true })).filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
  const moved = []
  const detached = new Set()
  for (const owner of owners) {
    const path = join(directory, 'variants', owner.name, 'frame.json')
    const frame = await json(path).catch(() => null)
    if (!frame?.anchor) continue
    const anchor = remap.get(frame.anchor)
    if (anchor) moved.push({ variant: frame.id, from: frame.anchor, to: anchor })
    else detached.add(frame.anchor)
    // A gathered step follows its screen to the new ID. A screen with no match
    // stays as kept history, so the step, its notes and its marks remain.
    // Guardrail: see docs/decisions/gathered-live-screens.md
    let stepsMoved = false
    const steps = frame.steps?.map(step => {
      if (typeof step?.sourceFrame !== 'string') return step
      const sourceFrame = remap.get(step.sourceFrame)
      if (!sourceFrame) { detached.add(step.sourceFrame); return step }
      if (sourceFrame === step.sourceFrame) return step
      stepsMoved = true
      moved.push({ variant: frame.id + '~' + step.key, from: step.sourceFrame, to: sourceFrame })
      return { ...step, sourceFrame }
    })
    if (anchor || stepsMoved) await atomicWrite(path, JSON.stringify({ ...frame, anchor: anchor ?? frame.anchor, ...(steps && { steps }) }))
  }
  const nextIds = new Set(next.frames.map(frame => frame.id))
  const kept = current.frames.filter(frame => detached.has(frame.id) && !nextIds.has(frame.id))
  next.frames.push(...kept)
  validateMap(next, { strict: true })
  for (const name of await readdir(root)) {
    if (captureFile.test(name)) await cp(join(root, name), join(directory, name))
  }
  await copyComponentPhotos(root, directory)
  const freshPreviews = await json(join(root, 'previews.json')).catch(() => ({}))
  const keptIds = new Set(kept.map(frame => frame.id))
  await mergeJsonFile(join(directory, 'previews.json'), existing => ({
    ...Object.fromEntries(Object.entries(existing ?? {}).filter(([id]) => keptIds.has(id))),
    ...freshPreviews,
  }), { fallback: {} })
  // Canvas-level settings (such as variantGroupsPerRow) survive the refresh.
  await atomicWrite(join(directory, 'map.json'), JSON.stringify({ ...current, ...next, frames: next.frames }, null, 2))
  return { moved, kept: kept.map(frame => frame.id) }
}
