import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createRecord } from '../scripts/flow/sketch-objects.mjs'
import { sketchAssetStore, sketchStore } from '../scripts/flow/sketch-store.mjs'
import { readReviewTrail } from '../scripts/flow/variant-marks-io.mjs'

const origin = 'http://127.0.0.1:5050'
async function request(store, method, url, name = '', type = 'image/png', body = '', from = origin) {
  const input = Object.assign(Readable.from([Buffer.from(body)]), { method, url, headers: { origin: from, 'content-type': type } })
  const result = {}
  await store(input, {
    writeHead(status, headers) { Object.assign(result, { status, headers }); return this },
    end(data) { result.body = data && Buffer.from(data).toString() },
  }, origin, name)
  return result
}
async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), 'sketch-photos-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('mip reads fall back to the exact original until a WebP is atomically published', async t => {
  const root = await directory(t)
  const store = sketchAssetStore(root)
  const upload = await request(store, 'POST', '/sketch-assets', '', 'image/png', 'original')
  const { asset } = JSON.parse(upload.body)
  const url = '/sketch-assets/' + asset
  const small = () => request(store, 'GET', url + '?mip=512', asset)
  const publish = body => request(store, 'POST', '/sketch-assets?mipFor=' + asset, '', 'image/webp', body)
  const fallback = await small()
  assert.equal(fallback.body, 'original')
  assert.equal(fallback.headers['content-type'], 'image/png')
  assert.doesNotMatch(fallback.headers['cache-control'], /immutable/)
  assert.equal((await publish('first')).status, 200)
  const mip = await small()
  assert.equal(mip.headers['content-type'], 'image/webp')
  assert.equal(mip.body, 'first')
  const mipFile = join(root, 'sketch-assets/.mips', asset.replace(/\.png$/, '.webp'))
  await link(mipFile, join(root, 'previous'))
  assert.equal((await publish('second')).status, 200)
  assert.equal(await readFile(join(root, 'previous'), 'utf8'), 'first')
  assert.equal((await small()).body, 'second')
  assert.equal((await request(store, 'GET', url, asset)).body, 'original')
})

test('sidecars require a local WebP upload and a valid existing original', async t => {
  const store = sketchAssetStore(await directory(t))
  const asset = randomUUID() + '.jpg'
  const post = (name, type = 'image/webp', from = origin) =>
    request(store, 'POST', '/sketch-assets?mipFor=' + encodeURIComponent(name), '', type, 'bytes', from)
  assert.equal((await post('../' + asset)).status, 400)
  assert.equal((await post('')).status, 400)
  assert.equal((await post(asset, 'image/png')).status, 415)
  assert.equal((await post(asset, 'image/webp', 'https://example.org')).status, 403)
  assert.equal((await post(asset)).status, 404)
  assert.equal((await request(store, 'GET', '/sketch-assets/', '.mips/' + asset)).status, 404)
})

test('sketch revision replacement preserves the old file, accepts a replay, and rejects a different stale writer', async t => {
  const root = await directory(t)
  const store = sketchStore(root)
  const put = (revision, objects) => request(store, 'PUT', '/sketches.json', '', 'application/json', JSON.stringify({ version: 1, revision, objects }))
  const rectangle = createRecord('rectangle', 0, 0)
  assert.equal((await put(0, [])).status, 200)
  await link(join(root, 'sketches.json'), join(root, 'previous'))
  const writes = [[rectangle], [{ ...rectangle, x: 10 }]]
  const replies = await Promise.all(writes.map(objects => put(1, objects)))
  assert.deepEqual(replies.map(result => result.status).sort(), [200, 409])
  assert.equal(JSON.parse(await readFile(join(root, 'previous'))).revision, 1)
  const file = join(root, 'sketches.json')
  const saved = JSON.parse(await readFile(file))
  assert.deepEqual(saved, { version: 1, revision: 2, objects: writes[replies.findIndex(result => result.status === 200)] })
  const replay = await put(1, [Object.fromEntries(Object.entries(saved.objects[0]).reverse())])
  assert.equal(replay.status, 200)
  assert.deepEqual(JSON.parse(replay.body), { revision: 2 })
  assert.equal((await put(3, saved.objects)).status, 409)
  assert.deepEqual(JSON.parse(await readFile(file)), saved)
})

test('only committed sketch changes enter the trail and a trail failure preserves the sketch', async t => {
  const root = await directory(t)
  const store = sketchStore(root)
  const put = (revision, objects) => request(store, 'PUT', '/sketches.json', '', 'application/json',
    JSON.stringify({ version: 1, revision, objects }))
  const paint = { color: '#fff', opacity: 100, visible: true }
  const frame = { id: randomUUID(), kind: 'frame', name: 'Draft', callsign: 'Amber', sectionKey: 'Overview',
    x: 3, y: 4, width: 80, height: 90, weight: 1, stroke: '#000', paint }
  const note = { id: randomUUID(), kind: 'text', x: 3, y: 4, paint, fontSize: 16, fontWeight: 400,
    text: '  Try\n  ' + 'x'.repeat(230) }
  assert.equal((await put(0, [frame, note])).status, 200)
  assert.equal((await put(0, [])).status, 409)
  assert.equal((await put(1, [note, { ...frame, paint: { visible: true, opacity: 100, color: '#fff' } }])).status, 200)
  assert.equal((await put(2, [note, { ...frame, name: 'Final' }])).status, 200)
  assert.equal((await put(3, [note])).status, 200)
  const { events } = await readReviewTrail(root)
  assert.deepEqual(events.map(e => e.action), ['sketch_add', 'sketch_add', 'sketch_update', 'sketch_delete'])
  assert.equal(events[1].text, 'Try ' + 'x'.repeat(216))
  const { eventId, at, ...deleted } = events.at(-1)
  assert.ok(eventId && Date.parse(at))
  assert.deepEqual(deleted, { action: 'sketch_delete', sketchId: frame.id, kind: 'frame',
    callsign: 'Amber', sectionKey: 'Overview', name: 'Final' })
  await rm(join(root, 'review-marks.jsonl'))
  await mkdir(join(root, 'review-marks.jsonl'))
  assert.equal((await put(4, [])).status, 200)
  assert.deepEqual(JSON.parse((await request(store, 'GET', '/sketches.json')).body),
    { version: 1, revision: 5, objects: [] })
})

test('symlinked thumbnail directories and files outside sketch-assets are rejected with 403', async t => {
  const root = await directory(t)
  const outside = await directory(t)
  const store = sketchAssetStore(root)
  const upload = await request(store, 'POST', '/sketch-assets', '', 'image/png', 'original')
  const { asset } = JSON.parse(upload.body)
  await writeFile(join(outside, 'secret.txt'), 'secret')
  await symlink(outside, join(root, 'sketch-assets/.mips'))
  assert.equal((await request(store, 'POST', '/sketch-assets?mipFor=' + asset, '', 'image/webp', 'evil')).status, 403)
  assert.equal((await request(store, 'GET', '/sketch-assets/' + asset + '?mip=512', asset)).status, 403)
  await rm(join(root, 'sketch-assets/.mips'))
  await mkdir(join(root, 'sketch-assets/.mips'), { recursive: true })
  await symlink(join(outside, 'secret.txt'), join(root, 'sketch-assets/.mips', asset.replace(/\.png$/, '.webp')))
  assert.equal((await request(store, 'GET', '/sketch-assets/' + asset + '?mip=512', asset)).status, 403)
})
