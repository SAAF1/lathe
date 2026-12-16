import { randomUUID } from 'node:crypto'
import { appendFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveVariantStore } from './context-docs.mjs'
import { canvasVariants } from './canvas-catalog.mjs'
import { gatheredPhoto } from './gathered-steps.mjs'
import { resolveScreenStore, SCREENS_DIR, screenFrameId, screenTargetId } from './official-screen-marks.mjs'

export const MARKS_FILE = 'marks.json'
export const TRAIL_FILE = 'review-marks.jsonl'
export const MARKS_LIMITS = {
  maxAgentChanged: 5,
  maxUserMarks: 50,
  maxComments: 100,
  maxLabel: 80,
  maxNote: 220,
  maxCommentBody: 1000,
  maxFileBytes: 131072,
}
// The old writer could exceed the cap by one escaped comment plus its metadata.
// Keep those threads readable so a deletion can bring them back under the write limit,
// and allow refresh to stamp `detached` metadata without rejecting a full thread.
export const MAX_LEGACY_FILE_BYTES = MARKS_LIMITS.maxFileBytes + 8 * 1024

// `pin` is a Comment click: a point stored as a tiny rect. Guardrail: see docs/decisions/comment-vs-design-tools.md
export const VALID_SHAPES = new Set(['box', 'arrow', 'line', 'text', 'pin'])
export const VALID_EMOJI_REACTIONS = new Set(['up', 'down', 'heart'])
export const VALID_REACTIONS = new Set(['up', 'down', 'heart', 'cut', 'focus', 'note'])
export const VALID_DISPOSITIONS = new Set(['contender', 'chosen', 'ruled_out'])
export const UUID_PATTERN = /^[\da-f-]{36}$/i
export const DIGEST_PATTERN = /^[0-9a-f]{64}$/

const missing = error => { if (error.code !== 'ENOENT') throw error }
const writeQueues = new Map()

export function withMarksLock(key, task) {
  const prev = writeQueues.get(key) ?? Promise.resolve()
  const next = prev.then(task, task)
  const tail = next.then(() => {}, () => {}).finally(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key)
  })
  writeQueues.set(key, tail)
  return next
}

// `include` names one more target (such as a screen getting its first mark) to fingerprint.
export async function readSnapshotDigests(canvasDir, { include } = {}) {
  const raw = await readFile(join(canvasDir, 'variant-previews.json'), 'utf8').catch(missing)
  const map = new Map()
  try {
    for (const [id, entry] of Object.entries(raw ? JSON.parse(raw) ?? {} : {})) {
      const digest = DIGEST_PATTERN.test(entry?.sharp) ? entry.sharp : DIGEST_PATTERN.test(entry?.small) ? entry.small : null
      if (digest) map.set(id, digest)
    }
  } catch { map.clear() }
  await addMapPhotoDigests(canvasDir, map, include)
  return map
}

// A gathered step or an official screen shows a map screen's photo, so a recapture of
// that screen makes its marks stale. Guardrail: see docs/decisions/gathered-live-screens.md
async function addMapPhotoDigests(canvasDir, digests, include) {
  const sources = new Map()
  for (const row of await canvasVariants(canvasDir).catch(() => [])) if (row.sourceFrame) sources.set(row.id, row.sourceFrame)
  const screens = await readdir(join(canvasDir, SCREENS_DIR)).catch(() => [])
  for (const name of screens) sources.set(screenTargetId(name), name)
  const included = include && screenFrameId(include)
  if (included) sources.set(include, included)
  if (!sources.size) return
  const readJson = name => readFile(join(canvasDir, name), 'utf8').then(JSON.parse).catch(() => null)
  const [map, previews] = await Promise.all([readJson('map.json'), readJson('previews.json')])
  for (const [id, frameId] of sources) {
    const rev = gatheredPhoto(canvasDir, map, previews, frameId)?.rev
    if (rev) digests.set(id, rev)
  }
}

export async function readMarksFile(storeDir) {
  const file = join(storeDir, MARKS_FILE)
  const info = await lstat(file).catch(missing)
  if (!info) return { version: 1, revision: 0, disposition: null, marks: [], comments: [] }
  if (info.isSymbolicLink() || !info.isFile()) throw Error('Expected marks.json to be a regular file.')
  if (info.size > MAX_LEGACY_FILE_BYTES) throw Error('Saved marks file exceeds size limit.')
  const parsed = JSON.parse(await readFile(file, 'utf8'))
  if (parsed?.version !== 1 || !Number.isSafeInteger(parsed.revision) || parsed.revision < 0 || !Array.isArray(parsed.marks)) {
    throw Error('Invalid saved marks.json document.')
  }
  const disposition = parsed.disposition && VALID_DISPOSITIONS.has(parsed.disposition) ? parsed.disposition : null
  const comments = Array.isArray(parsed.comments) ? parsed.comments : []
  // Only official-screen files carry `detached` (written by canvas refresh).
  const detached = parsed.detached && typeof parsed.detached === 'object' ? { detached: parsed.detached } : {}
  return { version: 1, revision: parsed.revision, disposition, marks: parsed.marks, comments, ...detached }
}

export async function saveMarksFile(storeDir, doc, { maxBytes = MARKS_LIMITS.maxFileBytes } = {}) {
  const serialized = JSON.stringify(doc, null, 2) + '\n'
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw Object.assign(Error(`Review thread would exceed ${maxBytes} bytes. Remove a comment or mark to make room.`), { status: 413 })
  }
  await mkdir(storeDir, { recursive: true })
  const file = join(storeDir, MARKS_FILE)
  const temp = `${file}.${randomUUID()}`
  try {
    await writeFile(temp, serialized, { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
}

export async function appendTrailEvent(canvasDir, event) {
  const file = join(canvasDir, TRAIL_FILE)
  const info = await lstat(file).catch(missing)
  if (info && (info.isSymbolicLink() || !info.isFile())) throw Error('Expected review-marks.jsonl to be a regular file.')
  await appendFile(file, JSON.stringify(event) + '\n', { mode: 0o600 })
}

export async function requireScreenStore(canvasDir, variantId) {
  if (screenFrameId(variantId)) return resolveScreenStore(canvasDir, variantId)
  const resolved = await resolveVariantStore(canvasDir, variantId)
  if (resolved.kind === 'flow') throw Error('Marks attach to rendered variants or flow steps (use flowId~stepKey).')
  return resolved
}

export function annotateSnapshotStaleness(doc, currentDigest) {
  return {
    revision: doc.revision,
    disposition: doc.disposition,
    currentSnapshotDigest: currentDigest ?? null,
    marks: doc.marks.map(mark => ({
      ...mark,
      snapshotStale: Boolean(currentDigest && mark.snapshotDigest && mark.snapshotDigest !== currentDigest),
    })),
    comments: doc.comments ?? [],
    ...(doc.detached && { detached: doc.detached }),
  }
}

// sinceAt is the timestamp fallback when the since event id was rotated away.
export async function readReviewTrail(canvasDir, { since, sinceAt, limit = 50 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
    throw Error('Expected --limit to be an integer between 1 and 500.')
  }
  const file = join(canvasDir, TRAIL_FILE)
  const info = await lstat(file).catch(missing)
  if (!info) return { total: 0, returned: 0, truncated: false, events: [] }
  if (info.isSymbolicLink() || !info.isFile()) throw Error('Expected review-marks.jsonl to be a regular file.')
  const raw = await readFile(file, 'utf8')
  const parsed = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try { parsed.push(JSON.parse(line)) } catch { /* Skip truncated or malformed NDJSON line. */ }
  }
  let filtered = parsed
  if (since) {
    const byId = parsed.findIndex(event => event.eventId === since)
    if (byId >= 0) filtered = parsed.slice(byId + 1)
    else {
      const cutoff = typeof sinceAt === 'string' ? sinceAt : since
      filtered = parsed.filter(event => typeof event.at === 'string' && event.at > cutoff)
    }
  } else if (sinceAt) filtered = parsed.filter(event => typeof event.at === 'string' && event.at > sinceAt)
  const events = filtered.length > limit ? filtered.slice(-limit) : filtered
  return { total: filtered.length, returned: events.length, truncated: filtered.length > events.length, events }
}
