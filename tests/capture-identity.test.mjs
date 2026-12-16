import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { claimFrameId, frameKey, remapFrameIds, stableFrameId } from '../scripts/flow/frame-id.mjs'
import { mergeJsonFile } from '../scripts/flow/json-merge.mjs'
import { recaptureFiles } from '../scripts/flow/recapture-frame.mjs'
import { createRouteQueue, routePattern } from '../scripts/flow/route-queue.mjs'
import { validateMap } from '../scripts/flow/map-validate.mjs'

const exec = promisify(execFile)
// The canvas server's frame-file allow-list (serve.mjs) only accepts digits.
const servedFrameFile = /^frame-\d+(\.png|-thumb\.webp|-(desktop|tablet|phone)(-hug)?(-2x)?\.webp)$/

test('stable frame IDs are digits-only, repeatable and distinct per route, clicks, theme and state', () => {
  const home = stableFrameId(frameKey({ route: '/' }))
  assert.match(home, /^frame-\d{12}$/)
  assert.equal(stableFrameId(frameKey({ route: '/' })), home, 'same identity on a re-run')
  assert.ok(servedFrameFile.test(home + '-desktop.webp') && servedFrameFile.test(home + '-thumb.webp'))
  const variants = [
    frameKey({ route: '/', steps: [{ role: 'button', label: 'Open' }] }),
    frameKey({ route: '/', theme: 'dark' }),
    frameKey({ route: '/', state: 'empty' }),
    frameKey({ route: '/settings' }),
    frameKey({ scenario: 'mocked', route: '/' }),
  ].map(stableFrameId)
  assert.equal(new Set([home, ...variants]).size, 6)
  const taken = new Set([home])
  const salted = claimFrameId(frameKey({ route: '/' }), taken)
  assert.notEqual(salted, home, 'a repeated key never produces a duplicate ID')
  assert.match(salted, /^frame-\d{12}$/)
})

test('legacy frame-N anchors map to the stable ID of the same screen and recorded journeys are left alone', () => {
  const legacy = [
    { id: 'frame-1', route: '/', steps: [] },
    { id: 'frame-2', route: '/', steps: [{ role: 'button', label: 'Open' }] },
    { id: 'frame-3', route: '/removed', steps: [] },
    { id: 'recorded-' + 'a'.repeat(64), route: '/', steps: [], recorded: true },
  ]
  const fresh = [
    { id: stableFrameId(frameKey({ route: '/' })), frameKey: frameKey({ route: '/' }), route: '/', steps: [] },
    { id: stableFrameId(frameKey({ route: '/', steps: [{ role: 'button', label: 'Open' }] })), route: '/', steps: [{ role: 'button', label: 'Open' }] },
  ]
  const remap = remapFrameIds(legacy, fresh)
  assert.deepEqual([...remap], [['frame-1', fresh[0].id], ['frame-2', fresh[1].id]])
})

test('repeated detail URLs collapse to two examples and priorities run Viewport, Core flows, then Rest', () => {
  // A query keeps its own pattern, so ?tab=items is a different screen of the same detail page.
  assert.equal(routePattern('/orders/17?tab=items'), '/orders/:id?tab=items')
  assert.equal(routePattern('/teams/3f2b8c1d-0000-4000-8000-1234567890ab/members'), '/teams/:id/members')
  assert.equal(routePattern('/settings/profile'), '/settings/profile')
  const queue = createRouteQueue()
  for (let id = 1; id <= 80; id++) queue.add('/orders/' + id)
  assert.equal(queue.add('/orders/99', { exact: true }), 'added', 'an explicit seed is never collapsed')
  for (const route of ['/', '/billing', '/reports']) queue.add(route)
  assert.deepEqual(queue.remaining(), ['/orders/1', '/orders/2', '/orders/99', '/', '/billing', '/reports'])
  assert.deepEqual(queue.collapsedGaps(), [{ route: '/orders/:id', reason: 'Similar detail pages collapsed to 2 examples', skipped: 78 }])
  queue.setPriority({ viewport: ['/reports'], core: ['/billing'] })
  assert.deepEqual([queue.take(), queue.take(), queue.take()], ['/reports', '/billing', '/orders/1'])
})

test('query URLs: record-like values collapse, screen keys stay, and each page keeps at most 8 query URLs', () => {
  const kept = routes => {
    const queue = createRouteQueue()
    for (const route of routes) queue.add(route)
    return { kept: queue.remaining(), gaps: queue.collapsedGaps() }
  }
  const range = (from, to, route) => Array.from({ length: to - from + 1 }, (_, i) => route(from + i))
  assert.equal(routePattern('/tasks?sort=due&page=12'), '/tasks?page=:id&sort=due', 'keys are sorted and page numbers are record-like')
  assert.equal(routePattern('/setup?step=3'), '/setup?step=3', 'a numeric screen key keeps its value')
  assert.equal(routePattern('/?a=1#/orders?page=4'), '/?a=:id#/orders?page=:id', 'a hash route keeps its own query')

  const pages = kept(range(2, 56, n => '/tasks?page=' + n))
  assert.deepEqual(pages.kept, ['/tasks?page=2', '/tasks?page=3'])
  assert.deepEqual(pages.gaps, [{ route: '/tasks?page=:id', reason: 'Similar detail pages collapsed to 2 examples', skipped: 53 }])
  assert.equal(kept([...['members', 'billing', 'security', 'audit'].map(tab => '/settings?tab=' + tab), '/settings?modal=invite']).kept.length, 5)
  assert.equal(kept(['a', 'b', 'c', 'd', 'e'].map(tab => '/org?org=acme&tab=' + tab)).kept.length, 5)
  assert.equal(kept(range(0, 4, n => '/settings?tab=' + n)).kept.length, 5)
  assert.equal(kept(range(1, 5, n => '/setup?step=' + n)).kept.length, 5)

  const filters = []
  for (const status of ['todo', 'doing', 'done', 'blocked']) for (const priority of ['low', 'mid', 'high', 'urgent'])
    for (const sort of ['asc', 'desc', 'due']) filters.push(`/tasks?status=${status}&priority=${priority}&sort=${sort}`)
  const combos = kept(['/tasks', ...filters])
  assert.equal(combos.kept.length, 9, 'the base page plus 8 of 48 filter combinations')
  assert.deepEqual(combos.gaps, [{ route: '/tasks', reason: 'Query URLs capped at 8 per page', skipped: 40 }])
  assert.equal(kept([...'abcdefghijklmnopqrstuvwxyz'].map(tag => '/posts?tag=' + tag)).kept.length, 8)
  const cursors = kept(range(1, 30, n => '/feed?cursor=' + Buffer.from(JSON.stringify({ after: n })).toString('base64url')))
  assert.equal(cursors.kept.length, 8)
  assert.equal(kept(range(1, 30, n => '/calendar?date=2026-01-' + String(n).padStart(2, '0'))).kept.length, 8)
  assert.deepEqual(kept(range(2, 10, n => '/#/orders?page=' + n)).kept, ['/#/orders?page=2', '/#/orders?page=3'])
  assert.equal(kept(range(1, 12, n => `/product/${n}?name=item-${n}`)).kept.length, 8, 'detail routes with unique query values share the 8-per-page cap')
  const seeded = createRouteQueue()
  for (const tag of 'abcdefghij') seeded.add('/posts?tag=' + tag, { exact: true })
  assert.equal(seeded.remaining().length, 10, 'explicit seeds are never capped')
})

test('streamed frame statuses validate and unknown statuses fail', () => {
  const frame = (id, status) => ({ id, route: '/', steps: [], checkpoint: [], status })
  validateMap({ frames: [frame('a', 'pending'), frame('b', 'captured'), frame('c', 'gap'), { id: 'd', route: '/x', steps: [], checkpoint: [] }] }, { strict: true })
  assert.throws(() => validateMap({ frames: [frame('a', 'loading')] }, { strict: true }), /unknown status/)
})

test('recapture names files from the frame ID for new WebP frames and keeps legacy PNG frames current', () => {
  const id = 'frame-123456789012'
  assert.deepEqual(recaptureFiles({ id, image: id + '-desktop.webp', thumb: id + '-thumb.webp' }),
    { png: null, fixed: id + '-desktop.webp', sharp: id + '-desktop-2x.webp', thumb: id + '-thumb.webp' })
  assert.deepEqual(recaptureFiles({ id: 'frame-1', image: 'frame-1.png' }),
    { png: 'frame-1.png', fixed: 'frame-1-desktop.webp', sharp: 'frame-1-desktop-2x.webp', thumb: null })
  assert.equal(recaptureFiles({ id, image: 'frame-9-desktop.webp' }), null, 'another frame’s picture is never overwritten')
  assert.equal(recaptureFiles({ id: 'recorded-' + 'b'.repeat(64), image: 'x.png' }), null)
})

test('locked JSON merges from separate processes never drop each other’s entries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-merge-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'previews.json')
  const worker = join(root, 'worker.mjs')
  await writeFile(worker, `import { mergeJsonFile } from ${JSON.stringify(new URL('../scripts/flow/json-merge.mjs', import.meta.url).href)}
const [file, prefix] = process.argv.slice(2)
await Promise.all(Array.from({ length: 25 }, (_, i) => mergeJsonFile(file, current => ({ ...current, [prefix + i]: { desktop: { fixed: prefix + i } } }), { fallback: {} })))
`)
  await Promise.all([
    exec(process.execPath, [worker, file, 'pass2-']),
    exec(process.execPath, [worker, file, 'recapture-']),
    ...Array.from({ length: 10 }, (_, i) => mergeJsonFile(file, current => ({ ...current, ['local-' + i]: {} }), { fallback: {} })),
  ])
  const merged = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(Object.keys(merged).length, 60)
  assert.deepEqual((await readdir(root)).sort(), ['previews.json', 'worker.mjs'], 'no lock or temporary file is left behind')
})

test('canvas refresh moves saved Variant anchors to stable IDs and keeps unmatched anchors attached', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-refresh-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const legacy = join(root, 'legacy'), fresh = join(root, 'fresh'), saved = join(root, 'canvas'), preview = join(root, 'preview')
  await Promise.all([mkdir(legacy), mkdir(fresh), mkdir(preview)])
  await writeFile(join(preview, 'index.html'), '<main><h1>Draft</h1></main>')
  await writeFile(join(legacy, 'frame-1.png'), 'old')
  await writeFile(join(legacy, 'map.json'), JSON.stringify({
    origin: 'http://127.0.0.1:5050', viewport: { width: 900, height: 600 }, connections: [], variantGroupsPerRow: 2,
    frames: [{ id: 'frame-1', route: '/', label: 'Home', steps: [], checkpoint: [], image: 'frame-1.png' },
      { id: 'frame-2', route: '/gone', label: 'Gone', steps: [], checkpoint: [] }],
  }))
  const canvas = (...args) => exec(process.execPath, ['scripts/flow/canvas.mjs', ...args])
  await canvas('init', saved, legacy)
  await canvas('add', saved, 'home-draft', 'frame-1', 'Home draft', preview, '/')
  await canvas('add', saved, 'gone-draft', 'frame-2', 'Gone draft', preview, '/gone')
  const home = stableFrameId(frameKey({ route: '/' }))
  await writeFile(join(fresh, home + '-desktop.webp'), 'new')
  await writeFile(join(fresh, 'previews.json'), JSON.stringify({ [home]: { desktop: { fixed: home + '-desktop.webp' } } }))
  await writeFile(join(fresh, 'map.json'), JSON.stringify({
    origin: 'http://127.0.0.1:5050', viewport: { width: 900, height: 600 }, connections: [],
    frames: [{ id: home, frameKey: frameKey({ route: '/' }), route: '/', label: 'Home', steps: [], checkpoint: [], status: 'captured', image: home + '-desktop.webp' }],
  }))
  const { stdout } = await canvas('refresh', saved, fresh)
  assert.deepEqual(JSON.parse(stdout), { moved: [{ variant: 'home-draft', from: 'frame-1', to: home }], kept: ['frame-2'] })
  const anchor = async id => JSON.parse(await readFile(join(saved, 'variants', id, 'frame.json'), 'utf8')).anchor
  assert.equal(await anchor('home-draft'), home)
  assert.equal(await anchor('gone-draft'), 'frame-2')
  const map = JSON.parse(await readFile(join(saved, 'map.json'), 'utf8'))
  assert.deepEqual(map.frames.map(frame => frame.id), [home, 'frame-2'])
  assert.equal(map.variantGroupsPerRow, 2, 'canvas settings survive the refresh')
  assert.equal(await readFile(join(saved, home + '-desktop.webp'), 'utf8'), 'new')
  assert.equal(await readFile(join(saved, 'frame-1.png'), 'utf8'), 'old', 'legacy pictures stay readable')
})
