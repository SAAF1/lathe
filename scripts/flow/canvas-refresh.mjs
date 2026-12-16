import { randomUUID } from 'node:crypto'
import { cp, mkdir, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { copyComponentPhotos } from './component-photo-files.mjs'
import { VALID_ID } from './context-docs.mjs'
import { frameKeyOf, remapFrameIds } from './frame-id.mjs'
import { atomicWrite, mergeJsonFile } from './json-merge.mjs'
import { validateMap } from './map-validate.mjs'
import { SCREENS_DIR, screenLabel } from './official-screen-marks.mjs'
import { MAX_LEGACY_FILE_BYTES, readMarksFile, saveMarksFile, withMarksLock } from './variant-marks-io.mjs'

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
  const variantWrites = []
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
    if (anchor || stepsMoved) variantWrites.push({ path, body: JSON.stringify({ ...frame, anchor: anchor ?? frame.anchor, ...(steps && { steps }) }) })
  }
  const nextIds = new Set(next.frames.map(frame => frame.id))
  const kept = current.frames.filter(frame => detached.has(frame.id) && !nextIds.has(frame.id))
  next.frames.push(...kept)
  validateMap(next, { strict: true })
  // Read and validate every official-screen marks file before writing variants, previews or map.json
  // so a corrupt marks file never leaves the canvas half-updated.
  const screenPlan = await planScreenFeedback(directory, current.frames, next.frames, remap)
  for (const write of variantWrites) await atomicWrite(write.path, write.body)
  const screens = await withMarksLock(directory, () => applyScreenFeedback(directory, screenPlan))
  for (const name of await readdir(root)) {
    if (captureFile.test(name)) await cp(join(root, name), join(directory, name))
  }
  await copyComponentPhotos(root, directory)
  // Positions are local-only, keyed by frame ID: fresh files come forward, kept screens keep theirs,
  // and files for screens that no longer exist are removed.
  await cp(join(root, 'positions'), join(directory, 'positions'), { recursive: true }).catch(error => { if (error.code !== 'ENOENT') throw error })
  const liveIds = new Set(next.frames.map(frame => frame.id))
  for (const name of await readdir(join(directory, 'positions')).catch(() => [])) {
    if (name.endsWith('.json') && !liveIds.has(name.slice(0, -5))) await rm(join(directory, 'positions', name), { force: true })
  }
  const freshPreviews = await json(join(root, 'previews.json')).catch(() => ({}))
  const keptIds = new Set(kept.map(frame => frame.id))
  await mergeJsonFile(join(directory, 'previews.json'), existing => ({
    ...Object.fromEntries(Object.entries(existing ?? {}).filter(([id]) => keptIds.has(id))),
    ...freshPreviews,
  }), { fallback: {} })
  // Canvas-level settings (such as variantGroupsPerRow) survive the refresh.
  await atomicWrite(join(directory, 'map.json'), JSON.stringify({ ...current, ...next, frames: next.frames }, null, 2))
  return { moved, kept: kept.map(frame => frame.id), ...(screens.moved.length || screens.detached.length ? { screens } : {}) }
}

const exists = path => stat(path).then(() => true, () => false)

// Official-screen feedback (screens/<frameId>/marks.json) follows its screen to the new ID.
// A screen that left the map keeps every mark and comment, flagged `detached` with its old
// label, route and identity key, and a later refresh that captures it again reattaches it.
// Guardrail: see docs/decisions/official-screen-feedback.md
async function planScreenFeedback(directory, currentFrames, nextFrames, remap) {
  const root = join(directory, SCREENS_DIR)
  const names = (await readdir(root, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isDirectory() && VALID_ID.test(entry.name)).map(entry => entry.name)
  if (!names.length) return { root, plans: [], oldById: new Map() }
  const oldById = new Map(currentFrames.map(frame => [frame.id, frame]))
  const nextIds = new Set(nextFrames.map(frame => frame.id))
  const byKey = new Map(nextFrames.map(frame => [frameKeyOf(frame), frame.id]))
  const plans = []
  for (const name of names) {
    const doc = await readMarksFile(join(root, name))
    const to = remap.get(name) ?? (nextIds.has(name) ? name : (doc.detached?.frameKey && byKey.get(doc.detached.frameKey)) || null)
    plans.push({ name, doc, to })
  }
  return { root, plans, oldById }
}

function detachedMeta(frame, name) {
  return {
    at: new Date().toISOString(),
    label: frame ? screenLabel(frame) : name,
    route: frame?.route ?? null,
    ...(frame && !frame.recorded && { frameKey: frameKeyOf(frame) }),
  }
}

async function applyScreenFeedback(directory, { root, plans, oldById }) {
  const result = { moved: [], detached: [] }
  if (!plans.length) return result
  // Move every relocating folder aside first, so swapped or chained IDs never overwrite each other.
  const staging = join(root, '.refresh-' + randomUUID())
  const moving = plans.filter(plan => plan.to && plan.to !== plan.name)
  const staged = new Set()
  if (moving.length) await mkdir(staging)
  try {
    for (const plan of moving) {
      await rename(join(root, plan.name), join(staging, plan.name))
      staged.add(plan.name)
    }
    const clean = ({ detached: _detached, ...doc }) => doc
    const detachOpts = { maxBytes: MAX_LEGACY_FILE_BYTES }
    // Folders that stay put settle first; a move then reads its target fresh from disk.
    for (const plan of [...plans.filter(item => !moving.includes(item)), ...moving]) {
      const { name, doc, to } = plan
      if (!to) {
        if (doc.detached) continue
        const detached = detachedMeta(oldById.get(name), name)
        await saveMarksFile(join(root, name), { ...doc, revision: doc.revision + 1, detached }, detachOpts)
        result.detached.push(name)
        continue
      }
      if (to === name) {
        if (doc.detached) await saveMarksFile(join(root, name), { ...clean(doc), revision: doc.revision + 1 }, detachOpts)
        continue
      }
      const target = join(root, to)
      if (await exists(target)) {
        // Two old screens with one identity: keep both threads on the surviving screen.
        const kept = await readMarksFile(target)
        const union = (a, b) => [...a, ...b.filter(item => !a.some(other => other.id === item.id))]
        try {
          await saveMarksFile(target, { ...clean(kept), revision: Math.max(kept.revision, doc.revision) + 1,
            marks: union(kept.marks, doc.marks), comments: union(kept.comments, doc.comments) })
        } catch (error) {
          // Too large to merge: put the thread back under its old ID as detached with full identity.
          if (error.status !== 413 || await exists(join(root, name))) throw error
          await rename(join(staging, name), join(root, name))
          staged.delete(name)
          const detached = detachedMeta(oldById.get(name), name)
          await saveMarksFile(join(root, name), { ...doc, revision: doc.revision + 1, detached }, detachOpts)
          result.detached.push(name)
          continue
        }
        await rm(join(staging, name), { recursive: true, force: true })
        staged.delete(name)
      } else {
        await rename(join(staging, name), target)
        staged.delete(name)
        if (doc.detached) await saveMarksFile(target, { ...clean(doc), revision: doc.revision + 1 }, detachOpts)
      }
      result.moved.push({ from: name, to })
    }
  } catch (error) {
    // Never strand feedback inside a hidden .refresh-* folder on any failure.
    for (const name of [...staged]) {
      if (!await exists(join(root, name))) await rename(join(staging, name), join(root, name)).catch(() => {})
    }
    throw error
  } finally {
    if (moving.length) await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
  return result
}
