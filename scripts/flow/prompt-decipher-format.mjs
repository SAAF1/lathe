import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { dirname, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const MACHINE_PREFIXES = [
  '[T3 Code: the agent',
  '<t3_code_instructions>',
  'Delegated task node:',
  '<USER_REQUEST>',
]
const repoRootCache = new Map()

export function stripSystemReminders(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<\/?pasted_content\b[^>\n]*>/gi, '')
    .trim()
}

export function isMachinePrompt(text) {
  const clean = typeof text === 'string' ? text.trim() : ''
  if (!clean) return true
  return MACHINE_PREFIXES.some(prefix => clean.startsWith(prefix))
}

export function isClaudeScratchCwd(cwd) {
  if (typeof cwd !== 'string') return false
  return /[\\/]Claude[\\/]scratch-workspaces[\\/]/i.test(cwd)
}

export async function resolveGitRepoRoot(dir) {
  if (!dir || typeof dir !== 'string') return null
  if (repoRootCache.has(dir)) return repoRootCache.get(dir)
  let resolved = null
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir, timeout: 2000 })
    const common = stdout.trim()
    if (common) resolved = common.endsWith(`${sep}.git`) ? dirname(common) : await realpath(dirname(common)).catch(() => dirname(common))
  } catch {
    resolved = await realpath(dir).catch(() => dir)
  }
  if (repoRootCache.size > 200) repoRootCache.clear()
  repoRootCache.set(dir, resolved)
  return resolved
}

export async function matchesCanvasProject(promptCwd, { repoRoot, appRoot, singleActiveCanvas = false } = {}) {
  if (!promptCwd) return singleActiveCanvas
  if (isClaudeScratchCwd(promptCwd)) return singleActiveCanvas
  const target = repoRoot || (appRoot && await resolveGitRepoRoot(appRoot))
  if (!target) return singleActiveCanvas
  const promptRoot = await resolveGitRepoRoot(promptCwd)
  if (!promptRoot) return false
  return promptRoot === target || promptRoot.startsWith(target + sep) || target.startsWith(promptRoot + sep)
}

export function findVerbatimSpan(verbatim, quote, fromIndex = 0) {
  if (typeof verbatim !== 'string' || typeof quote !== 'string' || !quote.trim()) return null
  const trimmed = quote.trim()
  let start = verbatim.indexOf(trimmed, fromIndex)
  if (start < 0) start = verbatim.indexOf(trimmed)
  if (start >= 0) return { start, end: start + trimmed.length }
  return null
}


const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// Live marks whose callsign the speaker names, case-insensitively, as a word.
export function mentionedMarks(verbatim, targetIndex) {
  const found = []
  for (const [variantId, entry] of targetIndex.marksByVariant) {
    for (const mark of entry.marks ?? []) {
      if (typeof mark.callsign !== 'string' || !mark.callsign.trim()) continue
      if (new RegExp(`\\b${escapeRegExp(mark.callsign.trim())}\\b`, 'i').test(verbatim)) {
        found.push({ variantId, markId: mark.id, callsign: mark.callsign })
      }
    }
  }
  return found
}

export function parseDecipherJson(raw) {
  const text = String(raw ?? '').trim()
  let candidate = text
  try {
    const envelope = JSON.parse(text)
    if (envelope && typeof envelope === 'object' && typeof envelope.result === 'string') candidate = envelope.result.trim()
  } catch { /* Raw text rather than CLI JSON envelope. */ }
  const fenced = candidate.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i)?.[1]
  const body = fenced ?? candidate.slice(candidate.indexOf('{'), candidate.lastIndexOf('}') + 1)
  const parsed = JSON.parse(body)
  if (typeof parsed?.relevant !== 'boolean') throw Error('Decipher response missing boolean relevant field.')
  return {
    relevant: parsed.relevant,
    notes: Array.isArray(parsed.notes) ? parsed.notes : [],
    unplaced: Array.isArray(parsed.unplaced) ? parsed.unplaced : [],
  }
}

const NO_OPINION = /\bno (?:opinion|feedback)\b.*\b(?:stated|given|expressed|provided)\b/i
const clean = (value, max) => typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : ''

function resolveTarget(target, targetIndex) {
  const marks = new Map()
  for (const [variantId, entry] of targetIndex.marksByVariant) {
    for (const mark of entry.marks ?? []) marks.set(mark.id, { variantId, mark })
  }
  const markId = clean(target?.markId, 80)
  if (markId) {
    const hit = marks.get(markId)
    return hit ? { variantId: hit.variantId, markId, callsign: hit.mark.callsign ?? null } : null
  }
  const variant = targetIndex.variants.get(clean(target?.variantId, 200))
  if (!variant) return null
  const callsign = clean(target?.callsign, 40).toLowerCase()
  const named = callsign && (targetIndex.marksByVariant.get(variant.id)?.marks ?? []).find(m => m.callsign?.toLowerCase() === callsign)
  return named ? { variantId: variant.id, markId: named.id, callsign: named.callsign } : { variantId: variant.id, markId: null, callsign: null }
}

// Keeps only notes grounded in the prompt and pinned to a live target. Anything
// else moves to unplaced rather than being posted as ungrounded text.
export function validateDecipherOutput(parsed, verbatimPrompt, targetIndex) {
  const notes = []
  const unplaced = []
  for (const item of parsed.unplaced ?? []) {
    const quote = clean(item?.quote, 600)
    if (quote) unplaced.push({ quote, span: findVerbatimSpan(verbatimPrompt, quote), why: clean(item.why, 160) || 'unplaced' })
  }
  for (const item of parsed.notes ?? []) {
    const note = clean(item?.note, 600)
    if (!note || NO_OPINION.test(note)) continue
    const quotes = (Array.isArray(item.quotes) ? item.quotes : [])
      .map(quote => clean(quote, 600))
      .filter(Boolean)
      .map(quote => ({ quote, span: findVerbatimSpan(verbatimPrompt, quote) }))
    const grounded = quotes.filter(q => q.span)
    const target = resolveTarget(item.target, targetIndex)
    if (!grounded.length || !target) {
      unplaced.push({
        quote: quotes[0]?.quote ?? note, span: quotes[0]?.span ?? null, note,
        why: !target ? 'no valid canvas target ID' : 'quote not found in prompt',
      })
      continue
    }
    const variant = targetIndex.variants.get(target.variantId)
    notes.push({
      target: {
        variantId: target.variantId,
        variantLabel: variant?.label ?? null,
        ...(target.markId && { markId: target.markId }),
        ...(target.callsign && { callsign: target.callsign }),
      },
      note,
      quotes: grounded,
    })
  }
  return { notes, unplaced }
}
