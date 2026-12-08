import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { getVariantContext, listVariantContexts } from '../scripts/flow/context-docs.mjs'
import { createReviewApi } from '../scripts/flow/review-api.mjs'
import { getSectionOrientation, listSectionOrientations, readQueueState, setSectionOrientation, setSectionSettled } from '../scripts/flow/section-docs.mjs'
import {
  addVariantMark, collectUsedCallsigns, deleteVariantMark, readReviewTrail, readVariantMarks, setVariantDisposition,
} from '../scripts/flow/variant-marks.mjs'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const canvasCli = join(repoRoot, 'scripts/flow/canvas.mjs')

const flowOwnerDoc = `---
question: "Can reps swap a Linear ticket without leaving their unsent draft?"
decision_needed: "Confirm inline picker flow over modal swap."
---

## Why
- Keeps the draft visible across every step of the replacement flow.
`

const stepDoc = `---
question: "Does separating Blocking this draft remove confusion?"
decision_needed: "none pending"
---

## Why
- Dedicated label surfaces why send is blocked without scanning ticket titles.
`

function runCanvas(...args) {
  return execFileSync(process.execPath, [canvasCli, ...args], { encoding: 'utf8' })
}

function createCanvasFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inspector-test-review-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const capture = join(root, 'capture')
  const preview = join(root, 'preview')
  const canvas = join(root, 'canvas')
  mkdirSync(capture)
  mkdirSync(preview)
  writeFileSync(join(capture, 'map.json'), JSON.stringify({
    origin: 'http://127.0.0.1:4173',
    viewport: { width: 1280, height: 800 },
    frames: [{ id: 'frame-1', route: '/chats', title: 'Inbox' }],
  }))
  writeFileSync(join(preview, 'index.html'), '<!doctype html><title>Preview</title><h1>Inbox</h1>\n')
  runCanvas('init', canvas, capture)
  return { root, canvas, preview }
}

test('multi-step flows stage owner and step context docs atomically and survive archive round-trip', async t => {
  const { root, canvas, preview } = createCanvasFixture(t)
  const stepFile = join(root, 'step-draft.md')
  writeFileSync(stepFile, stepDoc)
  const manifest = join(root, 'flow.json')
  writeFileSync(manifest, JSON.stringify({
    section: 'Swap a Linear ticket',
    context: flowOwnerDoc,
    steps: [
      { key: 'draft', label: 'Ticket details', route: '/chats?step=draft', note: 'Inline picker + blocking row', context: 'step-draft.md' },
      { key: 'choose', label: 'Compact picker', route: '/chats?step=choose', note: 'Popover trigger' },
    ],
  }))

  runCanvas('add-flow', canvas, 'swap-flow', 'frame-1', preview, manifest)

  const owner = await getVariantContext(canvas, 'swap-flow')
  assert.equal(owner.kind, 'flow')
  assert.equal(owner.hasContext, true)
  assert.equal(owner.doc.decisionNeeded, 'Confirm inline picker flow over modal swap.')

  const step = await getVariantContext(canvas, 'swap-flow~draft')
  assert.equal(step.kind, 'step')
  assert.equal(step.hasContext, true)
  assert.equal(new URLSearchParams(new URL(step.reviewUrl).hash.slice(1)).get('variant'), 'swap-flow~draft')

  const list = await listVariantContexts(canvas)
  assert.deepEqual(list.items.map(i => `${i.kind}:${i.id}`), ['flow:swap-flow', 'step:swap-flow~draft', 'step:swap-flow~choose'])

  const archive = join(root, 'flow.zip')
  const imported = join(root, 'imported-flow')
  runCanvas('export', canvas, archive, preview)
  runCanvas('import', archive, imported)

  assert.equal((await getVariantContext(imported, 'swap-flow')).hasContext, true)
  assert.equal((await getVariantContext(imported, 'swap-flow~draft')).hasContext, true)
})

test('section orientation docs validate caps, aggregate live counts, and survive archive export/import', async t => {
  const { root, canvas, preview } = createCanvasFixture(t)
  const docFile = join(root, 'v1.md')
  writeFileSync(docFile, flowOwnerDoc)
  runCanvas('add', canvas, 'var-1', 'frame-1', 'Ticket details', preview, '/chats', '--section', 'Swap a Linear ticket', '--note', 'Inline picker', '--context', docFile)
  runCanvas('add', canvas, 'var-2', 'frame-1', 'Compact picker', preview, '/chats', '--section', 'Swap a Linear ticket', '--note', 'Popover')

  await assert.rejects(
    setSectionOrientation(canvas, 'Swap a Linear ticket', { problem: 'x'.repeat(201) }),
    /201\/200 chars/,
  )

  const saved = await setSectionOrientation(canvas, 'Swap a Linear ticket', {
    problem: 'Let support reps swap a linked Linear issue without losing their unsent reply.',
    explored: 'Inline picker, blocking-row split, and compact popover.',
  })
  assert.equal(saved.hasDoc, true)
  assert.equal(saved.variantCount, 2)
  assert.equal(saved.openDecisionCount, 1)

  const all = await listSectionOrientations(canvas)
  assert.equal(all.length, 1)
  assert.equal(all[0].section, 'Swap a Linear ticket')

  const settled = await setSectionSettled(canvas, '["frame-1","Swap a Linear ticket"]', true, 'Swap a Linear ticket')
  assert.ok(settled.settledAt)
  // Concurrent settle calls serialize cleanly without clobbering each other.
  const [alpha, beta] = await Promise.all([
    setSectionSettled(canvas, '["frame-1","Alpha"]', true, 'Alpha'),
    setSectionSettled(canvas, '["frame-2","Alpha"]', true, 'Alpha'),
  ])
  assert.ok(alpha.settledAt && beta.settledAt)
  const queueAfter = await readQueueState(canvas)
  assert.equal(queueAfter.sections['["frame-1","Alpha"]']?.settledAt, alpha.settledAt)
  assert.equal(queueAfter.sections['["frame-2","Alpha"]']?.settledAt, beta.settledAt)
  // Unsettling one anchor does not affect a same-named section on another anchor.
  await setSectionSettled(canvas, '["frame-1","Alpha"]', false, 'Alpha')
  const queueSplit = await readQueueState(canvas)
  assert.equal(queueSplit.sections['["frame-1","Alpha"]'], undefined)
  assert.equal(queueSplit.sections['["frame-2","Alpha"]']?.settledAt, beta.settledAt)

  const archive = join(root, 'sections.zip')
  const imported = join(root, 'imported-sections')
  runCanvas('export', canvas, archive, preview)
  runCanvas('import', archive, imported)

  const restored = await getSectionOrientation(imported, 'Swap a Linear ticket')
  assert.equal(restored.hasDoc, true)
  assert.equal(restored.problem, saved.problem)
  assert.equal(restored.explored, saved.explored)
  const restoredQueue = await readQueueState(imported)
  assert.equal(restoredQueue.sections['["frame-1","Swap a Linear ticket"]']?.settledAt, settled.settledAt)
  assert.equal(restoredQueue.sections['["frame-2","Alpha"]']?.settledAt, beta.settledAt)

  // Corrupted or oversized queue-state.json fails explicitly instead of wiping prior entries.
  writeFileSync(join(imported, 'sections', 'queue-state.json'), 'x'.repeat(70000))
  await assert.rejects(setSectionSettled(imported, '["frame-1","Gamma"]', true, 'Gamma'), /exceeds 65536 bytes/)

  // Saved canvas sketch callsigns are reserved across reloads.
  writeFileSync(join(canvas, 'sketches.json'), JSON.stringify({
    version: 1, revision: 1, objects: [{ id: 's1', kind: 'rectangle', callsign: 'Amber' }],
  }))
  const used = await collectUsedCallsigns(canvas)
  assert.ok(used.has('Amber'))
})

test('marks store enforces caps, tracks snapshot staleness, records ordered user trail, and keeps trail local on export', async t => {
  const { root, canvas, preview } = createCanvasFixture(t)
  runCanvas('add', canvas, 'var-1', 'frame-1', 'Ticket details', preview, '/chats', '--section', 'Swap a Linear ticket', '--note', 'Inline picker')

  const digestA = 'a'.repeat(64)
  const digestB = 'b'.repeat(64)
  writeFileSync(join(canvas, 'variant-previews.json'), JSON.stringify({ 'var-1': { small: digestA, sharp: digestA } }))

  // Agent "changed" boxes enforce max 5 and do not pollute user gesture trail.
  for (let i = 0; i < 5; i++) {
    await addVariantMark(canvas, 'var-1', { source: 'agent', kind: 'changed', rect: [0.1, 0.1 * i, 0.3, 0.08], label: `Change ${i}` })
  }
  await assert.rejects(
    addVariantMark(canvas, 'var-1', { source: 'agent', kind: 'changed', rect: [0.1, 0.7, 0.2, 0.1] }),
    /5\/5 agent "changed"/,
  )
  assert.equal((await readReviewTrail(canvas)).total, 0)

  // User drawn boxes, whole-variant reactions, deletions, and disposition append in exact order.
  const first = await addVariantMark(canvas, 'var-1', {
    source: 'user', kind: 'reaction', reaction: 'up', rect: [0.06, 0.42, 0.43, 0.16], note: 'Love separating this row',
  })
  const second = await addVariantMark(canvas, 'var-1', {
    source: 'user', kind: 'reaction', reaction: 'down', rect: [0.22, 0.84, 0.2, 0.07],
  })
  await deleteVariantMark(canvas, 'var-1', second.mark.id)
  await setVariantDisposition(canvas, 'var-1', 'chosen')

  const trail = await readReviewTrail(canvas)
  assert.deepEqual(trail.events.map(e => `${e.action}:${e.reaction ?? e.disposition ?? 'del'}`), [
    'add:up', 'add:down', 'delete:del', 'disposition:chosen',
  ])
  assert.ok(first.mark.callsign && second.mark.callsign && first.mark.callsign !== second.mark.callsign)
  assert.equal(first.mark.spokenRef, `Ticket details · ${first.mark.callsign}`)
  assert.equal(trail.events[0].callsign, first.mark.callsign)
  assert.equal(trail.events[0].spokenRef, first.mark.spokenRef)
  // Deleting a mark never recycles its callsign in the trail.
  const third = await addVariantMark(canvas, 'var-1', { source: 'user', kind: 'reaction', reaction: 'heart', rect: null })
  assert.notEqual(third.mark.callsign, second.mark.callsign)
  await deleteVariantMark(canvas, 'var-1', third.mark.id)
  const afterFirst = await readReviewTrail(canvas, { since: trail.events[0].eventId })
  assert.equal(afterFirst.returned, 5)

  // Snapshot digest change marks older geometry honestly stale.
  assert.equal((await readVariantMarks(canvas, 'var-1')).marks.every(m => !m.snapshotStale), true)
  writeFileSync(join(canvas, 'variant-previews.json'), JSON.stringify({ 'var-1': { small: digestB, sharp: digestB } }))
  const staleState = await readVariantMarks(canvas, 'var-1')
  assert.equal(staleState.disposition, 'chosen')
  assert.equal(staleState.marks.find(m => m.id === first.mark.id).snapshotStale, true)

  // Portable export carries marks.json while keeping raw review-marks.jsonl local.
  const archive = join(root, 'marks.zip')
  const imported = join(root, 'imported-marks')
  runCanvas('export', canvas, archive, preview)
  runCanvas('import', archive, imported)
  assert.equal((await readVariantMarks(imported, 'var-1')).marks.length, 6)
  assert.equal(existsSync(join(imported, 'review-marks.jsonl')), false)
})

test('review HTTP API enforces same-origin POST, saves marks deterministically, and serves unified review context', async t => {
  const { root, canvas, preview } = createCanvasFixture(t)
  const docFile = join(root, 'doc.md')
  writeFileSync(docFile, stepDoc)
  runCanvas('add', canvas, 'var-http', 'frame-1', 'Ticket details', preview, '/chats', '--section', 'Swap a Linear ticket', '--note', 'Inline picker', '--context', docFile)
  await setSectionOrientation(canvas, 'Swap a Linear ticket', { problem: 'Swap Linear issues inline.' })

  const api = createReviewApi(canvas)
  const server = createServer((req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`
    const url = new URL(req.url, origin)
    const route = url.pathname.replace(/^\/__inspector-flow\//, '')
    void api(req, res, origin, route, url)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`

  // Cross-origin POST is rejected.
  const cross = await fetch(`${origin}/__inspector-flow/marks`, {
    method: 'POST',
    headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'add', variantId: 'var-http', reaction: 'up', rect: [0.1, 0.1, 0.2, 0.2] }),
  })
  assert.equal(cross.status, 403)

  // Same-origin POST writes deterministically and immediately appears in review-context and marks-trail.
  const posted = await fetch(`${origin}/__inspector-flow/marks`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'add', variantId: 'var-http', reaction: 'heart', rect: [0.1, 0.2, 0.3, 0.2], note: 'Keep this spacing' }),
  })
  assert.equal(posted.status, 200)
  const postedJson = await posted.json()
  assert.equal(postedJson.ok, true)
  assert.equal(postedJson.value.mark.reaction, 'heart')

  const bulk = await (await fetch(`${origin}/__inspector-flow/review-context`)).json()
  assert.equal(bulk.ok, true)
  assert.equal(bulk.value.sections[0].problem, 'Swap Linear issues inline.')
  assert.equal(bulk.value.variants[0].marks.length, 1)
  assert.equal(bulk.value.variants[0].marks[0].reaction, 'heart')

  const detail = await (await fetch(`${origin}/__inspector-flow/review-context?id=var-http`)).json()
  assert.equal(detail.value.doc.question, 'Does separating Blocking this draft remove confusion?')
  assert.equal(detail.value.marks.marks.length, 1)

  const trail = await (await fetch(`${origin}/__inspector-flow/marks-trail`)).json()
  assert.equal(trail.value.events.length, 1)
  assert.equal(trail.value.events[0].note, 'Keep this spacing')
})

test('CLI section and marks subcommands read and write deterministic review state', t => {
  const { canvas, preview } = createCanvasFixture(t)
  runCanvas('add', canvas, 'var-cli', 'frame-1', 'Ticket details', preview, '/chats', '--section', 'Swap a Linear ticket', '--note', 'Inline picker')

  const setSec = JSON.parse(runCanvas('section', 'set', canvas, 'Swap a Linear ticket', '--problem', 'Swap issues inline.', '--explored', 'Inline picker and popover.'))
  assert.equal(setSec.hasDoc, true)
  const listSec = JSON.parse(runCanvas('section', 'list', canvas))
  assert.equal(listSec.length, 1)
  assert.equal(listSec[0].problem, 'Swap issues inline.')

  const addedChanged = JSON.parse(runCanvas('marks', 'add', canvas, 'var-cli', '--changed', '--rect', '0.1,0.2,0.3,0.1', '--label', 'Blocking row'))
  assert.equal(addedChanged.mark.kind, 'changed')
  const addedReact = JSON.parse(runCanvas('marks', 'add', canvas, 'var-cli', '--reaction', 'up', '--rect', '0.1,0.2,0.3,0.1', '--note', 'Clearer'))
  assert.equal(addedReact.mark.reaction, 'up')
  const disp = JSON.parse(runCanvas('marks', 'disposition', canvas, 'var-cli', 'contender'))
  assert.equal(disp.disposition, 'contender')
  const arrowMark = JSON.parse(runCanvas('marks', 'add', canvas, 'var-cli', '--shape', 'arrow', '--points', '0.1,0.2,0.5,0.6'))
  assert.equal(arrowMark.mark.shape, 'arrow')
  assert.deepEqual(arrowMark.mark.points, [0.1, 0.2, 0.5, 0.6])
  assert.equal(arrowMark.mark.reaction, undefined)

  const rootComment = JSON.parse(runCanvas('marks', 'comment', canvas, 'var-cli', '--body', 'Kept picker inline so drafts stay visible.', '--mark', arrowMark.mark.id))
  assert.equal(rootComment.comment.author.name, 'Agent')
  const replyComment = JSON.parse(runCanvas('marks', 'comment', canvas, 'var-cli', '--body', 'Yes, keep inline.', '--author', 'Reviewer', '--role', 'human', '--parent', rootComment.comment.id))
  assert.equal(replyComment.comment.parentId, rootComment.comment.id)
  // Flat 1-level threading normalizes replies-to-replies onto root parentId.
  const nestedReply = JSON.parse(runCanvas('marks', 'comment', canvas, 'var-cli', '--body', 'Also bump contrast.', '--author', 'Reviewer', '--role', 'human', '--parent', replyComment.comment.id))
  assert.equal(nestedReply.comment.parentId, rootComment.comment.id)

  const trail = JSON.parse(runCanvas('marks', 'trail', canvas, '--limit', '20'))
  assert.deepEqual(trail.events.map(e => e.action), ['add', 'disposition', 'add', 'comment', 'comment'])
})

test('review HTTP API supports update, focus voice trail, and Loom comment reactions', async t => {
  const { canvas, preview } = createCanvasFixture(t)
  runCanvas('add', canvas, 'var-v4', 'frame-1', 'Ticket details', preview, '/chats', '--section', 'Swap a Linear ticket')

  const api = createReviewApi(canvas)
  const server = createServer((req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`
    const url = new URL(req.url, origin)
    const route = url.pathname.replace(/^\/__inspector-flow\//, '')
    void api(req, res, origin, route, url)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const post = body => fetch(`${origin}/__inspector-flow/marks`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then(r => r.json())

  const added = await post({ action: 'add', variantId: 'var-v4', shape: 'line', points: [0.1, 0.3, 0.7, 0.3] })
  assert.equal(added.ok, true)
  assert.equal(added.value.mark.shape, 'line')
  assert.equal(added.value.mark.reaction, undefined)

  const updated = await post({ action: 'update', variantId: 'var-v4', markId: added.value.mark.id, reaction: 'down' })
  assert.equal(updated.ok, true)
  assert.equal(updated.value.mark.reaction, 'down')
  assert.equal(updated.value.mark.callsign, added.value.mark.callsign)

  const focused = await post({ action: 'focus', variantId: 'var-v4' })
  assert.equal(focused.ok, true)
  assert.equal(focused.value.action, 'focus')

  const select = element => post({ action: 'selectElement', variantId: 'var-v4', element })
  const target = { tag: 'button', label: '  Ticket\n  picker ', slot: 'trigger', rect: [0.1, 0.2, 0.23456, 0.1] }
  const selection = await select(target)
  assert.equal(selection.ok, true)
  assert.deepEqual(selection.value.element, { ...target, label: 'Ticket picker', rect: [0.1, 0.2, 0.2346, 0.1] })
  for (const invalid of [null, [], {}, { ...target, id: 'x'.repeat(121) }, { ...target, label: {} },
    { ...target, innerText: 'Page content' }, { ...target, rect: [0.9, 0.2, 0.5, 0.1] }]) {
    assert.equal((await select(invalid)).ok, false)
  }

  const commented = await post({ action: 'comment', variantId: 'var-v4', body: 'Looks clean.', author: { name: 'Agent', role: 'agent' } })
  const reacted = await post({ action: 'reactComment', variantId: 'var-v4', commentId: commented.value.comment.id, reaction: 'up' })
  assert.deepEqual(reacted.value.comment.reactions, ['up'])
  const unReacted = await post({ action: 'reactComment', variantId: 'var-v4', commentId: commented.value.comment.id, reaction: 'up' })
  assert.deepEqual(unReacted.value.comment.reactions, [])

  const settled = await post({ action: 'settleSection', section: 'V4', settled: true })
  assert.equal(settled.ok, true)
  assert.ok(settled.value.settledAt)
  const ctxAfterSettle = await (await fetch(`${origin}/__inspector-flow/review-context`)).json()
  assert.equal(ctxAfterSettle.value.sections.find(s => s.section === 'V4')?.settledAt, settled.value.settledAt)
  const unsettled = await post({ action: 'settleSection', section: 'V4', settled: false })
  assert.equal(unsettled.value.settledAt, null)

  const trail = await (await fetch(`${origin}/__inspector-flow/marks-trail`)).json()
  assert.deepEqual(trail.value.events.map(e => e.action), ['add', 'update', 'focus', 'select_element', 'react_comment', 'react_comment', 'settle', 'unsettle'])
  assert.deepEqual(trail.value.events[3], selection.value)
})
