import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { frameKey, stableFrameId } from '../scripts/flow/frame-id.mjs'
import { processInboxPrompt } from '../scripts/flow/prompt-decipher.mjs'
import { loadCanvasTargetIndex } from '../scripts/flow/prompt-decipher-io.mjs'
import { buildDecipherPrompt } from '../scripts/flow/prompt-decipher-prompt.mjs'
import { createReviewApi } from '../scripts/flow/review-api.mjs'
import { sketchStore } from '../scripts/flow/sketch-store.mjs'
import { addVariantComment, recordVariantFocus } from '../scripts/flow/variant-feedback.mjs'
import { MARKS_LIMITS } from '../scripts/flow/variant-marks-io.mjs'
import { addVariantMark, readVariantMarks, setVariantDisposition } from '../scripts/flow/variant-marks.mjs'

const canvasCli = fileURLToPath(new URL('../scripts/flow/canvas.mjs', import.meta.url))
const runCanvas = (...args) => execFileSync(process.execPath, [canvasCli, ...args], { encoding: 'utf8' })
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const home = stableFrameId(frameKey({ route: '/' }))
const gone = stableFrameId(frameKey({ route: '/gone' }))

// A saved canvas with two mapped screens and one variant on the first.
function createCanvas(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inspector-test-screens-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const capture = join(root, 'capture'), preview = join(root, 'preview'), canvas = join(root, 'canvas')
  mkdirSync(capture)
  mkdirSync(preview)
  writeFileSync(join(capture, 'frame-1.png'), 'home photo')
  writeFileSync(join(capture, 'map.json'), JSON.stringify({
    origin: 'http://127.0.0.1:4173', viewport: { width: 1280, height: 800 }, connections: [],
    frames: [
      { id: 'frame-1', route: '/', label: 'Home', steps: [], checkpoint: [], image: 'frame-1.png' },
      { id: 'frame-2', route: '/gone', label: 'Gone', steps: [], checkpoint: [] },
    ],
  }))
  writeFileSync(join(preview, 'index.html'), '<!doctype html><title>Preview</title><h1>Home</h1>\n')
  runCanvas('init', canvas, capture)
  runCanvas('add', canvas, 'var-a', 'frame-1', 'Home draft', preview, '/')
  return { root, canvas, preview }
}

async function startApi(t, canvas) {
  const api = createReviewApi(canvas)
  const server = createServer((request, response) => {
    const url = new URL(request.url, origin)
    void api(request, response, origin, url.pathname.replace(/^\/__inspector-flow\//, ''), url)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const post = async body => {
    const response = await fetch(`${origin}/__inspector-flow/marks`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    return { status: response.status, ...(await response.json()) }
  }
  const get = async query => (await fetch(`${origin}/__inspector-flow/review-context${query}`)).json()
  return { post, get }
}

test('official screens keep marks, 1,000-character comments and reactions through the review API', async t => {
  const { canvas } = createCanvas(t)
  const { post, get } = await startApi(t, canvas)
  const variantBefore = await post({ action: 'add', variantId: 'var-a', reaction: 'up', rect: [0.1, 0.1, 0.2, 0.2] })
  assert.equal(variantBefore.value.mark.callsign, 'Amber')

  const added = await post({ action: 'add', variantId: 'screen:frame-1', rect: [0.2, 0.2, 0.3, 0.1], callsign: 'Amber' })
  assert.equal(added.ok, true)
  const mark = added.value.mark
  assert.equal(mark.callsign, 'Bravo', 'callsigns stay unique across variants and official screens')
  assert.equal(mark.spokenRef, 'Home · Bravo')
  assert.match(mark.snapshotDigest, /^[a-f0-9]{64}$/, 'a screen mark records its photo fingerprint')
  assert.ok(existsSync(join(canvas, 'screens', 'frame-1', 'marks.json')))
  assert.ok(!existsSync(join(canvas, 'variants', 'frame-1')))

  const body = 'x'.repeat(MARKS_LIMITS.maxCommentBody)
  const comment = await post({ action: 'comment', variantId: 'screen:frame-1', markId: mark.id, body, author: { name: 'Reviewer', role: 'human' } })
  assert.equal(comment.value.comment.body.length, 1000)
  const tooLong = await post({ action: 'comment', variantId: 'screen:frame-1', markId: mark.id, body: body + 'y' })
  assert.equal(tooLong.status, 400)
  assert.match(tooLong.error, /1001\/1000/)
  const reacted = await post({ action: 'reactComment', variantId: 'screen:frame-1', commentId: comment.value.comment.id, reaction: 'heart' })
  assert.deepEqual(reacted.value.comment.reactions, ['heart'])
  const updated = await post({ action: 'update', variantId: 'screen:frame-1', markId: mark.id, reaction: 'up' })
  assert.equal(updated.value.mark.reaction, 'up')

  for (const variantId of ['screen:../map', 'screen:', 'screen:frame-1~x', 'screen:frame-404']) {
    const refused = await post({ action: 'add', variantId, rect: [0.1, 0.1, 0.1, 0.1] })
    assert.equal(refused.status, 400, variantId)
  }
  assert.equal((await post({ action: 'disposition', variantId: 'screen:frame-1', disposition: 'chosen' })).status, 400)

  const full = await get('')
  const screen = full.value.screens.find(item => item.id === 'screen:frame-1')
  assert.equal(screen.label, 'Home')
  assert.equal(screen.route, '/')
  assert.equal(screen.detached, null)
  assert.equal(screen.marks[0].reaction, 'up')
  assert.equal(screen.comments[0].markId, mark.id)
  assert.deepEqual(full.value.variants.find(item => item.id === 'var-a').marks.map(item => item.callsign), ['Amber'], 'variant marks are untouched')
  assert.ok(full.value.usedCallsigns.includes('Bravo'))
  const summary = await get('?summary=1')
  assert.equal(summary.value.screens[0].comments.length, 1, 'the boot summary carries official-screen feedback')
  const detail = await get('?id=screen:frame-1')
  assert.equal(detail.value.kind, 'screen')
  assert.equal(detail.value.marks.length, 1)
  assert.equal((await get('?id=screen:frame-404')).ok, false)

  const deletedComment = await post({ action: 'deleteComment', variantId: 'screen:frame-1', commentId: comment.value.comment.id })
  assert.equal(deletedComment.value.comments.length, 0)
  const deleted = await post({ action: 'delete', variantId: 'screen:frame-1', markId: mark.id })
  assert.equal(deleted.value.marks.length, 0)
  assert.equal((await readVariantMarks(canvas, 'var-a')).marks.length, 1)
})

test('official-screen marks go stale when the screen photo changes', async t => {
  const { canvas } = createCanvas(t)
  const { mark } = await addVariantMark(canvas, 'screen:frame-1', { rect: [0.1, 0.1, 0.2, 0.2] })
  assert.equal((await readVariantMarks(canvas, 'screen:frame-1')).marks[0].snapshotStale, false)
  writeFileSync(join(canvas, 'frame-1.png'), 'recaptured photo')
  const after = await readVariantMarks(canvas, 'screen:frame-1')
  assert.equal(after.marks[0].id, mark.id)
  assert.equal(after.marks[0].snapshotStale, true)
})

test('voice feedback sees official screens by label and route and posts notes to them', async t => {
  const { canvas } = createCanvas(t)
  const { mark } = await addVariantMark(canvas, 'screen:frame-1', { rect: [0.1, 0.1, 0.2, 0.2], callsign: 'Falcon' })
  await recordVariantFocus(canvas, 'screen:frame-2')
  const index = await loadCanvasTargetIndex(canvas, { gestureIds: ['screen:frame-2'] })
  assert.deepEqual(index.variants.get('screen:frame-1'), { id: 'screen:frame-1', label: 'Home', section: null, route: '/', official: true })
  assert.equal(index.variants.get('screen:frame-2').label, 'Gone', 'a focused screen with no feedback yet is still a target')
  const prompt = buildDecipherPrompt('Falcon is too loud', [], index, { mentioned: [{ variantId: 'screen:frame-1', markId: mark.id, callsign: 'Falcon' }] })
  assert.match(prompt, /"variantId":"screen:frame-1","label":"Home","official":true,"route":"\/"/)

  const spoken = 'Falcon is too loud.'
  const result = await processInboxPrompt(canvas, { prompt_id: 'p-screen', prompt: spoken }, {
    singleActiveCanvas: true, allowAi: true,
    decipherRunner: async () => JSON.stringify({ result: JSON.stringify({ relevant: true, unplaced: [],
      notes: [{ target: { variantId: 'screen:frame-1', callsign: 'falcon' }, note: 'Too loud.', quotes: [spoken] }] }) }),
  })
  assert.deepEqual(result.commentsFailed, [])
  const comments = (await readVariantMarks(canvas, 'screen:frame-1')).comments
  assert.equal(comments.length, 1)
  assert.equal(comments[0].markId, mark.id)
  assert.equal(comments[0].source, 'voice')
})

test('canvas refresh moves official-screen feedback to new IDs and keeps vanished screens detached', async t => {
  const { root, canvas } = createCanvas(t)
  await addVariantMark(canvas, 'screen:frame-1', { rect: [0.1, 0.1, 0.2, 0.2] })
  await addVariantComment(canvas, 'screen:frame-1', { body: 'Keep the hero calm.', author: { name: 'Reviewer', role: 'human' } })
  const { mark } = await addVariantMark(canvas, 'screen:frame-2', { rect: [0.1, 0.1, 0.2, 0.2] })
  await addVariantComment(canvas, 'screen:frame-2', { body: 'This page should stay.', markId: mark.id })

  const capture = (name, frames) => {
    const dir = join(root, name)
    mkdirSync(dir)
    writeFileSync(join(dir, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:4173', viewport: { width: 1280, height: 800 }, connections: [],
      frames: frames.map(([id, route, label]) => ({ id, frameKey: frameKey({ route }), route, label, steps: [], checkpoint: [], status: 'captured' })) }))
    return dir
  }
  const first = JSON.parse(runCanvas('refresh', canvas, capture('fresh', [[home, '/', 'Home']])))
  assert.deepEqual(first.screens, { moved: [{ from: 'frame-1', to: home }], detached: ['frame-2'] })
  assert.ok(!existsSync(join(canvas, 'screens', 'frame-1')))
  const moved = await readVariantMarks(canvas, 'screen:' + home)
  assert.equal(moved.comments[0].body, 'Keep the hero calm.')
  assert.equal(moved.marks.length, 1)

  const detached = await readVariantMarks(canvas, 'screen:frame-2')
  assert.equal(detached.detached.label, 'Gone')
  assert.equal(detached.detached.route, '/gone')
  assert.equal(detached.comments[0].body, 'This page should stay.')
  await assert.rejects(addVariantMark(canvas, 'screen:frame-2', { rect: [0.1, 0.1, 0.1, 0.1] }), /no longer in the map/)
  await addVariantComment(canvas, 'screen:frame-2', { body: 'Still discussable while detached.' })
  await assert.rejects(setVariantDisposition(canvas, 'screen:' + home, 'chosen'), /no verdict/)

  const second = JSON.parse(runCanvas('refresh', canvas, capture('again', [[home, '/', 'Home'], [gone, '/gone', 'Gone']])))
  assert.deepEqual(second.screens, { moved: [{ from: 'frame-2', to: gone }], detached: [] }, 'a screen captured again gets its comments back')
  const back = readJson(join(canvas, 'screens', gone, 'marks.json'))
  assert.equal(back.detached, undefined)
  assert.equal(back.comments.length, 2)
  assert.equal(back.marks[0].id, mark.id)
})

test('canvas archive round-trips official-screen feedback, large marks, sketches and pasted images', async t => {
  const { root, canvas, preview } = createCanvas(t)
  await addVariantMark(canvas, 'screen:frame-1', { rect: [0.1, 0.1, 0.2, 0.2] })
  await addVariantComment(canvas, 'screen:frame-1', { body: 'Official screen note.' })
  // Marks may save up to 128 KB; the old import refused anything over 64 KB.
  const bulky = { version: 1, revision: 3, disposition: null, marks: [], comments: Array.from({ length: 90 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, parentId: null,
    author: { name: 'Agent', role: 'agent', initials: 'AI' }, body: 'b'.repeat(1000), reactions: [], createdAt: '2026-12-16T00:00:00.000Z',
  })) }
  const bulkyText = JSON.stringify(bulky, null, 2) + '\n'
  assert.ok(bulkyText.length > 65536 && bulkyText.length < MARKS_LIMITS.maxFileBytes)
  writeFileSync(join(canvas, 'variants', 'var-a', 'marks.json'), bulkyText)

  const asset = '11111111-2222-4333-8444-555555555555.png'
  mkdirSync(join(canvas, 'sketch-assets'))
  writeFileSync(join(canvas, 'sketch-assets', asset), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]))
  writeFileSync(join(canvas, 'sketch-assets', '99999999-2222-4333-8444-555555555555.png'), 'deleted from the sketch')
  const sketches = { version: 1, revision: 2, objects: [{
    id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', kind: 'image', x: 10, y: 20, width: 200, height: 100, radius: 0, weight: 0,
    stroke: '#000000', paint: { color: '#ffffff', opacity: 100, visible: true }, asset,
  }] }
  writeFileSync(join(canvas, 'sketches.json'), JSON.stringify(sketches, null, 2) + '\n')

  const archive = join(root, 'canvas.zip'), imported = join(root, 'imported')
  runCanvas('export', canvas, archive, preview)
  runCanvas('import', archive, imported)

  assert.equal((await readVariantMarks(imported, 'screen:frame-1')).comments[0].body, 'Official screen note.')
  assert.equal((await readVariantMarks(imported, 'var-a')).comments.length, 90)
  assert.deepEqual(readJson(join(imported, 'sketches.json')), sketches)
  assert.deepEqual(readFileSync(join(imported, 'sketch-assets', asset)), readFileSync(join(canvas, 'sketch-assets', asset)))
  assert.ok(!existsSync(join(imported, 'sketch-assets', '99999999-2222-4333-8444-555555555555.png')), 'only images the sketch shows are packed')
  let served = ''
  await sketchStore(imported)({ method: 'GET' }, { writeHead() { return this }, end(text) { served = text } }, 'http://127.0.0.1')
  assert.deepEqual(JSON.parse(served), sketches, 'the canvas server reads the imported sketch with its strict check')

  // P2 archive consistency: export refuses an unreferenced non-detached screen folder instead of writing an unrestorable zip.
  mkdirSync(join(canvas, 'screens', 'frame-orphan'), { recursive: true })
  writeFileSync(join(canvas, 'screens', 'frame-orphan', 'marks.json'), JSON.stringify({ version: 1, revision: 1, disposition: null, marks: [], comments: [] }))
  assert.throws(() => runCanvas('export', canvas, join(root, 'bad.zip'), preview), /missing from the packaged map/)
})

test('refresh pre-validates marks before mutating variants and detaches a near-128 KB vanished screen without stranding folders', async t => {
  const { root, canvas } = createCanvas(t)
  const home = 'frame-111111111111'
  const capture = (name, frames) => {
    const dir = join(root, name)
    mkdirSync(dir)
    writeFileSync(join(dir, 'map.json'), JSON.stringify({
      origin: 'http://127.0.0.1:4100', viewport: { width: 1280, height: 800 }, connections: [],
      frames: frames.map(([id, route, label]) => ({ id, route, label, heading: label, steps: [], checkpoint: [] })),
    }))
    return dir
  }
  // P1-4a: A vanished screen right under 128 KB still detaches cleanly and leaves no .refresh-* staging directory.
  const nearFull = { version: 1, revision: 1, disposition: null, marks: [], comments: Array.from({ length: 100 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, parentId: null,
    author: { name: 'Reviewer', role: 'user', initials: 'RV' }, body: 'x'.repeat(1025), reactions: [], createdAt: '2026-12-16T00:00:00.000Z',
  })) }
  const text = JSON.stringify(nearFull, null, 2) + '\n'
  assert.ok(text.length > 128_000 && text.length <= MARKS_LIMITS.maxFileBytes, 'fixture sits just below 128 KB: ' + text.length)
  mkdirSync(join(canvas, 'screens', 'frame-2'), { recursive: true })
  writeFileSync(join(canvas, 'screens', 'frame-2', 'marks.json'), text)
  await addVariantComment(canvas, 'screen:frame-1', { body: 'Moves to stable home ID.' })

  const refreshed = JSON.parse(runCanvas('refresh', canvas, capture('fresh-1', [[home, '/', 'Home']])))
  assert.deepEqual(refreshed.screens, { moved: [{ from: 'frame-1', to: home }], detached: ['frame-2'] })
  assert.ok(readJson(join(canvas, 'screens', 'frame-2', 'marks.json')).detached.label === 'Gone')
  assert.ok(!existsSync(join(canvas, 'screens', '.refresh')))

  // P1-4b: One corrupt marks.json aborts refresh BEFORE writing variants/*/frame.json or map.json.
  const variantBefore = readFileSync(join(canvas, 'variants', 'var-a', 'frame.json'), 'utf8')
  const mapBefore = readFileSync(join(canvas, 'map.json'), 'utf8')
  mkdirSync(join(canvas, 'screens', 'frame-corrupt'), { recursive: true })
  writeFileSync(join(canvas, 'screens', 'frame-corrupt', 'marks.json'), '{not-json')
  const nextHome = 'frame-222222222222'
  assert.throws(() => runCanvas('refresh', canvas, capture('fresh-2', [[nextHome, '/', 'Home']])))
  assert.equal(readFileSync(join(canvas, 'variants', 'var-a', 'frame.json'), 'utf8'), variantBefore, 'variants stayed untouched on corrupt marks')
  assert.equal(readFileSync(join(canvas, 'map.json'), 'utf8'), mapBefore, 'map.json stayed untouched on corrupt marks')
})
