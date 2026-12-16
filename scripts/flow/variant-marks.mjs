import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { listVariantStores } from './context-docs.mjs'
import { formatSpokenRef, pickNextCallsign } from './mark-callsigns.mjs'
import { listScreenStores } from './official-screen-marks.mjs'
import {
  DIGEST_PATTERN, MARKS_FILE, MARKS_LIMITS, TRAIL_FILE, UUID_PATTERN, VALID_DISPOSITIONS,
  VALID_EMOJI_REACTIONS, VALID_REACTIONS, VALID_SHAPES, annotateSnapshotStaleness, appendTrailEvent,
  readMarksFile, readReviewTrail, readSnapshotDigests, requireScreenStore, saveMarksFile, withMarksLock,
} from './variant-marks-io.mjs'

export {
  MARKS_FILE, MARKS_LIMITS, TRAIL_FILE, VALID_DISPOSITIONS, VALID_EMOJI_REACTIONS,
  VALID_REACTIONS, VALID_SHAPES, readReviewTrail, readSnapshotDigests,
}

function cleanOptionalText(name, value, max) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw Error(`Expected "${name}" to be a string.`)
  const clean = value.trim()
  if (!clean) return null
  if (/[\r\n]/.test(clean)) throw Error(`"${name}" must be a single line.`)
  if (clean.length > max) throw Error(`"${name}" has ${clean.length}/${max} chars.`)
  return clean
}

export function validateRect(rect) {
  if (rect === undefined || rect === null) return null
  if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(n => typeof n === 'number' && Number.isFinite(n))) {
    throw Error('Expected rect to be [x, y, w, h] of finite numbers.')
  }
  const [x, y, w, h] = rect
  if (x < 0 || x > 1 || y < 0 || y > 1 || w <= 0 || w > 1 || h <= 0 || h > 1 || x + w > 1.001 || y + h > 1.001) {
    throw Error('Expected normalized rect [x, y, w, h] inside [0, 1].')
  }
  return [x, y, w, h].map(n => Math.round(n * 10000) / 10000)
}

export function validatePoints(points) {
  if (points === undefined || points === null) return null
  if (!Array.isArray(points) || points.length !== 4 || !points.every(n => typeof n === 'number' && Number.isFinite(n))) {
    throw Error('Expected points to be [x1, y1, x2, y2] of finite numbers.')
  }
  const [x1, y1, x2, y2] = points
  if ([x1, y1, x2, y2].some(n => n < 0 || n > 1)) throw Error('Expected normalized points [x1, y1, x2, y2] inside [0, 1].')
  if (Math.hypot(x2 - x1, y2 - y1) < 0.005) throw Error('Expected segment endpoints to be distinct.')
  return [x1, y1, x2, y2].map(n => Math.round(n * 10000) / 10000)
}

function rectFromPoints([x1, y1, x2, y2]) {
  const minX = Math.min(x1, x2), minY = Math.min(y1, y2)
  const w = Math.max(Math.abs(x2 - x1), 0.005), h = Math.max(Math.abs(y2 - y1), 0.005)
  return [Math.min(minX, 1 - w), Math.min(minY, 1 - h), Math.min(w, 1), Math.min(h, 1)].map(n => Math.round(n * 10000) / 10000)
}

function validateDigest(digest) {
  if (digest === undefined || digest === null || digest === '') return null
  if (typeof digest !== 'string' || !DIGEST_PATTERN.test(digest)) throw Error('Expected snapshotDigest to be a 64-character hex digest.')
  return digest
}

export async function readVariantMarks(canvasDir, variantId, { snapshotMap } = {}) {
  const { storeDir } = await requireScreenStore(canvasDir, variantId)
  const [doc, digests] = await Promise.all([readMarksFile(storeDir), snapshotMap ?? readSnapshotDigests(canvasDir, { include: variantId })])
  return annotateSnapshotStaleness(doc, digests.get(variantId) ?? null)
}

// Official screens with saved feedback, shaped like review-context variant rows so the
// Feedback rail and voice context read them alongside variants.
export async function listScreenFeedback(canvasDir, { snapshotMap } = {}) {
  const [stores, digests] = await Promise.all([listScreenStores(canvasDir), snapshotMap ?? readSnapshotDigests(canvasDir)])
  return Promise.all(stores.map(async ({ storeDir, entry }) => {
    const doc = await readMarksFile(storeDir).catch(() => null)
    const state = doc ? annotateSnapshotStaleness(doc, digests.get(entry.id) ?? null) : { marks: [], comments: [], invalidMarks: true }
    return {
      ...state, id: entry.id, kind: 'screen', frameId: entry.frameId, label: entry.label, route: entry.route,
      detached: entry.detached ?? null,
    }
  }))
}

export async function collectUsedCallsigns(canvasDir) {
  const used = new Set()
  const [variantStores, screenStores, trail, rawSketches] = await Promise.all([
    listVariantStores(canvasDir, { includeFlows: false }),
    listScreenStores(canvasDir),
    readReviewTrail(canvasDir, { limit: 500 }).catch(() => ({ events: [] })),
    readFile(join(canvasDir, 'sketches.json'), 'utf8').catch(() => null),
  ])
  for (const event of trail.events) if (event.callsign) used.add(event.callsign)
  if (rawSketches) {
    try {
      const parsed = JSON.parse(rawSketches)
      for (const obj of parsed?.objects ?? []) if (typeof obj?.callsign === 'string' && obj.callsign) used.add(obj.callsign)
    } catch { /* ignore malformed sketch file */ }
  }
  const docs = await Promise.all([...variantStores, ...screenStores].map(store => readMarksFile(store.storeDir).catch(() => ({ marks: [] }))))
  for (const doc of docs) for (const mark of doc.marks) if (mark.callsign) used.add(mark.callsign)
  return used
}

export async function addVariantMark(canvasDir, variantId, input) {
  return withMarksLock(canvasDir, async () => {
    const { storeDir, entry } = await requireScreenStore(canvasDir, variantId)
    if (entry.detached) throw Error('This screen is no longer in the map; its saved feedback is kept read-only for new marks.')
    const source = input?.source === 'agent' ? 'agent' : 'user'
    const kind = source === 'agent' ? 'changed' : 'reaction'
    if (input?.kind && input.kind !== kind) throw Error(`Mark source "${source}" requires kind "${kind}".`)
    const rawShape = input?.shape ?? null
    if (rawShape !== null && !VALID_SHAPES.has(rawShape)) throw Error(`Expected shape to be one of: ${[...VALID_SHAPES].join(', ')}.`)
    const points = validatePoints(input?.points)
    let rect = validateRect(input?.rect)
    const shape = rawShape ?? (points ? 'arrow' : rect ? 'box' : null)
    if ((shape === 'arrow' || shape === 'line') && !points) throw Error(`Mark shape "${shape}" requires normalized points [x1, y1, x2, y2].`)
    if (points && !rect) rect = rectFromPoints(points)
    if (kind === 'changed' && !rect) throw Error('Agent "changed" mark requires a normalized rect [x, y, w, h].')

    let reaction = null
    if (kind === 'reaction') {
      if (input?.reaction !== undefined && input?.reaction !== null && input?.reaction !== '') {
        if (typeof input.reaction !== 'string' || !VALID_REACTIONS.has(input.reaction)) {
          throw Error(`Expected reaction to be one of: ${[...VALID_REACTIONS].join(', ')}.`)
        }
        reaction = input.reaction
      } else if (!rect && !points) {
        throw Error(`Expected reaction to be one of: ${[...VALID_REACTIONS].join(', ')}.`)
      }
    }
    if (input?.intent != null && input.intent !== 'comment') throw Error('Expected intent to be "comment".')
    const intent = shape === 'pin' || input?.intent === 'comment' ? 'comment' : null
    if (shape === 'pin' && !rect) throw Error('Mark shape "pin" requires a normalized rect [x, y, w, h].')
    const label = cleanOptionalText('label', input?.label, MARKS_LIMITS.maxLabel)
    const note = cleanOptionalText('note', input?.note, MARKS_LIMITS.maxNote)
    const [digests, doc, usedCallsigns] = await Promise.all([
      readSnapshotDigests(canvasDir, { include: variantId }), readMarksFile(storeDir), collectUsedCallsigns(canvasDir),
    ])
    const snapshotDigest = validateDigest(input?.snapshotDigest) ?? digests.get(variantId) ?? null
    const existingCount = doc.marks.filter(item => item.kind === kind).length
    const cap = kind === 'changed' ? MARKS_LIMITS.maxAgentChanged : MARKS_LIMITS.maxUserMarks
    if (existingCount >= cap) {
      throw Error(`Variant already has ${existingCount}/${cap} ${kind === 'changed' ? 'agent "changed" highlights' : 'user marks'}.`)
    }

    const callsign = pickNextCallsign(usedCallsigns, input?.callsign)
    const spokenRef = formatSpokenRef(entry.label, callsign)
    const now = new Date().toISOString()
    const mark = {
      id: randomUUID(), callsign, spokenRef, source, kind,
      ...(shape ? { shape } : {}), ...(intent ? { intent } : {}), ...(reaction ? { reaction } : {}), rect,
      ...(points ? { points } : {}), snapshotDigest,
      ...(label ? { label } : {}), ...(note ? { note } : {}), createdAt: now,
    }
    const next = { ...doc, revision: doc.revision + 1, marks: [...doc.marks, mark] }
    await saveMarksFile(storeDir, next)
    if (source === 'user') {
      await appendTrailEvent(canvasDir, {
        eventId: randomUUID(), at: now, action: 'add', variantId, variantLabel: entry.label, section: entry.section,
        markId: mark.id, callsign, spokenRef, ...(shape ? { shape } : {}), ...(intent ? { intent } : {}), reaction: mark.reaction ?? null,
        rect: mark.rect, ...(points ? { points } : {}), ...(label ? { label } : {}), ...(note ? { note } : {}),
      })
    }
    return { mark, state: annotateSnapshotStaleness(next, digests.get(variantId) ?? null) }
  })
}

export async function updateVariantMark(canvasDir, variantId, markId, patch = {}) {
  return withMarksLock(canvasDir, async () => {
    if (typeof markId !== 'string' || !UUID_PATTERN.test(markId)) throw Error('Expected a valid mark UUID.')
    const { storeDir, entry } = await requireScreenStore(canvasDir, variantId)
    const doc = await readMarksFile(storeDir)
    const existing = doc.marks.find(item => item.id === markId)
    if (!existing) throw Error(`Unknown mark ID: ${markId}`)

    let nextReaction = existing.reaction ?? null
    if (Object.hasOwn(patch, 'reaction')) {
      const raw = patch.reaction
      if (raw === null || raw === '') nextReaction = null
      else if (typeof raw === 'string' && VALID_REACTIONS.has(raw)) nextReaction = raw
      else throw Error(`Expected reaction to be one of: ${[...VALID_REACTIONS].join(', ')}, or null.`)
    }
    const hasNote = Object.hasOwn(patch, 'note')
    const nextNote = hasNote ? cleanOptionalText('note', patch.note, MARKS_LIMITS.maxNote) : (existing.note ?? null)
    const updated = { ...existing }
    if (nextReaction) updated.reaction = nextReaction
    else delete updated.reaction
    if (nextNote) updated.note = nextNote
    else delete updated.note

    const next = { ...doc, revision: doc.revision + 1, marks: doc.marks.map(item => (item.id === markId ? updated : item)) }
    await saveMarksFile(storeDir, next)
    await appendTrailEvent(canvasDir, {
      eventId: randomUUID(), at: new Date().toISOString(), action: 'update', variantId, variantLabel: entry.label, section: entry.section,
      markId, ...(updated.callsign ? { callsign: updated.callsign } : {}), ...(updated.spokenRef ? { spokenRef: updated.spokenRef } : {}),
      reaction: nextReaction, ...(hasNote ? { note: nextNote } : {}),
    })
    const digests = await readSnapshotDigests(canvasDir)
    return { mark: updated, state: annotateSnapshotStaleness(next, digests.get(variantId) ?? null) }
  })
}

export async function deleteVariantMark(canvasDir, variantId, markId) {
  return withMarksLock(canvasDir, async () => {
    if (typeof markId !== 'string' || !UUID_PATTERN.test(markId)) throw Error('Expected a valid mark UUID.')
    const { storeDir, entry } = await requireScreenStore(canvasDir, variantId)
    const doc = await readMarksFile(storeDir)
    const removed = doc.marks.find(item => item.id === markId)
    if (!removed) throw Error(`Unknown mark ID: ${markId}`)
    const next = { ...doc, revision: doc.revision + 1, marks: doc.marks.filter(item => item.id !== markId) }
    await saveMarksFile(storeDir, next)
    if (removed.source === 'user') {
      await appendTrailEvent(canvasDir, {
        eventId: randomUUID(), at: new Date().toISOString(), action: 'delete', variantId, variantLabel: entry.label, section: entry.section,
        markId, ...(removed.callsign ? { callsign: removed.callsign } : {}), ...(removed.spokenRef ? { spokenRef: removed.spokenRef } : {}),
      })
    }
    const digests = await readSnapshotDigests(canvasDir)
    return annotateSnapshotStaleness(next, digests.get(variantId) ?? null)
  })
}

export async function setVariantDisposition(canvasDir, variantId, disposition) {
  return withMarksLock(canvasDir, async () => {
    const clean = disposition === null || disposition === '' ? null : disposition
    if (clean !== null && !VALID_DISPOSITIONS.has(clean)) {
      throw Error(`Expected disposition to be one of: ${[...VALID_DISPOSITIONS].join(', ')}, or null.`)
    }
    const { kind, storeDir, entry } = await requireScreenStore(canvasDir, variantId)
    if (kind === 'screen') throw Error('Official screens have no verdict; set a disposition on a variant.')
    const doc = await readMarksFile(storeDir)
    const next = { ...doc, revision: doc.revision + 1, disposition: clean }
    await saveMarksFile(storeDir, next)
    await appendTrailEvent(canvasDir, {
      eventId: randomUUID(), at: new Date().toISOString(), action: 'disposition', variantId, variantLabel: entry.label, section: entry.section, disposition: clean,
    })
    const digests = await readSnapshotDigests(canvasDir)
    return annotateSnapshotStaleness(next, digests.get(variantId) ?? null)
  })
}
