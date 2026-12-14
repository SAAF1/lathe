import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  listVoiceTranscripts, processInboxPrompt, readVoiceCaptureState, selectDecipherModel, stripSystemReminders,
} from '../scripts/flow/prompt-decipher.mjs'
import { summarizeGestures } from '../scripts/flow/prompt-decipher-prompt.mjs'
import { recordVariantFocus } from '../scripts/flow/variant-feedback.mjs'
import { readReviewTrail } from '../scripts/flow/variant-marks-io.mjs'
import { addVariantMark, readVariantMarks, updateVariantMark } from '../scripts/flow/variant-marks.mjs'
import { appendGesture, makeTempCanvas } from './support/prompt-canvas.mjs'

const reply = body => async () => JSON.stringify({ result: JSON.stringify(body) })

async function makeRepoCanvas(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const repoDir = join(root, 'repo')
  await mkdir(repoDir, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repoDir })
  return { root, repoDir, canvasDir: await makeTempCanvas(root) }
}

test('processInboxPrompt gates other repos, ignores unrelated prompts, and posts grounded first-person notes', async () => {
  const { root, repoDir, canvasDir } = await makeRepoCanvas('lathe-decipher-')
  const otherRepo = join(root, 'email-repo')
  try {
    await mkdir(otherRepo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: otherRepo })
    const { mark: echo } = await addVariantMark(canvasDir, 'var-b', { source: 'user', kind: 'reaction', shape: 'box', rect: [0.1, 0.1, 0.3, 0.2], callsign: 'Echo' })
    await updateVariantMark(canvasDir, 'var-b', echo.id, { reaction: 'up' })
    const { mark: falcon } = await addVariantMark(canvasDir, 'var-b', { source: 'user', kind: 'reaction', shape: 'box', rect: [0.5, 0.1, 0.3, 0.2], callsign: 'Falcon' })
    await recordVariantFocus(canvasDir, 'var-b')
    await appendFile(join(canvasDir, 'review-marks.jsonl'), '{"broken": true\n')
    assert.equal((await readReviewTrail(canvasDir)).events.length, 4)
    assert.equal(stripSystemReminders('<system-reminder>\nInternal\n</system-reminder>\n\nOn Echo make it tighter'), 'On Echo make it tighter')

    let calls = 0
    const other = await processInboxPrompt(canvasDir, { prompt_id: 'p-email', cwd: otherRepo, prompt: 'Check my emails' },
      { appRoot: repoDir, allowAi: true, decipherRunner: async () => { calls++; return '{}' } })
    assert.equal(other.reason, 'other-project')
    assert.equal(calls, 0)

    const coding = await processInboxPrompt(canvasDir, { prompt_id: 'p-coding', cwd: repoDir, prompt: 'Fix the build error' },
      { appRoot: repoDir, allowAi: true, decipherRunner: reply({ relevant: false, notes: [], unplaced: [] }) })
    assert.equal(coding.status, 'ignored')
    assert.equal((await readVoiceCaptureState(canvasDir)).lastEventId, null)

    const spoken = 'I like this button over here. And this area, not a fan. That\'s falcon. Also the footer feels cramped.'
    let sentPrompt = ''
    let updated = 0
    const captured = await processInboxPrompt(canvasDir, {
      prompt_id: 'p-design', cwd: repoDir, prompt: `<system-reminder>\nScratch\n</system-reminder>\n\n${spoken}`,
    }, {
      appRoot: repoDir, allowAi: true, onUpdated: () => { updated++ },
      decipherRunner: async prompt => {
        sentPrompt = prompt
        return JSON.stringify({ result: JSON.stringify({
          relevant: true,
          notes: [
            { target: { variantId: 'var-b', markId: echo.id }, note: 'I like this button.', quotes: ['I like this button over here.'] },
            { target: { variantId: 'var-b', callsign: 'falcon' }, note: 'Not a fan of this area.', quotes: ['And this area, not a fan.'] },
            { target: { variantId: 'var-b', markId: falcon.id }, note: 'No opinion is stated.', quotes: ['That\'s falcon.'] },
            { target: { variantId: 'var-b', markId: echo.id }, note: 'Make it blue.', quotes: ['make it blue'] },
            { target: { variantId: 'var-b', markId: 'invented-id' }, note: 'Footer feels cramped.', quotes: ['Also the footer feels cramped.'] },
          ],
          unplaced: [],
        }) })
      },
    })
    assert.equal(captured.status, 'captured')
    assert.equal(updated, 1)
    // Relative-time timeline, not ISO JSON, and the gesture-free screen stays out of the catalog.
    assert.match(sentPrompt, /\d+s before: drew Echo on Ticket details/)
    assert.match(sentPrompt, /\d+s before: 👍 Echo/)
    assert.doesNotMatch(sentPrompt, /"at":"20/)
    assert.doesNotMatch(sentPrompt, /Compact Header/)
    assert.match(sentPrompt, /Never write "No opinion is stated"/)

    assert.deepEqual(captured.notes.map(n => [n.target.callsign, n.note]), [['Echo', 'I like this button.'], ['Falcon', 'Not a fan of this area.']])
    assert.deepEqual(captured.notes[0].quotes[0].span, { start: 0, end: 'I like this button over here.'.length })
    assert.deepEqual(captured.unplaced.map(u => u.why), ['quote not found in prompt', 'no valid canvas target ID'])
    assert.equal(captured.commentsFailed.length, 0)

    const doc = await readVariantMarks(canvasDir, 'var-b')
    assert.deepEqual(doc.comments.map(c => [c.markId, c.body]), [[echo.id, 'I like this button.'], [falcon.id, 'Not a fan of this area.']])
    assert.deepEqual(doc.comments[0].author, { name: 'Reviewer', role: 'human', initials: 'RV' })
    assert.equal(doc.comments[0].source, 'voice')
    assert.equal((await readReviewTrail(canvasDir)).events.length, 4, 'voice comments never feed the trail')

    const transcripts = await listVoiceTranscripts(canvasDir)
    assert.equal(transcripts[0].verbatimPrompt, spoken)
    assert.equal(await readFile(join(canvasDir, 'voice-transcripts', '.gitignore'), 'utf8'), '*\n')
    const state = await readVoiceCaptureState(canvasDir)
    assert.ok(state.lastEventId && state.lastEventAt)

    const dup = await processInboxPrompt(canvasDir, { prompt_id: 'p-design', cwd: repoDir, prompt: spoken },
      { appRoot: repoDir, allowAi: true, decipherRunner: async () => { throw Error('should not run') } })
    assert.equal(dup.reason, 'duplicate-prompt')

    // Follow-up with zero new gestures passes the gate because it names a live callsign.
    let followPrompt = ''
    const follow = await processInboxPrompt(canvasDir, { prompt_id: 'p-follow', cwd: repoDir, prompt: 'One more thing about falcon: the border is too heavy.' }, {
      appRoot: repoDir, allowAi: true,
      decipherRunner: async prompt => {
        followPrompt = prompt
        return JSON.stringify({ relevant: true, notes: [{ target: { variantId: 'var-b', markId: falcon.id }, note: 'The border is too heavy.', quotes: ['the border is too heavy'] }], unplaced: [] })
      },
    })
    assert.equal(follow.status, 'captured')
    assert.match(followPrompt, /no new gestures; the speaker names existing marks: Falcon/)
    assert.match(followPrompt, /Not a fan of this area/, 'existing comments are shown so notes are not restated')
    assert.equal(follow.commentsPosted[0].markId, falcon.id)
    assert.equal((await readVoiceCaptureState(canvasDir)).lastEventId, state.lastEventId)

    const quiet = await processInboxPrompt(canvasDir, { prompt_id: 'p-quiet', cwd: repoDir, prompt: 'Rename the helper function' },
      { appRoot: repoDir, allowAi: true, decipherRunner: async () => { throw Error('should not run') } })
    assert.equal(quiet.reason, 'no-recent-gestures')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('each gesture must be inside the 30-minute window, even on a first run, and add-then-erase pairs collapse', async () => {
  const { root, repoDir, canvasDir } = await makeRepoCanvas('lathe-decipher-age-')
  try {
    const now = Date.parse('2026-12-11T14:16:29.000Z')
    await appendGesture(canvasDir, now - 3 * 86_400_000, { action: 'focus', variantId: 'var-a', variantLabel: 'Compact Header' })
    await appendGesture(canvasDir, now - 31 * 60_000, { action: 'add', variantId: 'var-a', variantLabel: 'Compact Header', markId: 'old-mark', callsign: 'Amber' })
    const drawn = await appendGesture(canvasDir, now - 50_000, { action: 'add', variantId: 'var-b', variantLabel: 'Ticket details', markId: 'gone', callsign: 'Delta' })
    await appendGesture(canvasDir, now - 45_000, { action: 'delete', variantId: 'var-b', variantLabel: 'Ticket details', markId: 'gone', callsign: 'Delta' })
    const recent = await appendGesture(canvasDir, now - 30_000, { action: 'focus', variantId: 'var-b', variantLabel: 'Ticket details' })

    const result = await processInboxPrompt(canvasDir, { prompt_id: 'p-age', cwd: repoDir, prompt: 'This screen feels busy.', receivedAt: new Date(now).toISOString() }, { appRoot: repoDir, allowAi: false })
    assert.equal(result.status, 'raw-saved')
    assert.deepEqual(result.record.gestures.map(g => g.action), ['focus'])
    assert.equal(result.record.trailWindow.fromEventId, drawn.eventId)
    assert.equal(result.record.trailWindow.toEventId, recent.eventId)
    assert.deepEqual(summarizeGestures([{ action: 'sketch_add', sketchId: 's1', at: drawn.at }, { action: 'sketch_delete', sketchId: 's1', at: drawn.at }]), [])

    // Only ancient gestures: nothing to pair with.
    const staleCanvas = await makeTempCanvas(join(root, 'stale'))
    await appendGesture(staleCanvas, now - 2 * 86_400_000, { action: 'focus', variantId: 'var-a' })
    const stale = await processInboxPrompt(staleCanvas, { prompt_id: 'p-stale', cwd: repoDir, prompt: 'This is cramped.', receivedAt: new Date(now).toISOString() }, { appRoot: repoDir, allowAi: false })
    assert.equal(stale.reason, 'no-recent-gestures')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a failing decipher retries once, then keeps the raw words and the bookmark; a reset trail falls back to lastEventAt', async () => {
  const { root, repoDir, canvasDir } = await makeRepoCanvas('lathe-decipher-fail-')
  try {
    await recordVariantFocus(canvasDir, 'var-a')
    let calls = 0
    const logged = []
    const originalError = console.error
    console.error = line => logged.push(line)
    let failed
    try {
      failed = await processInboxPrompt(canvasDir, { prompt_id: 'p-fail', cwd: repoDir, prompt: 'Secret words about this header.' }, {
        appRoot: repoDir, allowAi: true, decipherRunner: async () => { calls++; throw Error('Prompt decipher timed out.') },
      })
    } finally { console.error = originalError }
    assert.equal(calls, 2)
    assert.equal(failed.status, 'decipher-failed')
    assert.equal(logged.length, 1)
    assert.doesNotMatch(logged[0], /Secret words/)
    const [saved] = await listVoiceTranscripts(canvasDir)
    assert.equal(saved.status, 'decipher-failed')
    assert.equal(saved.error, 'Prompt decipher timed out.')
    assert.equal(saved.verbatimPrompt, 'Secret words about this header.')
    assert.equal((await readVoiceCaptureState(canvasDir)).lastEventId, null, 'gestures stay unread')

    // A flaky first attempt succeeds on the retry and advances the bookmark.
    calls = 0
    const retried = await processInboxPrompt(canvasDir, { prompt_id: 'p-retry', cwd: repoDir, prompt: 'The header is too tall.' }, {
      appRoot: repoDir, allowAi: true,
      decipherRunner: async () => {
        if (++calls === 1) return 'not json'
        return JSON.stringify({ relevant: true, notes: [{ target: { variantId: 'var-a' }, note: 'Too tall.', quotes: ['The header is too tall.'] }], unplaced: [] })
      },
    })
    assert.equal(calls, 2)
    assert.equal(retried.commentsPosted.length, 1)
    const { lastEventAt } = await readVoiceCaptureState(canvasDir)
    assert.ok(lastEventAt)

    // The trail is rotated: the bookmark id is gone, so the timestamp decides.
    const later = Date.parse(lastEventAt) + 1000
    await writeFile(join(canvasDir, 'review-marks.jsonl'), '')
    await appendGesture(canvasDir, Date.parse(lastEventAt) - 1000, { action: 'focus', variantId: 'var-a' })
    const fresh = await appendGesture(canvasDir, later, { action: 'focus', variantId: 'var-b', variantLabel: 'Ticket details' })
    const after = await processInboxPrompt(canvasDir, { prompt_id: 'p-rotated', cwd: repoDir, prompt: 'Tighter please.', receivedAt: new Date(later + 1000).toISOString() }, { appRoot: repoDir, allowAi: false })
    assert.equal(after.record.trailWindow.fromEventId, fresh.eventId)
    assert.equal(after.record.trailWindow.eventCount, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('selectDecipherModel keeps short reviews on Haiku and escalates long or gesture-dense monologues to Sonnet', () => {
  const prevFast = process.env.INSPECTOR_FAST_MODEL
  const prevDeep = process.env.INSPECTOR_DEEP_MODEL
  delete process.env.INSPECTOR_FAST_MODEL
  delete process.env.INSPECTOR_DEEP_MODEL
  try {
    assert.deepEqual(selectDecipherModel('Tighten the header padding on Falcon.', 4), { model: 'haiku', timeoutMs: 45_000 })
    const longMonologue = Array.from({ length: 1600 }, (_, i) => `word${i}`).join(' ')
    assert.deepEqual(selectDecipherModel(longMonologue, 3), { model: 'sonnet', timeoutMs: 90_000 })
    assert.deepEqual(selectDecipherModel('Quick summary across many screens.', 16), { model: 'sonnet', timeoutMs: 90_000 })
    process.env.INSPECTOR_FAST_MODEL = 'custom-fast'
    assert.deepEqual(selectDecipherModel(longMonologue, 20), { model: 'custom-fast', timeoutMs: 45_000 })
    process.env.INSPECTOR_DEEP_MODEL = 'custom-deep'
    assert.deepEqual(selectDecipherModel('Short note.', 2), { model: 'custom-fast', timeoutMs: 45_000 })
    assert.deepEqual(selectDecipherModel(longMonologue, 20), { model: 'custom-deep', timeoutMs: 90_000 })
    assert.equal(stripSystemReminders('<system-reminder>\nInternal\n</system-reminder>\n\n<pasted_content id="8124">\nTighten Harbor.\n</pasted_content id="8124">'), 'Tighten Harbor.')
  } finally {
    if (prevFast === undefined) delete process.env.INSPECTOR_FAST_MODEL
    else process.env.INSPECTOR_FAST_MODEL = prevFast
    if (prevDeep === undefined) delete process.env.INSPECTOR_DEEP_MODEL
    else process.env.INSPECTOR_DEEP_MODEL = prevDeep
  }
})
