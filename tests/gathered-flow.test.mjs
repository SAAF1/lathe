import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { savedPreviewFrames } from '../scripts/flow/canvas-preview.mjs'
import { canvasVariants, invalidateCanvasCatalog } from '../scripts/flow/canvas.mjs'
import { readSnapshotDigests } from '../scripts/flow/variant-marks-io.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const run = promisify(execFile)
const canvasCli = (...args) => run(process.execPath, ['scripts/flow/canvas.mjs', ...args], { encoding: 'utf8' })
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const exists = path => stat(path).then(() => true, () => false)
const menuStep = { role: 'button', label: 'Options' }
const frames = [
  { id: 'home', route: '/', label: 'Home', heading: 'Home', steps: [], checkpoint: [], image: 'frame-1-desktop.webp', thumb: 'frame-1-thumb.webp' },
  { id: 'menu', route: '/', label: 'Options menu', heading: 'Home', steps: [menuStep], checkpoint: [{ role: 'menu', label: 'Options' }], image: 'frame-2-desktop.webp' },
  { id: 'settings', route: '/settings', label: 'Settings', steps: [], checkpoint: [], image: 'frame-3-desktop.webp' },
  { id: 'empty', route: '/settings', label: 'Settings empty', steps: [], checkpoint: [], edgeState: 'empty', image: 'frame-4-desktop.webp' },
  { id: 'pending', route: '/later', label: 'Later', steps: [], checkpoint: [], status: 'pending' },
  { id: 'gap', route: '/broken', label: 'Broken', steps: [], checkpoint: [], status: 'gap' },
  { id: 'matrix', route: '/', label: 'Matrix', steps: [], checkpoint: [], kind: 'component-matrix', frameKey: 'matrix' },
  { id: 'recorded-1', route: '/', label: 'Recorded', steps: [], checkpoint: [], recorded: true },
]

async function canvasFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'inspector-gathered-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const canvas = join(root, 'canvas')
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', viewport: { width: 900, height: 600 }, connections: [], frames }))
  await writeFile(join(canvas, 'previews.json'), JSON.stringify({ home: { desktop: { fixed: 'frame-1-desktop.webp', sharp: 'frame-1-desktop-2x.webp' } } }))
  for (const name of ['frame-1-desktop.webp', 'frame-1-thumb.webp', 'frame-1-desktop-2x.webp', 'frame-2-desktop.webp', 'frame-3-desktop.webp', 'frame-4-desktop.webp'])
    await writeFile(join(canvas, name), name)
  async function gather(id, manifest) {
    const file = join(root, id + '-manifest.json')
    await writeFile(file, JSON.stringify(manifest))
    return canvasCli('gather', canvas, id, 'settings', file)
  }
  return { root, canvas, gather }
}

const audit = { section: 'Audit', steps: [
  { key: 'home', frameId: 'home', note: 'Base screen' },
  { key: 'menu', frameId: 'menu', label: 'Menu open' },
  { key: 'empty', frameId: 'empty' },
] }

test('gather refuses unsafe screens and oversized or duplicate manifests without writing anything', async t => {
  const { canvas, gather } = await canvasFixture(t)
  const refused = async (manifest, pattern) => {
    await assert.rejects(gather('refused', manifest), pattern)
    assert.deepEqual(await readdir(join(canvas, 'variants')), [], 'a refused gather leaves no section or staging folder')
  }
  const one = frameId => ({ section: 'Audit', steps: [{ key: 'a', frameId }] })
  await refused(one('nope'), /is not in this map/)
  await refused(one('recorded-1'), /recorded journey/)
  await refused(one('pending'), /still being captured/)
  await refused(one('gap'), /could not be captured/)
  await refused(one('matrix'), /component matrix/)
  await refused({ section: 'Audit', steps: [{ key: 'a', frameId: 'home' }, { key: 'A', frameId: 'menu' }] }, /duplicate gathered step/)
  await refused({ section: 'Audit', steps: Array.from({ length: 25 }, (_, i) => ({ key: 's' + i, frameId: 'home' })) }, /at most 24/)
  // The last step's context is invalid: nothing from earlier steps is kept.
  await refused({ ...audit, steps: [...audit.steps, { key: 'bad', frameId: 'home', context: '---\nnot: closed' }] }, /context|front matter|Expected/i)
  await gather('audit', audit)
  await assert.rejects(gather('audit', audit), /already uses ID audit/)
})

test('gather saves ordinary flow steps that name their map screen and refuses attach-source', async t => {
  const { root, canvas, gather } = await canvasFixture(t)
  const { stdout } = await gather('audit', audit)
  assert.deepEqual(JSON.parse(stdout).steps.map(step => step.id), ['audit~home', 'audit~menu', 'audit~empty'])
  const record = await json(join(canvas, 'variants/audit/frame.json'))
  assert.equal(record.anchor, 'settings')
  assert.deepEqual(record.steps.map(({ key, label, route, sourceFrame }) => [key, label, route, sourceFrame]), [
    ['home', 'Home', '/', 'home'], ['menu', 'Menu open', '/', 'menu'], ['empty', 'Settings empty', '/settings', 'empty'],
  ])
  assert.equal(await exists(join(canvas, 'variants/audit/preview')), false, 'no preview copy is built')
  for (const key of ['home', 'menu', 'empty']) assert.ok(await exists(join(canvas, 'variants/audit/steps', key)))
  invalidateCanvasCatalog(canvas)
  assert.deepEqual((await canvasVariants(canvas)).map(row => row.sourceFrame), ['home', 'menu', 'empty'])
  await mkdir(join(root, 'source'))
  await assert.rejects(canvasCli('attach-source', canvas, 'audit~home', join(root, 'source')), /gathered section/)
  await assert.rejects(canvasCli('attach-source', canvas, 'audit', join(root, 'source')), /gathered section/)
  assert.equal(await exists(join(canvas, 'variants/audit/source.json')), false)
})

test('the catalog merge serves map photos with no preview port or journal and marks a missing screen', async t => {
  const { canvas, gather } = await canvasFixture(t)
  await gather('audit', audit)
  invalidateCanvasCatalog(canvas)
  const merge = savedPreviewFrames(canvas)
  const map = await json(join(canvas, 'map.json'))
  await merge(map)
  const [home, menu, empty] = map.variants
  assert.deepEqual([home.editable, home.hasEdits, home.revision, home.origin, home.deferredOrigin], [false, false, 0, undefined, undefined])
  assert.deepEqual({ ...home.photo, rev: undefined }, { file: 'frame-1-thumb.webp', midFile: 'frame-1-desktop.webp', sharpFile: 'frame-1-desktop-2x.webp',
    rev: undefined, width: 900, height: 600, screenshotOnly: false, theme: null, hasSteps: false })
  assert.match(home.photo.rev, /^[0-9a-f]{64}$/)
  assert.equal(menu.photo.hasSteps, true)
  assert.equal(empty.photo.screenshotOnly, true)
  assert.equal(merge.activeOriginCount(), 0)
  assert.equal(await merge.resolveOrigin('audit~home', 'client'), undefined)
  assert.equal(merge.activeOriginCount(), 0)
  assert.deepEqual(await readdir(join(canvas, 'variants/audit/steps/home')), [], 'no journal file is opened')

  // A recapture rewrites the photo and the step's marks become stale.
  const before = (await readSnapshotDigests(canvas)).get('audit~home')
  assert.equal(before, home.photo.rev)
  await new Promise(done => setTimeout(done, 20))
  await writeFile(join(canvas, 'frame-1-desktop.webp'), 'recaptured')
  assert.notEqual((await readSnapshotDigests(canvas)).get('audit~home'), before)

  const without = await json(join(canvas, 'map.json'))
  without.frames = without.frames.filter(frame => frame.id !== 'menu')
  await merge(without)
  const missing = without.variants.find(row => row.id === 'audit~menu')
  assert.equal(missing.sourceMissing, true)
  assert.equal(missing.photo, undefined)
})

test('refresh moves every gathered step to its screen and keeps a vanished screen with its notes and marks', async t => {
  const { root, canvas, gather } = await canvasFixture(t)
  await gather('audit', audit)
  const marks = { version: 1, revision: 1, marks: [{ id: 'm1', shape: 'box' }] }
  await writeFile(join(canvas, 'variants/audit/steps/menu/marks.json'), JSON.stringify(marks))
  const fresh = join(root, 'fresh')
  await mkdir(fresh)
  const next = frames.filter(frame => !['menu', 'pending', 'gap', 'recorded-1'].includes(frame.id))
    .map(frame => frame.id === 'home' ? { ...frame, id: 'frame-100' } : frame)
  await writeFile(join(fresh, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', viewport: { width: 900, height: 600 }, connections: [], frames: next }))
  const result = JSON.parse((await canvasCli('refresh', canvas, fresh)).stdout)
  assert.ok(result.moved.some(row => row.variant === 'audit~home' && row.to === 'frame-100'))
  assert.ok(result.kept.includes('menu'))
  const record = await json(join(canvas, 'variants/audit/frame.json'))
  assert.deepEqual(record.steps.map(step => step.sourceFrame), ['frame-100', 'menu', 'empty'])
  assert.equal(record.steps[0].note, 'Base screen')
  assert.ok((await json(join(canvas, 'map.json'))).frames.some(frame => frame.id === 'menu'))
  assert.deepEqual(await json(join(canvas, 'variants/audit/steps/menu/marks.json')), marks)
})

test('an archive round-trips a gathered section without a preview and rejects one whose screen is missing', async t => {
  const { root, canvas, gather } = await canvasFixture(t)
  await gather('audit', audit)
  await writeFile(join(canvas, 'variants/audit/steps/home/marks.json'), JSON.stringify({ version: 1, revision: 0, marks: [] }))
  const app = join(root, 'app')
  await mkdir(app)
  await writeFile(join(app, 'index.html'), '<p>App</p>')
  await canvasCli('export', canvas, join(root, 'audit.zip'), app)
  await canvasCli('import', join(root, 'audit.zip'), join(root, 'imported'))
  const imported = await json(join(root, 'imported/variants/audit/frame.json'))
  assert.deepEqual(imported.steps.map(step => step.sourceFrame), ['home', 'menu', 'empty'])
  assert.ok(await exists(join(root, 'imported/variants/audit/steps/home/marks.json')))

  const record = await json(join(canvas, 'variants/audit/frame.json'))
  record.steps[1].sourceFrame = 'frame-999'
  await writeFile(join(canvas, 'variants/audit/frame.json'), JSON.stringify(record))
  await assert.rejects(canvasCli('export', canvas, join(root, 'broken.zip'), app), /missing from the packaged map/)
  assert.equal(await exists(join(root, 'broken.zip')), false)
  // Import also rejects a tampered archive whose gathered screen is missing from map.json.
  await run('python3', ['-c', `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as src, zipfile.ZipFile(sys.argv[2], 'w') as dst:
    for item in src.infolist():
        data = src.read(item.filename)
        if item.filename == 'variants/audit/frame.json':
            doc = json.loads(data)
            doc['steps'][1]['sourceFrame'] = 'frame-999'
            data = json.dumps(doc).encode('utf8')
        dst.writestr(item, data)
`, join(root, 'audit.zip'), join(root, 'tampered.zip')])
  await assert.rejects(canvasCli('import', join(root, 'tampered.zip'), join(root, 'broken')), /missing from the packaged map/)
  assert.equal(await exists(join(root, 'broken')), false)
})

test('preparing variant previews skips gathered steps instead of counting them as failures', { timeout: 60000 }, async t => {
  const { canvas, gather } = await canvasFixture(t)
  await gather('audit', audit)
  const { stdout } = await run(process.execPath, ['scripts/flow/prepare-variant-previews.mjs', canvas, '--step', 'audit~home', 'audit~menu'], { encoding: 'utf8' })
  assert.match(stdout, /Prepared 0 of 0 variant steps/)
  assert.equal(await exists(join(canvas, 'variant-previews/steps')), false)
})
