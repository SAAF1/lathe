import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { queueVariantCapture } from '../scripts/flow/variant-capture-queue.mjs'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'capture-queue-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'variant-previews.json'), '{}')
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 })
  const batches = []
  let active
  let saves = 0
  const queue = queueVariantCapture(root, () => saves++, (_, ids) => {
    assert.ok(!active)
    batches.push(ids)
    active = new EventEmitter()
    return active
  })
  return { queue, batches, tick: ms => t.mock.timers.tick(ms),
    close() { const closing = active; active = null; closing.emit('close') },
    saved() { active.emit('message', 'saved'); return saves } }
}

test('40 publishes drain in due batches of 16, 16 and 8 and notify for each saved step', async t => {
  const h = await setup(t)
  const ids = Array.from({ length: 40 }, (_, i) => 'owner~step-' + i)
  for (const id of ids) h.queue(id, 'publish')
  h.tick(699)
  assert.deepEqual(h.batches, [])
  h.tick(1)
  assert.deepEqual(h.batches, [ids.slice(0, 16)])
  assert.equal(h.saved(), 1)
  assert.equal(h.saved(), 2)
  h.close()
  h.close()
  h.close()
  assert.deepEqual(h.batches, [ids.slice(0, 16), ids.slice(16, 32), ids.slice(32)])
})

test('edits supersede their own deadlines while an unrelated publish runs at 700ms', async t => {
  const h = await setup(t)
  h.queue('a~one', 'publish')
  h.tick(100)
  h.queue('a~one', 'edit')
  h.tick(500)
  h.queue('a~one', 'edit')
  h.queue('b~one', 'publish')
  h.tick(699)
  assert.deepEqual(h.batches, [])
  h.tick(1)
  assert.deepEqual(h.batches, [['b~one']])
  h.close()
  h.tick(3299)
  assert.deepEqual(h.batches, [['b~one']])
  h.tick(1)
  assert.deepEqual(h.batches, [['b~one'], ['a~one']])
  h.close()
})

test('an edit during capture survives as one recapture after the last edit', async t => {
  const h = await setup(t)
  h.queue('flow~one', 'publish')
  h.tick(700)
  h.queue('flow~one', 'edit')
  h.tick(2000)
  h.queue('flow~one', 'edit')
  h.close()
  h.tick(3999)
  assert.equal(h.batches.length, 1)
  h.tick(1)
  h.close()
  h.tick(4000)
  assert.deepEqual(h.batches, [['flow~one'], ['flow~one']])
})
