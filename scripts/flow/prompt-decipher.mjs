// Pairs one dropped prompt with the canvas gestures that preceded it, asks a
// fast model to pin the spoken feedback to marks, and posts grounded notes.
import { randomUUID } from 'node:crypto'
import {
  findVerbatimSpan, isClaudeScratchCwd, isMachinePrompt, matchesCanvasProject, mentionedMarks,
  parseDecipherJson, resolveGitRepoRoot, stripSystemReminders, validateDecipherOutput,
} from './prompt-decipher-format.mjs'
import {
  listVoiceTranscripts, loadCanvasTargetIndex, readVoiceCaptureState, runClaudeDecipher,
  sanitizeDecipherError, saveVoiceCaptureState, saveVoiceTranscript,
} from './prompt-decipher-io.mjs'
import { buildDecipherPrompt, summarizeGestures } from './prompt-decipher-prompt.mjs'
import { addVariantComment } from './variant-feedback.mjs'
import { readReviewTrail, withMarksLock } from './variant-marks-io.mjs'

export {
  findVerbatimSpan, isClaudeScratchCwd, isMachinePrompt, listVoiceTranscripts, matchesCanvasProject,
  readVoiceCaptureState, resolveGitRepoRoot, runClaudeDecipher, stripSystemReminders, summarizeGestures,
}

const DEFAULT_MAX_AGE_MS = 30 * 60_000
const CLOCK_SKEW_MS = 5_000
const LONG_PROMPT_WORDS = 1500
const DENSE_GESTURE_COUNT = 15
const FAST_MODEL = 'haiku'
const DEEP_MODEL = 'sonnet'
// Same generic human author the Feedback rail renders as the reviewer.
const VOICE_AUTHOR = { name: 'Reviewer', role: 'human', initials: 'RV' }
const GESTURE_ACTIONS = new Set([
  'focus', 'select_element', 'add', 'update', 'delete',
  'disposition', 'react_comment', 'sketch_add', 'sketch_update', 'sketch_delete',
])

// Short reviews stay on Haiku (~3-5s); long or gesture-dense monologues step up
// to Sonnet so late mind-changes and cross-screen references stay accurate.
export function selectDecipherModel(verbatimPrompt, gestureCount = 0) {
  const words = (String(verbatimPrompt ?? '').trim().match(/\S+/g) ?? []).length
  const deep = words > LONG_PROMPT_WORDS || gestureCount > DENSE_GESTURE_COUNT
  if (deep) {
    if (process.env.INSPECTOR_DEEP_MODEL) return { model: process.env.INSPECTOR_DEEP_MODEL, timeoutMs: 90_000 }
    if (!process.env.INSPECTOR_FAST_MODEL) return { model: DEEP_MODEL, timeoutMs: 90_000 }
  }
  return { model: process.env.INSPECTOR_FAST_MODEL || FAST_MODEL, timeoutMs: 45_000 }
}

function promptTiming(payload) {
  const promptAt = typeof payload?.receivedAt === 'string' ? payload.receivedAt : new Date().toISOString()
  return { promptAt, promptTimeMs: Date.parse(promptAt) || Date.now() }
}

// Each gesture must sit inside the window before the prompt; ancient clicks
// never leak in, even on a first run with no bookmark.
async function gatherPromptContext(canvasDir, state, verbatimPrompt, promptTimeMs, maxGestureAgeMs) {
  // A missing lastEventAt makes an unknown bookmark id match every event; the age window still bounds them.
  const trail = await readReviewTrail(canvasDir, { since: state.lastEventId ?? undefined, sinceAt: state.lastEventAt ?? '', limit: 500 })
  const unread = trail.events.filter(event => {
    if (!GESTURE_ACTIONS.has(event.action) || event.source === 'voice') return false
    const ts = Date.parse(event.at ?? '')
    return Number.isFinite(ts) && ts <= promptTimeMs + CLOCK_SKEW_MS && promptTimeMs - ts <= maxGestureAgeMs
  })
  const targetIndex = await loadCanvasTargetIndex(canvasDir, { gestureIds: unread.map(event => event.variantId) })
  return { unread, targetIndex, mentioned: mentionedMarks(verbatimPrompt, targetIndex) }
}

// Lets a watcher leave a prompt for another canvas on the same repo when this
// one has nothing the prompt could be about.
export async function hasCanvasContext(canvasDir, payload, { maxGestureAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  const verbatimPrompt = stripSystemReminders(payload?.prompt)
  const state = await readVoiceCaptureState(canvasDir)
  const { unread, mentioned } = await gatherPromptContext(canvasDir, state, verbatimPrompt, promptTiming(payload).promptTimeMs, maxGestureAgeMs)
  return unread.length > 0 || mentioned.length > 0
}

async function decipherWithRetry(decipherRunner, prompt, options) {
  let lastError
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return { parsed: parseDecipherJson(await decipherRunner(prompt, options)) } } catch (error) { lastError = error }
  }
  return { error: sanitizeDecipherError(lastError) }
}

export async function processInboxPrompt(canvasDir, payload, {
  appRoot, repoRoot, allowAi = true, dryRun = false, singleActiveCanvas = false,
  maxGestureAgeMs = DEFAULT_MAX_AGE_MS, decipherRunner = runClaudeDecipher, onUpdated,
} = {}) {
  const verbatimPrompt = stripSystemReminders(payload?.prompt)
  const promptId = typeof payload?.prompt_id === 'string' && payload.prompt_id.trim() ? payload.prompt_id.trim() : randomUUID()
  const { promptAt, promptTimeMs } = promptTiming(payload)

  if (isMachinePrompt(verbatimPrompt)) return { status: 'skipped', reason: 'machine-or-empty', promptId }
  const matchedProject = await matchesCanvasProject(payload?.cwd, { repoRoot, appRoot, singleActiveCanvas })
  if (!matchedProject) return { status: 'skipped', reason: 'other-project', promptId }

  const state = await withMarksLock(canvasDir, () => readVoiceCaptureState(canvasDir))
  if (state.processedPromptIds.includes(promptId)) return { status: 'skipped', reason: 'duplicate-prompt', promptId }
  const processedPromptIds = [...state.processedPromptIds, promptId]
  const keepBookmark = () => withMarksLock(canvasDir, () => saveVoiceCaptureState(canvasDir, { ...state, processedPromptIds }))

  const { unread, targetIndex, mentioned } = await gatherPromptContext(canvasDir, state, verbatimPrompt, promptTimeMs, maxGestureAgeMs)
  if (!unread.length && !mentioned.length) {
    if (!dryRun) await keepBookmark()
    return { status: 'skipped', reason: 'no-recent-gestures', promptId }
  }

  const gestures = summarizeGestures(unread)
  const transcriptId = randomUUID()
  const last = unread.at(-1)
  const advanceBookmark = () => withMarksLock(canvasDir, () => saveVoiceCaptureState(canvasDir, last
    ? { lastEventId: last.eventId, lastEventAt: last.at, processedPromptIds }
    : { ...state, processedPromptIds }))
  const record = {
    version: 1, id: transcriptId, at: promptAt, promptId, sessionId: payload?.session_id ?? null,
    cwd: payload?.cwd ?? null, verbatimPrompt,
    trailWindow: unread.length ? { fromEventId: unread[0].eventId, toEventId: last.eventId, eventCount: unread.length } : null,
    mentionedCallsigns: mentioned.map(m => m.callsign),
    gestures, notes: [], unplaced: [], commentsPosted: [], commentsFailed: [],
  }

  if (!allowAi || process.env.INSPECTOR_NO_AI === '1') {
    record.status = 'raw-saved-ai-disabled'
    if (!dryRun) {
      await saveVoiceTranscript(canvasDir, record)
      await advanceBookmark()
    }
    return { status: 'raw-saved', reason: 'ai-disabled', transcriptId, promptId, record }
  }

  const prompt = buildDecipherPrompt(verbatimPrompt, gestures, targetIndex, { promptTimeMs, mentioned })
  const runnerOptions = selectDecipherModel(verbatimPrompt, gestures.length)
  record.model = runnerOptions.model
  const { parsed, error } = await decipherWithRetry(decipherRunner, prompt, runnerOptions)
  if (!parsed) {
    // Keep the raw words and leave the bookmark, so the gestures stay unread.
    record.status = 'decipher-failed'
    record.error = error
    if (!dryRun) {
      await saveVoiceTranscript(canvasDir, record)
      await keepBookmark()
    }
    console.error(`[lathe] Voice feedback was saved raw: ${error}`)
    return { status: 'decipher-failed', error, transcriptId, promptId, record }
  }

  if (!parsed.relevant) {
    if (!dryRun) await keepBookmark()
    return { status: 'ignored', reason: 'not-about-canvas', promptId }
  }

  const { notes, unplaced } = validateDecipherOutput(parsed, verbatimPrompt, targetIndex)
  const commentsPosted = []
  const commentsFailed = []
  if (!dryRun) {
    for (const item of notes) {
      const { variantId, markId } = item.target
      try {
        const { comment } = await addVariantComment(canvasDir, variantId, {
          body: item.note, author: VOICE_AUTHOR, ...(markId && { markId }), source: 'voice', transcriptId,
        })
        commentsPosted.push({ commentId: comment.id, variantId, markId: markId ?? null })
      } catch (postError) {
        commentsFailed.push({ variantId, markId: markId ?? null, reason: String(postError?.message ?? postError).slice(0, 160) })
      }
    }
  }

  Object.assign(record, { status: dryRun ? 'dry-run' : 'captured', notes, unplaced, commentsPosted, commentsFailed })
  if (!dryRun) {
    await saveVoiceTranscript(canvasDir, record)
    await advanceBookmark()
    if (commentsPosted.length) onUpdated?.()
  }
  return { status: record.status, transcriptId, promptId, notes, unplaced, commentsPosted, commentsFailed, record }
}
