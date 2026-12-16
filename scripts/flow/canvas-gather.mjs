// `canvas.mjs gather`: save already-mapped screens as one ordered flow section.
// Nothing is built or served: each step names its map screen in `sourceFrame`.
// Guardrail: see docs/decisions/gathered-live-screens.md
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { resolveManifestContext, stageVariantContext, validateContextInput } from './context-docs.mjs'
import { findBoxes, readVerifiedPositions } from './capture-positions.mjs'
import { gatheredPhoto, gatherRefusal } from './gathered-steps.mjs'
import { formatSpokenRef, pickNextCallsign } from './mark-callsigns.mjs'
import { SECTION_LIMITS, readSectionOrientationFile, setSectionOrientation } from './section-docs.mjs'
import { MARKS_FILE, MARKS_LIMITS, withMarksLock } from './variant-marks-io.mjs'
import { collectUsedCallsigns, validateRect } from './variant-marks.mjs'

export const maxGatheredSteps = 24
const validId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const optionalText = value => value === undefined || typeof value === 'string'
const agentAuthor = { name: 'Lathe', role: 'agent', initials: 'LA' }
const manifestKeys = new Set(['section', 'summary', 'steps', 'context'])
const stepKeys = new Set(['key', 'frameId', 'label', 'note', 'reviewNote', 'sectionPath', 'context', 'marks'])
const findKeys = new Set(['text', 'role', 'cls', 'region', 'kind', 'index', 'group'])

// The caller checks the canvas marker; this module stays free of canvas.mjs so
// the CLI can load it lazily without an import cycle.
export async function gatherFlow(directory, id, anchor, manifest) {
  if (!validId.test(id)) throw Error('Invalid gathered section ID: ' + id)
  const manifestDir = dirname(resolve(manifest))
  const parsed = JSON.parse(await readFile(manifest, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw Error('A gathered section manifest must be a JSON object')
  const extraManifest = Object.keys(parsed).filter(name => !manifestKeys.has(name))
  if (extraManifest.length) throw Error(`Unsupported manifest fields: ${extraManifest.join(', ')}`)
  const { section: rawSection, summary: rawSummary, steps, context: flowContext } = parsed
  const section = typeof rawSection === 'string' ? rawSection.trim() : ''
  if (!section || !Array.isArray(steps) || !steps.length)
    throw Error('A gathered section needs a section name and an ordered list of steps')
  if (steps.length > maxGatheredSteps) throw Error(`Gather at most ${maxGatheredSteps} screens at a time`)
  const summary = validateSummary(rawSummary)
  // Never overwrite an existing or unreadable section summary file.
  let prior = null
  if (summary !== undefined) {
    try { prior = await readSectionOrientationFile(directory, section) }
    catch (error) { throw Error(`Existing summary file for section ${JSON.stringify(section)} could not be read: ${error.message}`) }
  }
  if (prior?.problem && prior.problem !== summary)
    throw Error(`Section ${JSON.stringify(section)} already has a different summary: ${JSON.stringify(prior.problem)}. Leave "summary" out or change it with "canvas.mjs section set".`)
  const map = JSON.parse(await readFile(join(directory, 'map.json'), 'utf8'))
  const frames = new Map((map.frames ?? []).map(frame => [frame.id, frame]))
  if (!frames.has(anchor)) throw Error('Unknown anchor frame')
  const keys = new Set()
  const stepContexts = {}
  const stepMarks = new Map()
  const entries = []
  for (const step of steps) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) throw Error('Each gathered step must be an object')
    const extraStep = Object.keys(step).filter(name => !stepKeys.has(name))
    if (extraStep.length) throw Error(`Gathered step ${step.key ?? ''} has unsupported fields: ${extraStep.join(', ')}`)
    const { key, frameId, label, note, reviewNote, sectionPath, context, marks } = step
    if (typeof key !== 'string' || !validId.test(key) || keys.has(key.toLowerCase()))
      throw Error('Invalid or duplicate gathered step: ' + key)
    if ((label !== undefined && (typeof label !== 'string' || !label.trim())) || !optionalText(note) || !optionalText(reviewNote))
      throw Error('Invalid label or note for ' + key)
    if (sectionPath !== undefined && (!Array.isArray(sectionPath) || sectionPath.length > 8 ||
        sectionPath.some(name => typeof name !== 'string' || !name.trim()))) throw Error('Invalid section path for ' + key)
    const source = typeof frameId === 'string' ? frames.get(frameId) : undefined
    const refusal = gatherRefusal(source, map)
    if (refusal) throw Error(`Screen ${JSON.stringify(frameId)} for ${key} ${refusal}`)
    keys.add(key.toLowerCase())
    if (marks !== undefined) stepMarks.set(key, validateMarks(marks, key))
    if (context !== undefined) stepContexts[key] = validateRaw(await resolveManifestContext(context, manifestDir))
    entries.push({ key, label: label ?? source.label ?? source.route, route: source.route, note, reviewNote, sectionPath, sourceFrame: frameId })
  }
  const previews = await readFile(join(directory, 'previews.json'), 'utf8').then(JSON.parse).catch(() => null)
  await resolveFindMarks(directory, map, previews, entries, stepMarks)
  const raw = flowContext === undefined ? undefined : validateRaw(await resolveManifestContext(flowContext, manifestDir))
  const variants = join(directory, 'variants')
  if (await stat(join(variants, id)).catch(() => null)) throw Error('A saved frame already uses ID ' + id)
  const record = { id, anchor, label: section, route: entries[0].route, section, steps: entries, checkpoint: [], created: Date.now() }
  const created = new Map()
  // Marks are staged with frame.json and land in the same rename.
  await withMarksLock(directory, async () => {
    const stage = await mkdtemp(join(variants, '.gathering-'))
    try {
      for (const { key } of entries) await mkdir(join(stage, 'steps', key), { recursive: true })
      await writeFile(join(stage, 'frame.json'), JSON.stringify(record))
      if (raw !== undefined) await stageVariantContext(stage, { id, kind: 'flow', anchor }, raw)
      for (const [key, text] of Object.entries(stepContexts)) {
        await stageVariantContext(join(stage, 'steps', key), { id: `${id}~${key}`, kind: 'step', anchor }, text)
      }
      if (stepMarks.size) {
        const used = await collectUsedCallsigns(directory)
        for (const entry of entries) {
          const boxes = stepMarks.get(entry.key)
          if (!boxes?.length) continue
          const doc = agentMarksDoc(boxes, entry.label, gatheredPhoto(directory, map, previews, entry.sourceFrame)?.rev ?? null, used)
          const serialized = JSON.stringify(doc, null, 2) + '\n'
          if (Buffer.byteLength(serialized, 'utf8') > MARKS_LIMITS.maxFileBytes) throw Error('Marks for ' + entry.key + ' are too large to save')
          await writeFile(join(stage, 'steps', entry.key, MARKS_FILE), serialized, { mode: 0o600 })
          created.set(entry.key, doc.marks.map((mark, index) => ({ id: mark.id, callsign: mark.callsign, commentId: doc.comments[index].id })))
        }
      }
      await rename(stage, join(variants, id))
    } finally { await rm(stage, { recursive: true, force: true }) }
  })
  const result = {
    id, anchor,
    steps: entries.map(({ key, sourceFrame }) => ({ id: `${id}~${key}`, sourceFrame, ...(created.has(key) && { marks: created.get(key) }) })),
  }
  if (summary === undefined) return result
  // Section docs live outside variants/<id>, so the summary is written after
  // the section is saved. A failure here leaves the saved section in place.
  try {
    await setSectionOrientation(directory, section, { problem: summary, explored: prior?.explored ?? undefined })
    result.summary = { saved: true, text: summary }
  } catch (error) {
    result.summary = { saved: false, text: summary, error: `The section was saved, but its summary was not: ${error.message}` }
  }
  return result
}

function validateSummary(value) {
  if (value === undefined) return undefined
  const clean = typeof value === 'string' ? value.trim() : ''
  if (!clean || /[\r\n]/.test(clean)) throw Error('A gathered section summary must be one non-empty line')
  if (clean.length > SECTION_LIMITS.maxProblem) throw Error(`A gathered section summary has ${clean.length}/${SECTION_LIMITS.maxProblem} characters`)
  return clean
}

// Each box needs where it sits on the screen photo (a rect, or a find query resolved against the
// screen's saved positions) and what to say about it.
function validateMarks(marks, key) {
  if (!Array.isArray(marks)) throw Error('Marks for ' + key + ' must be a list of { rect, comment } or { find, comment } boxes')
  if (marks.length > MARKS_LIMITS.maxAgentChanged) throw Error(`Put at most ${MARKS_LIMITS.maxAgentChanged} boxes on ${key}`)
  return marks.map((mark, index) => {
    const where = `Box ${index + 1} on ${key}`
    if (!mark || typeof mark !== 'object' || Array.isArray(mark)) throw Error(where + ' must be { rect, comment } or { find, comment }')
    const extra = Object.keys(mark).filter(name => name !== 'rect' && name !== 'find' && name !== 'comment')
    if (extra.length) throw Error(`${where} has unsupported fields: ${extra.join(', ')}. Use rect or find, and comment`)
    const hasRect = mark.rect !== undefined && mark.rect !== null, hasFind = mark.find !== undefined && mark.find !== null
    if (hasRect === hasFind) throw Error(`${where} needs exactly one of rect [x, y, w, h] or find { text, role, ... }`)
    let rect, find
    if (hasFind) find = validateFind(mark.find, where, true)
    else try { rect = validateRect(mark.rect) } catch (error) { throw Error(`${where}: ${error.message}`) }
    const comment = typeof mark.comment === 'string' ? mark.comment.trim() : ''
    if (!comment) throw Error(where + ' needs a comment')
    if (comment.length > MARKS_LIMITS.maxCommentBody) throw Error(`${where} comment has ${comment.length}/${MARKS_LIMITS.maxCommentBody} characters`)
    return { rect, find, comment, where }
  })
}

function validateFind(find, where, top) {
  if (!find || typeof find !== 'object' || Array.isArray(find)) throw Error(where + ': find must be an object such as { "text": "Search", "role": "textbox" }')
  const extra = Object.keys(find).filter(name => !findKeys.has(name) || (!top && name === 'group'))
  if (extra.length) throw Error(`${where}: find has unsupported fields: ${extra.join(', ')}. Use text, role, cls, region, kind, index${top ? ' or group' : ''}`)
  for (const name of ['role', 'cls', 'region', 'kind']) {
    if (find[name] !== undefined && (typeof find[name] !== 'string' || !find[name])) throw Error(`${where}: find.${name} must be a non-empty string`)
  }
  const text = find.text
  if (text !== undefined && !(typeof text === 'string' && text) && !(text && typeof text === 'object' && Object.keys(text).join() === 'contains' && typeof text.contains === 'string' && text.contains))
    throw Error(`${where}: find.text must be the exact visible text or { "contains": "part" }`)
  if (find.index !== undefined && (!Number.isSafeInteger(find.index) || find.index < 0)) throw Error(`${where}: find.index must be a whole number from 0`)
  if (find.group !== undefined) {
    if (!Array.isArray(find.group) || find.group.length < 2 || find.group.length > 8) throw Error(`${where}: find.group must list 2 to 8 queries`)
    if (Object.keys(find).length > 1) throw Error(`${where}: find.group cannot be combined with other find fields`)
    find.group.forEach((part, i) => validateFind(part, `${where} group part ${i + 1}`, false))
  } else if (!Object.keys(find).some(name => name !== 'index')) throw Error(`${where}: find needs at least one of text, role, cls, region or kind`)
  return find
}

// [x, y, w, h] in CSS pixels to a normalized rect, padded and kept inside the photo.
export function normalizedRect([x, y, w, h], { width, height }, pad = 0) {
  const x0 = Math.max(0, x - pad), y0 = Math.max(0, y - pad)
  const x1 = Math.min(width, x + w + pad), y1 = Math.min(height, y + h + pad)
  return [x0 / width, y0 / height, (x1 - x0) / width, (y1 - y0) / height].map(n => Math.round(n * 10000) / 10000)
}

const findLabel = find => JSON.stringify(find)
function resolveOne(doc, find, where, frameId) {
  const { index, ...query } = find
  const hits = findBoxes(doc, query)
  if (!hits.length) throw Error(`${where}: No visible match for ${findLabel(find)} on ${frameId} — check that the element is actually visible in that screen's photo (canvas.mjs find)`)
  if (index !== undefined) {
    if (index >= hits.length) throw Error(`${where}: find.index ${index} is past the ${hits.length} matches for ${findLabel(query)} on ${frameId}`)
    return hits[index].box
  }
  if (hits.length > 1) {
    const sample = hits.slice(0, 3).map((hit, i) => `#${i} ${JSON.stringify(hit.item.x ?? hit.item.n ?? hit.item.t)} at ${JSON.stringify(normalizedRect(hit.box, doc.viewport))}`).join('; ')
    throw Error(`${where}: ${findLabel(find)} is ambiguous on ${frameId}: ${hits.length} matches (${sample}). Narrow the query or add "index"`)
  }
  return hits[0].box
}

// Resolves every find mark before anything is written; a missing, stale, empty or ambiguous find refuses the gather.
async function resolveFindMarks(directory, map, previews, entries, stepMarks) {
  const verified = new Map()
  for (const entry of entries) {
    for (const mark of stepMarks.get(entry.key) ?? []) {
      if (mark.find) {
        const frameId = entry.sourceFrame
        if (!verified.has(frameId)) verified.set(frameId, await readVerifiedPositions(directory, map, previews, frameId))
        const positions = verified.get(frameId)
        if (positions.status === 'missing') throw Error(`${mark.where}: screen ${frameId} has no saved positions. Recapture that screen first, or use a rect`)
        if (positions.status === 'stale') throw Error(`${mark.where}: the photo of ${frameId} changed since its positions were measured. Recapture that screen first, or use a rect`)
        const { doc } = positions
        const boxes = mark.find.group ? mark.find.group.map((part, i) => resolveOne(doc, part, `${mark.where} group part ${i + 1}`, frameId)) : [resolveOne(doc, mark.find, mark.where, frameId)]
        const x = Math.min(...boxes.map(b => b[0])), y = Math.min(...boxes.map(b => b[1]))
        const box = [x, y, Math.max(...boxes.map(b => b[0] + b[2])) - x, Math.max(...boxes.map(b => b[1] + b[3])) - y]
        mark.rect = validateRect(normalizedRect(box, doc.viewport, mark.find.group ? 4 : 0))
      }
      delete mark.find
      delete mark.where
    }
  }
}

// Same shape addVariantMark and addVariantComment save; callsigns stay unique across the canvas.
function agentMarksDoc(boxes, label, snapshotDigest, used) {
  const createdAt = new Date().toISOString()
  const marks = [], comments = []
  for (const { rect, comment } of boxes) {
    const callsign = pickNextCallsign(used)
    used.add(callsign)
    const mark = { id: randomUUID(), callsign, spokenRef: formatSpokenRef(label, callsign), source: 'agent', kind: 'changed', shape: 'box', rect, snapshotDigest, createdAt }
    marks.push(mark)
    comments.push({ id: randomUUID(), parentId: null, author: agentAuthor, body: comment, markId: mark.id, reactions: [], createdAt })
  }
  return { version: 1, revision: 1, disposition: null, marks, comments }
}

function validateRaw(text) {
  validateContextInput(text)
  return text
}
