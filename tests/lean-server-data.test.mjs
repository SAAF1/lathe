import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import fs, { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import * as catalog from '../scripts/flow/canvas.mjs'
import { createReviewApi } from '../scripts/flow/review-api.mjs'
import { MARKS_LIMITS } from '../scripts/flow/variant-marks-io.mjs'
import { createReviewStore } from '../scripts/flow/variant-review-store.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lean-canvas-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(root, 'map.json'), JSON.stringify({ frames: [{ id: 'a', label: 'Home' }] }))
  for (const [id, anchor, extra] of [['flow', 'a', { steps: [{ key: 'one', route: '/one', sectionPath: ['original'] }, { key: 'two', route: '/two' }] }], ['other', 'b', {}]]) {
    const dir = join(root, 'variants', id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'frame.json'), JSON.stringify({ id, anchor, route: '/', section: 'Shared', created: 1, ...extra }))
  }
  return root
}

async function startHost(t, root) {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  const child = spawn(process.execPath, ['scripts/flow/serve.mjs', root, String(port), root])
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill()
    await exited
  })
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw Error('Server exited') })])
  const origin = 'http://127.0.0.1:' + port
  const base = origin + '/__inspector-flow/'
  return { origin, base }
}

function traceReads(t) {
  const reads = []
  const read = fs.readFile
  const mock = t.mock.method(fs, 'readFile', (path, ...args) => {
    reads.push(String(path))
    return read(path, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  return reads
}

test('catalog validates disk changes, isolates returned objects, and reuses unchanged manifests', async t => {
  const root = await fixture(t)
  const reads = traceReads(t)
  const first = await catalog.canvasVariants(root)
  first[0].sectionPath.push('poison')
  const warm = await catalog.canvasVariants(root)
  assert.deepEqual(warm[0].sectionPath, ['original'])
  assert.equal(reads.filter(path => basename(path) === 'frame.json').length, 2)
  catalog.invalidateCanvasCatalog(root, 'flow')
  await catalog.canvasVariants(root)
  assert.equal(reads.filter(path => basename(path) === 'frame.json').length, 3)
  const other = join(root, 'variants/other/frame.json')
  await writeFile(other, '{"id":"other","label":"external update"}')
  assert.equal((await catalog.canvasVariants(root, 'other'))[0].label, 'external update')
  await rename(join(root, 'variants/flow'), join(root, 'away'))
  assert.deepEqual((await catalog.canvasVariants(root)).map(item => item.id), ['other'])
})

test('review summary avoids mark and context reads; anchored sections isolate matching flow steps', async t => {
  const root = await fixture(t)
  const step = join(root, 'variants/flow/steps/one')
  await mkdir(step, { recursive: true })
  await writeFile(join(step, 'marks.json'), JSON.stringify({ version: 1, revision: 1, marks: [{ callsign: 'Amber' }] }))
  await writeFile(join(root, 'variants/other/marks.json'), JSON.stringify({ version: 1, revision: 1, marks: [{ callsign: 'Cedar' }] }))
  const handler = createReviewApi(root)
  async function get(query) {
    let result
    const response = { writeHead() {}, end(body) { result = JSON.parse(body) } }
    await handler({ method: 'GET' }, response, 'http://localhost', 'review-context', new URL('http://localhost/' + query))
    assert.equal(result.ok, true, result.error)
    return result.value
  }
  const reads = traceReads(t)
  const summary = await get('?summary=1')
  assert.equal(summary.summaryOnly, true)
  assert.equal(summary.variantCount, 3)
  assert.deepEqual(summary.variants, [])
  assert.equal(reads.some(path => ['marks.json', 'context.md'].includes(basename(path))), false)
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 50_000)
  const key = JSON.stringify(['a', 'Shared'])
  const section = await get('?section=' + encodeURIComponent(key))
  assert.equal(section.sectionKey, key)
  const prefixed = await get('?section=' + encodeURIComponent('section:[ "a", "Shared" ]'))
  assert.deepEqual(prefixed, section)
  assert.deepEqual(section.variants.map(item => item.id), ['flow', 'flow~one', 'flow~two'])
  assert.deepEqual(section.usedCallsigns, ['Amber'])
  assert.equal(summary.markCountsBySection[key], null)
  const hydratedSummary = await get('?summary=1')
  assert.equal(hydratedSummary.markCountsBySection[key], 1)
  assert.deepEqual(hydratedSummary.usedCallsigns, ['Amber'])
  await writeFile(join(step, 'marks.json'), JSON.stringify({ version: 1, revision: 2, marks: [{ callsign: 'Amber' }, { callsign: 'Bravo' }] }))
  assert.equal((await get('?summary=1')).markCountsBySection[key], null)
  await writeFile(join(step, 'marks.json'), JSON.stringify({ version: 1, revision: 3, marks: [{ callsign: 'Amber' }] }))
  assert.equal(reads.includes(join(root, 'variants/other/marks.json')), false)
  const full = await get('')
  assert.deepEqual(section.variants, full.variants.filter(item => item.anchor === 'a'))
  assert.equal((await get('?id=flow~one')).marks.marks[0].callsign, 'Amber')
})

test('review comments enforce the UTF-8 file limit before writing and can recover a legacy thread by deletion', async t => {
  const root = await fixture(t)
  const { origin, base } = await startHost(t, root)
  const file = join(root, 'variants/other/marks.json')
  async function post(change) {
    const response = await fetch(base + 'marks', {
      method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ variantId: 'other', ...change }),
    })
    return { status: response.status, ...await response.json() }
  }
  const comment = body => post({ action: 'comment', body, author: { name: 'Reviewer', role: 'human' } })
  const fullBody = '界'.repeat(MARKS_LIMITS.maxCommentBody)
  let before, doc, legacy, extra
  do {
    assert.equal((await comment(fullBody)).status, 200)
    before = await fs.readFile(file)
    doc = JSON.parse(before)
    extra = { ...doc.comments[0], id: randomUUID() }
    legacy = JSON.stringify({ ...doc, revision: doc.revision + 1, comments: [...doc.comments, extra] }, null, 2) + '\n'
  } while (Buffer.byteLength(legacy) <= MARKS_LIMITS.maxFileBytes)

  const bodyBytesLeft = Buffer.byteLength(fullBody) - (Buffer.byteLength(legacy) - MARKS_LIMITS.maxFileBytes)
  const exactBody = '界'.repeat(Math.floor(bodyBytesLeft / 3)) + 'x'.repeat(bodyBytesLeft % 3)
  const trail = await fs.readFile(join(root, 'review-marks.jsonl'))
  const rejected = await comment(exactBody + 'x')
  assert.equal(rejected.status, 413)
  assert.match(rejected.error, /exceed.*bytes/i)
  assert.deepEqual(await fs.readFile(file), before)
  assert.deepEqual(await fs.readFile(join(root, 'review-marks.jsonl')), trail)
  const context = await (await fetch(base + 'review-context?id=other')).json()
  assert.deepEqual(context.value.marks.comments, doc.comments)
  assert.equal((await comment(exactBody)).status, 200)
  assert.equal((await fs.stat(file)).size, MARKS_LIMITS.maxFileBytes)

  await writeFile(file, legacy)
  const removed = await post({ action: 'deleteComment', commentId: extra.id })
  assert.equal(removed.status, 200)
  assert.deepEqual(JSON.parse(await fs.readFile(file)).comments, doc.comments)
  assert.ok((await fs.stat(file)).size <= MARKS_LIMITS.maxFileBytes)
  assert.equal((await comment('Recovered.')).status, 200)
  await writeFile(file, legacy + ' '.repeat(8 * 1024))
  assert.match((await post({ action: 'deleteComment', commentId: extra.id })).error, /Saved marks file exceeds size limit/)
})

test('a 1,200-screen boot reuses the map catalog and sends a small review summary', async t => {
  const root = await fixture(t)
  // 1,000 manifests, including a multi-step owner. Warm the catalog through
  // the same call the workspace map makes before fetching its review summary.
  const extra = Array.from({ length: 998 }, (_, n) => ({
    id: 'v-' + n, anchor: 'a', section: 'Group ' + (n % 120),
    ...(n === 0 ? { steps: Array.from({ length: 200 }, (_, i) => ({ key: 's' + i })) } : {}),
  }))
  for (let i = 0; i < extra.length; i += 32) {
    await Promise.all(extra.slice(i, i + 32).map(async frame => {
      const dir = join(root, 'variants', frame.id)
      await mkdir(dir)
      await writeFile(join(dir, 'frame.json'), JSON.stringify(frame))
    }))
  }
  assert.equal((await catalog.canvasVariants(root)).length, 1200)
  const reads = traceReads(t)
  await catalog.canvasVariants(root)
  const { base } = await startHost(t, root)
  await (await fetch(base + 'variant-review-store.mjs')).arrayBuffer()
  const start = performance.now()
  const response = await fetch(base + 'review-context?summary=1')
  const body = await response.text()
  assert.equal(response.status, 200)
  t.diagnostic('First summary on workspace connection: ' + (performance.now() - start).toFixed(1) + ' ms, ' + Buffer.byteLength(body) + ' bytes')
  assert.equal(JSON.parse(body).value.variantCount, 1200)
  assert.ok(Buffer.byteLength(body) < 50_000)
  assert.equal(reads.some(path => ['frame.json', 'marks.json'].includes(basename(path))), false)
})

test('store boots with a summary, shares section loads, and protects a mutation from stale hydration', async t => {
  const requests = []
  let resume
  const item = { id: 'v', section: 'S', marks: [{ callsign: 'Amber' }] }
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url)
    if (url.endsWith('section=T')) await new Promise(resolve => { resume = resolve })
    const value = url === './marks' ? { state: { marks: [], comments: [{ id: 'saved' }] } } :
      { sections: [], queueState: {}, variants: url.endsWith('summary=1') ? [] : [item], usedCallsigns: [] }
    return Response.json({ ok: true, value })
  })
  const store = createReviewStore()
  await store.loadAll()
  assert.deepEqual(requests, ['./review-context?summary=1'])
  assert.deepEqual(await Promise.all([store.ensureSectionLoaded('S'), store.ensureSectionLoaded('S')]), [true, true])
  await store.ensureSectionLoaded('S')
  assert.deepEqual(requests.slice(1), ['./review-context?section=S'])
  assert.deepEqual(store.marksOf('v'), item.marks)
  const stale = store.ensureSectionLoaded('T')
  await store.mutateMark({ variantId: 'v', action: 'comment' })
  resume()
  assert.equal(await stale, false)
  assert.deepEqual(store.commentsOf('v'), [{ id: 'saved' }])
  await store.ensureSectionLoaded('S')
  assert.equal(requests.filter(url => url.endsWith('section=S')).length, 2)
  await store.ensureAllLoaded()
  await store.ensureAllLoaded()
  assert.equal(requests.filter(url => url === './review-context').length, 1)
})

test('an open canvas ignores unrelated writes and publishes an external manifest edit', async t => {
  const root = await fixture(t)
  const { base } = await startHost(t, root)
  const stream = await fetch(base + 'proposal-events?previewOrigins=on-demand', { signal: AbortSignal.timeout(8000) })
  const reader = stream.body.getReader()
  t.after(() => reader.cancel().catch(() => {}))
  let buffer = ''
  async function nextActivity() {
    while (!buffer.includes('event: activity\ndata: ') || !/event: activity\ndata: [^\n]+\n\n/.test(buffer)) {
      const chunk = await reader.read()
      assert.equal(chunk.done, false)
      buffer += Buffer.from(chunk.value).toString()
    }
    const match = /event: activity\ndata: ([^\n]+)\n\n/.exec(buffer)
    buffer = buffer.slice(match.index + match[0].length)
    return JSON.parse(match[1])
  }
  await nextActivity()
  const next = nextActivity()
  await writeFile(join(root, 'variants/scratch'), 'irrelevant')
  const noise = await Promise.race([next, new Promise(resolve => setTimeout(() => resolve('quiet'), 200))])
  assert.equal(noise, 'quiet')
  await writeFile(join(root, 'variants/other/frame.json'), JSON.stringify({ id: 'other', label: 'Revised', section: 'Renamed', route: '/', anchor: 'b' }))
  assert.equal((await next).variants.find(item => item.id === 'other').label, 'Revised')
  const summary = await (await fetch(base + 'review-context?summary=1')).json()
  assert.ok(summary.value.sections.some(item => item.section === 'Renamed'))
})

test('preview residency endpoints require same-origin requests and support an absent origin manager', async t => {
  const root = await fixture(t)
  const { origin, base } = await startHost(t, root)
  const asset = await fetch(base + 'workspace.mjs')
  assert.equal(asset.headers.get('cache-control'), 'no-cache')
  const tag = asset.headers.get('etag')
  assert.ok(tag)
  assert.equal((await fetch(base + 'workspace.mjs', { headers: { 'if-none-match': tag } })).status, 304)
  const post = { method: 'POST', headers: { origin }, body: '{"id":"missing"}' }
  assert.equal((await fetch(base + 'release-preview-origin', { ...post, headers: {} })).status, 403)
  assert.deepEqual(await (await fetch(base + 'release-preview-origin', post)).json(), { ok: true, released: false, activeCount: 0 })
  assert.equal((await fetch(base + 'preview-origin-stats', { headers: { origin: 'http://other.local' } })).status, 403)
  assert.deepEqual(await (await fetch(base + 'preview-origin-stats', { headers: { 'sec-fetch-site': 'same-origin' } })).json(), { ok: true, activeCount: 0 })
})
