import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { reviewUrl } from '../proposal-context.mjs'
import { canvasActivity } from './canvas-activity.mjs'
import {
  LIMITS, parseContextMarkdown, serializeContextMarkdown, validateContextInput,
} from './context-format.mjs'
import { variantJournal } from './variant-journal.mjs'

export { LIMITS, parseContextMarkdown, serializeContextMarkdown, validateContextInput }
export const CONTEXT_FILE = 'context.md'
export const FRESHNESS_EDITED = 'Inspector edits since this note'

export const VALID_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const missing = error => { if (error.code !== 'ENOENT') throw error }
const readJson = async file => JSON.parse(await readFile(file, 'utf8'))

function buildVariantReviewUrl(origin, entry) {
  if (!origin || !entry?.anchor || !entry?.route) return null
  try {
    const url = new URL(reviewUrl(origin, { frame: entry.anchor, page: entry.route, expanded: true }))
    const hash = new URLSearchParams(url.hash.slice(1))
    // A gathered step's route belongs to its map screen, not its anchor. The
    // anchor alone opens the section; a foreign page would read as missing.
    // Guardrail: see docs/decisions/gathered-live-screens.md
    if (entry.sourceFrame) hash.delete('page')
    hash.set('variant', entry.id)
    url.hash = hash.toString()
    return url.href
  } catch {
    return null
  }
}

// A manifest context is inline markdown with front matter, or a file path
// relative to the manifest.
export async function resolveManifestContext(value, baseDir) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw Error('Expected manifest context to be a markdown string or file path')
  if (value.startsWith('---\n') || value.startsWith('---\r\n')) return value
  return readFile(resolve(baseDir, value), 'utf8')
}

async function readContextFile(storeDir) {
  const file = join(storeDir, CONTEXT_FILE)
  const info = await lstat(file).catch(missing)
  if (!info) return null
  if (info.isSymbolicLink() || !info.isFile()) throw Error('Expected context.md to be a regular file.')
  return readFile(file, 'utf8')
}

export function isValidTargetId(id) {
  if (typeof id !== 'string') return false
  const [owner, step, extra] = id.split('~')
  return extra === undefined && VALID_ID.test(owner) && (step === undefined || VALID_ID.test(step))
}

function makeStore(kind, storeDir, frame, step = null) {
  return {
    kind,
    storeDir,
    entry: {
      id: step ? `${frame.id}~${step.key}` : frame.id,
      anchor: frame.anchor,
      label: step ? step.label : frame.label,
      section: frame.section ?? null,
      route: step ? step.route : frame.route,
      note: (step ? step.note : frame.note) ?? null,
      created: frame.created,
      respondedAt: step ? step.respondedAt : frame.respondedAt,
      ...(typeof step?.sourceFrame === 'string' && { sourceFrame: step.sourceFrame }),
    },
  }
}

export async function resolveVariantStore(canvasDir, id) {
  if (!isValidTargetId(id)) throw Error(`Invalid variant ID: ${id}`)
  const [owner, stepKey] = id.split('~')
  const ownerDir = join(canvasDir, 'variants', owner)
  const frame = await readJson(join(ownerDir, 'frame.json')).catch(missing)
  if (!frame || frame.id !== owner) throw Error(`Unknown saved variant: ${id}`)
  if (stepKey !== undefined) {
    const step = frame.steps?.find(entry => entry.key === stepKey)
    if (!step) throw Error(`Unknown saved flow step: ${id}`)
    return makeStore('step', join(ownerDir, 'steps', stepKey), frame, step)
  }
  return makeStore(frame.steps?.length ? 'flow' : 'variant', ownerDir, frame)
}

export async function listVariantStores(canvasDir, { includeFlows = true } = {}) {
  const entries = await readdir(join(canvasDir, 'variants'), { withFileTypes: true }).catch(missing)
  if (!entries) return []
  const frames = (await Promise.all(
    entries.filter(item => item.isDirectory() && VALID_ID.test(item.name)).map(async item => {
      const ownerDir = join(canvasDir, 'variants', item.name)
      const frame = await readJson(join(ownerDir, 'frame.json')).catch(missing)
      return frame && frame.id === item.name ? { frame, ownerDir } : null
    }),
  )).filter(Boolean).sort((a, b) => a.frame.created - b.frame.created || a.frame.id.localeCompare(b.frame.id))

  const stores = []
  for (const { frame, ownerDir } of frames) {
    if (!frame.steps?.length) {
      stores.push(makeStore('variant', ownerDir, frame))
      continue
    }
    if (includeFlows) stores.push(makeStore('flow', ownerDir, frame))
    for (const step of frame.steps) {
      if (typeof step.key === 'string' && VALID_ID.test(step.key)) {
        stores.push(makeStore('step', join(ownerDir, 'steps', step.key), frame, step))
      }
    }
  }
  return stores
}

function parseDocRevision(value) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
}

export async function stageVariantContext(stageDir, { id, kind = 'variant', anchor, derivedFrom }, rawInput) {
  const validated = validateContextInput(rawInput)
  if (derivedFrom !== undefined && derivedFrom !== null && (!isValidTargetId(derivedFrom) || derivedFrom === id)) {
    throw Error(`Invalid derived_from variant ID: ${derivedFrom}`)
  }
  const now = new Date().toISOString()
  const markdown = serializeContextMarkdown({
    id,
    kind,
    anchor,
    derivedFrom: derivedFrom || undefined,
    docRevision: 0,
    created: now,
    updated: now,
    ...validated,
  })
  await writeFile(join(stageDir, CONTEXT_FILE), markdown, { flag: 'wx', mode: 0o600 })
}

export async function setVariantContext(canvasDir, id, rawInput, { derivedFrom } = {}) {
  const { kind, storeDir, entry } = await resolveVariantStore(canvasDir, id)
  const validated = validateContextInput(rawInput)
  if (derivedFrom !== undefined && derivedFrom !== null && (!isValidTargetId(derivedFrom) || derivedFrom === id)) {
    throw Error(`Invalid derived_from variant ID: ${derivedFrom}`)
  }
  const priorRaw = await readContextFile(storeDir).catch(() => null)
  let prior = null
  if (priorRaw) {
    try { prior = parseContextMarkdown(priorRaw).frontmatter } catch { /* Allow overwriting a corrupt context.md. */ }
  }
  const status = kind === 'flow' ? { revision: 0 } : await variantJournal(storeDir, id).status()
  const now = new Date().toISOString()
  const markdown = serializeContextMarkdown({
    id,
    kind,
    anchor: entry.anchor,
    derivedFrom: derivedFrom ?? (prior?.derived_from && isValidTargetId(prior.derived_from) ? prior.derived_from : undefined),
    docRevision: status.revision,
    created: prior?.created || now,
    updated: now,
    ...validated,
  })
  await mkdir(storeDir, { recursive: true })
  const file = join(storeDir, CONTEXT_FILE)
  const temp = `${file}.${randomUUID()}`
  try {
    await writeFile(temp, markdown, { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
  return getVariantContext(canvasDir, id)
}

async function inspectVariantEntry({ kind, storeDir, entry }, origin, respondedAt) {
  // Gathered steps edit the real app; they have no journal of their own.
  const status = kind === 'flow' || entry.sourceFrame ? { revision: 0, hasEdits: false } : await variantJournal(storeDir, entry.id).status()
  const base = {
    id: entry.id,
    kind,
    label: entry.label,
    section: entry.section,
    anchor: entry.anchor,
    route: entry.route,
    note: entry.note,
    reviewUrl: kind === 'flow' ? null : buildVariantReviewUrl(origin, entry),
    respondedAt,
    currentRevision: status.revision,
    hasEdits: status.hasEdits,
  }
  let raw
  try {
    raw = await readContextFile(storeDir)
  } catch (error) {
    return { ...base, hasContext: false, editsSinceNote: false, freshnessNote: null, invalidContext: error.message, doc: null }
  }
  if (raw === null) {
    return { ...base, hasContext: false, editsSinceNote: false, freshnessNote: null, doc: null }
  }
  try {
    const parsed = parseContextMarkdown(raw)
    const validated = validateContextInput(raw)
    const docRevision = parseDocRevision(parsed.frontmatter.doc_revision)
    const editsSinceNote = status.revision > docRevision
    return {
      ...base,
      hasContext: true,
      editsSinceNote,
      freshnessNote: editsSinceNote ? FRESHNESS_EDITED : null,
      doc: {
        id: parsed.frontmatter.id || entry.id,
        kind,
        anchor: parsed.frontmatter.anchor || entry.anchor,
        derivedFrom: parsed.frontmatter.derived_from || null,
        docRevision,
        created: parsed.frontmatter.created || null,
        updated: parsed.frontmatter.updated || null,
        question: validated.question,
        decisionNeeded: validated.decisionNeeded,
        sections: validated.sections,
        bodyWords: validated.bodyWords,
        raw,
      },
    }
  } catch (error) {
    return { ...base, hasContext: false, editsSinceNote: false, freshnessNote: null, invalidContext: error.message, doc: null }
  }
}

export async function getVariantContext(canvasDir, id) {
  const resolved = await resolveVariantStore(canvasDir, id)
  const map = await readJson(join(canvasDir, 'map.json'))
  const [activity] = canvasActivity(canvasDir, [resolved.entry])
  return inspectVariantEntry(resolved, map.origin, activity?.respondedAt ?? null)
}

export async function listVariantContexts(canvasDir, { limit } = {}) {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) {
    throw Error('Expected --limit to be a positive integer.')
  }
  const map = await readJson(join(canvasDir, 'map.json'))
  const stores = await listVariantStores(canvasDir)
  const activityById = new Map(canvasActivity(canvasDir, stores.map(item => item.entry)).map(item => [item.id, item.respondedAt]))
  const inspected = await Promise.all(
    stores.map(store => inspectVariantEntry(store, map.origin, activityById.get(store.entry.id) ?? null)),
  )
  const sliced = limit ? inspected.slice(0, limit) : inspected
  const items = sliced.map(entry => ({
    id: entry.id,
    kind: entry.kind,
    label: entry.label,
    section: entry.section,
    anchor: entry.anchor,
    note: entry.note,
    reviewUrl: entry.reviewUrl,
    hasContext: entry.hasContext,
    question: entry.doc?.question ?? null,
    decisionNeeded: entry.doc?.decisionNeeded ?? null,
    derivedFrom: entry.doc?.derivedFrom ?? null,
    respondedAt: entry.respondedAt,
    docRevision: entry.doc?.docRevision ?? null,
    currentRevision: entry.currentRevision,
    hasEdits: entry.hasEdits,
    editsSinceNote: entry.editsSinceNote,
    freshnessNote: entry.freshnessNote,
    ...(entry.invalidContext ? { invalidContext: entry.invalidContext } : {}),
  }))
  return { total: inspected.length, returned: items.length, truncated: inspected.length > items.length, items }
}

export async function checkVariantContexts(canvasDir) {
  const result = await listVariantContexts(canvasDir)
  const errors = result.items.filter(item => item.invalidContext).map(({ id, invalidContext }) => ({ id, error: invalidContext }))
  const documented = result.items.filter(item => item.hasContext).length
  const editedSinceNote = result.items.filter(item => item.editsSinceNote).length
  return {
    ok: errors.length === 0,
    checked: result.total,
    documented,
    undocumented: result.total - documented - errors.length,
    editedSinceNote,
    errors,
  }
}
