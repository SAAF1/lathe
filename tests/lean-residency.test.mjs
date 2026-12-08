import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { savedPreviewFrames } from '../scripts/flow/canvas-preview.mjs'
import { createLiveResidency } from '../scripts/flow/live-residency.mjs'

test('least recently used clean frames yield to new admissions, pinned frames survive pressure', () => {
  const evictions = []
  const releases = []
  const limits = []
  const pool = createLiveResidency({ softCap: 3, hardPinnedCap: 4,
    onReleaseOrigin: id => releases.push(id), onPinnedLimit: ids => limits.push(ids) })
  const handle = (id, clean = true) => ({
    canEvict: () => clean, demoteToSnapshot: () => { evictions.push(id) },
  })
  for (const id of ['a', 'b', 'c']) pool.admit(id, handle(id))
  pool.touch('a')
  pool.admit('d', handle('d', false))
  assert.deepEqual(evictions, ['b'])
  pool.markPinned('a', 'draft')
  pool.markPinned('a', 'save')
  pool.clearPin('a', 'save')
  pool.admit('e', handle('e', false))
  pool.admit('f', handle('f', false))
  const denied = pool.admit('g', handle('g'))
  assert.deepEqual(denied, { admitted: false, blocked: 'pinned-limit', pinnedIds: ['a', 'd', 'e', 'f'] })
  assert.deepEqual(limits, [denied.pinnedIds])
  assert.deepEqual(releases, ['b', 'c'])
  pool.clearPin('a', 'draft')
  assert.equal(pool.admit('g', handle('g')).admitted, true)
  assert.deepEqual(evictions, ['b', 'c', 'a'])
  pool.unregister('d')
  assert.equal(pool.admit('h', handle('h')).admitted, true)
})

test('released preview listeners close and reopen with their journal and content validators', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lean-preview-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const variant = join(root, 'variants', 'draft')
  const preview = join(variant, 'preview')
  await mkdir(preview, { recursive: true })
  await writeFile(join(variant, 'frame.json'), JSON.stringify({ id: 'draft', label: 'Draft', anchor: 'home', route: '/' }))
  await writeFile(join(preview, 'index.html'), '<h1 id="title">Draft</h1>')
  const merge = savedPreviewFrames(root)
  assert.equal(merge.activeOriginCount(), 0)
  const [origin, duplicate] = await Promise.all([merge.resolveOrigin('draft'), merge.resolveOrigin('draft')])
  t.after(() => merge.releaseOrigin('draft'))
  assert.equal(duplicate, origin)
  assert.equal(merge.activeOriginCount(), 1)
  const html = await fetch(origin)
  const etag = html.headers.get('etag')
  assert.ok(etag)
  assert.equal(html.headers.get('cache-control'), 'no-cache')
  assert.match(await html.text(), /preview-wheel/)
  for (const path of ['/', '/__inspector-flow/variant-runtime.mjs']) {
    const asset = await fetch(origin + path)
    const validator = asset.headers.get('etag')
    assert.ok(validator)
    await asset.arrayBuffer()
    const check = await fetch(origin + path, { headers: { 'If-None-Match': validator } })
    assert.equal(check.status, 304)
    assert.equal(await check.text(), '')
  }
  const request = async (base, message) => {
    const response = await fetch(base + '/__inspector-flow/variant-inspector', { method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' }, body: JSON.stringify(message) })
    assert.equal(response.status, 200)
    return (await response.json()).value
  }
  const id = randomUUID()
  await request(origin, { type: 'save', expectedRevision: 0, record: { id, route: '/',
    target: { id: 'title', tag: 'h1', slot: null, key: null },
    property: 'font-size', requested: '20px', observed: '20px', before: '16px', restore: 'unique' } })
  assert.equal(await merge.releaseOrigin('draft'), true)
  assert.equal(await merge.releaseOrigin('draft'), false)
  assert.equal(merge.activeOriginCount(), 0)
  await assert.rejects(fetch(origin))
  await writeFile(join(preview, 'index.html'), '<h1 id="title">Updated</h1>')
  const reopened = await merge.resolveOrigin('draft')
  assert.equal((await request(reopened, { type: 'load', route: '/' })).edits[0].id, id)
  const changed = await fetch(reopened, { headers: { 'If-None-Match': etag } })
  assert.equal(changed.status, 200)
  assert.notEqual(changed.headers.get('etag'), etag)
  assert.match(await changed.text(), /Updated/)
})

test('helper leases keep shared origins alive across profiles and discardOldestPinned unblocks hard cap safely', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lean-leases-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const variant = join(root, 'variants', 'shared')
  const preview = join(variant, 'preview')
  await mkdir(preview, { recursive: true })
  await writeFile(join(variant, 'frame.json'), JSON.stringify({ id: 'shared', label: 'Shared', anchor: 'home', route: '/' }))
  await writeFile(join(preview, 'index.html'), '<h1>Shared</h1>')
  const merge = savedPreviewFrames(root)
  const originA = await merge.resolveOrigin('shared', 'profile-a')
  const originB = await merge.resolveOrigin('shared', 'profile-b')
  assert.equal(originA, originB)
  assert.equal(await merge.releaseOrigin('shared', 'profile-a'), false)
  assert.equal(merge.activeOriginCount(), 1)
  assert.equal((await fetch(originB)).status, 200)
  assert.equal(await merge.releaseClient('profile-b'), 1)
  assert.equal(merge.activeOriginCount(), 0)

  const discarded = []
  const pool = createLiveResidency({ softCap: 2, hardPinnedCap: 2 })
  pool.admit('busy', { canEvict: () => false, discardToSnapshot: () => false })
  pool.admit('parked', { canEvict: () => false, discardToSnapshot: () => { discarded.push('parked'); return true } })
  assert.equal(pool.admit('third', { canEvict: () => true, demoteToSnapshot: () => true }).admitted, false)
  assert.equal(pool.discardOldestPinned('third'), 'parked')
  assert.deepEqual(discarded, ['parked'])
  assert.equal(pool.admit('third', { canEvict: () => true, demoteToSnapshot: () => true }).admitted, true)
})
