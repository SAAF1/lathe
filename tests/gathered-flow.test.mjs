import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { savedPreviewFrames } from '../scripts/flow/canvas-preview.mjs'
import { savePositions } from '../scripts/flow/capture-positions.mjs'
import { canvasVariants, invalidateCanvasCatalog } from '../scripts/flow/canvas.mjs'
import { getSectionOrientation, sectionFileName, setSectionOrientation } from '../scripts/flow/section-docs.mjs'
import { readSnapshotDigests } from '../scripts/flow/variant-marks-io.mjs'
import { readVariantMarks } from '../scripts/flow/variant-marks.mjs'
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

test('a gathered photo is fingerprinted by its contents, so copying it keeps marks fresh and changing it flags them', async t => {
  const { root, canvas, gather } = await canvasFixture(t)
  await gather('audit', { section: 'Audit', steps: [{ key: 'home', frameId: 'home', marks: [{ rect: [0.1, 0.1, 0.2, 0.2], comment: 'Suggested: tighten this heading' }] }] })
  invalidateCanvasCatalog(canvas)
  const staleness = async dir => (await readVariantMarks(dir, 'audit~home')).marks.map(mark => mark.snapshotStale)
  const digest = (await readSnapshotDigests(canvas)).get('audit~home')
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.deepEqual(await staleness(canvas), [false])

  // A copied canvas has new inodes and mtimes but the same photos.
  const copy = join(root, 'copy')
  await cp(canvas, copy, { recursive: true })
  invalidateCanvasCatalog(copy)
  assert.equal((await readSnapshotDigests(copy)).get('audit~home'), digest)
  assert.deepEqual(await staleness(copy), [false])

  // Rewriting the same bytes later is still the same photo.
  await new Promise(done => setTimeout(done, 20))
  await writeFile(join(canvas, 'frame-1-desktop.webp'), 'frame-1-desktop.webp')
  assert.equal((await readSnapshotDigests(canvas)).get('audit~home'), digest)
  assert.deepEqual(await staleness(canvas), [false])

  await writeFile(join(canvas, 'frame-1-desktop.webp'), 'recaptured')
  assert.notEqual((await readSnapshotDigests(canvas)).get('audit~home'), digest)
  assert.deepEqual(await staleness(canvas), [true])
})

test('one gather saves the section, its summary and anchored agent boxes with unique callsigns', async t => {
  const { canvas, gather } = await canvasFixture(t)
  const summary = 'Three menus do the same job; suggested: merge into the dark menu.'
  await setSectionOrientation(canvas, 'Audit', { problem: summary, explored: 'Compared every menu on desktop' })
  const { stdout } = await gather('audit', { section: 'Audit', summary, steps: [
    { key: 'home', frameId: 'home', sectionPath: ['Menus'], marks: [
      { rect: [0.1, 0.1, 0.3, 0.2], comment: 'Suggested: merge into dark menu' },
      { rect: [0.5, 0.5, 0.2, 0.2], comment: 'Same options as the menu on Settings' },
    ] },
    { key: 'menu', frameId: 'menu', marks: [{ rect: [0, 0, 1, 1], comment: 'Whole menu repeats Home' }] },
    { key: 'settings', frameId: 'settings' },
  ] })
  const result = JSON.parse(stdout)
  assert.deepEqual(result.summary, { saved: true, text: summary })
  assert.equal(result.steps[2].marks, undefined)
  const record = await json(join(canvas, 'variants/audit/frame.json'))
  assert.deepEqual(record.steps[0].sectionPath, ['Menus'])
  assert.equal(await exists(join(canvas, 'variants/audit/steps/settings/marks.json')), false)

  const callsigns = []
  for (const [index, key] of ['home', 'menu'].entries()) {
    const doc = await json(join(canvas, `variants/audit/steps/${key}/marks.json`))
    assert.equal(doc.marks.length, result.steps[index].marks.length)
    for (const [i, mark] of doc.marks.entries()) {
      assert.deepEqual([mark.source, mark.kind, mark.shape], ['agent', 'changed', 'box'])
      assert.equal(mark.id, result.steps[index].marks[i].id)
      assert.equal(mark.callsign, result.steps[index].marks[i].callsign)
      assert.match(mark.snapshotDigest, /^[0-9a-f]{64}$/)
      const comment = doc.comments.find(item => item.markId === mark.id)
      assert.deepEqual(comment.author, { name: 'Lathe', role: 'agent', initials: 'LA' })
      callsigns.push(mark.callsign)
    }
  }
  assert.equal(new Set(callsigns).size, 3)
  invalidateCanvasCatalog(canvas)
  const home = await readVariantMarks(canvas, 'audit~home')
  assert.deepEqual(home.marks.map(mark => mark.snapshotStale), [false, false])
  assert.deepEqual(home.comments.map(comment => comment.body), ['Suggested: merge into dark menu', 'Same options as the menu on Settings'])
  const doc = await getSectionOrientation(canvas, 'Audit')
  assert.deepEqual([doc.problem, doc.explored], [summary, 'Compared every menu on desktop'])

  // A later gather never reuses a callsign already on the canvas.
  const next = JSON.parse((await gather('later', { section: 'Later', summary: 'One more screen to check.', steps: [
    { key: 'empty', frameId: 'empty', marks: [{ rect: [0.2, 0.2, 0.2, 0.2], comment: 'Empty state has no next step' }] },
  ] })).stdout)
  assert.ok(!callsigns.includes(next.steps[0].marks[0].callsign))
  assert.equal((await getSectionOrientation(canvas, 'Later')).problem, 'One more screen to check.')
})

test('gather refuses bad boxes and a different section summary before writing anything', async t => {
  const { canvas, gather } = await canvasFixture(t)
  const refused = async (manifest, pattern) => {
    await assert.rejects(gather('refused', manifest), pattern)
    assert.deepEqual(await readdir(join(canvas, 'variants')), [])
  }
  const box = { rect: [0.1, 0.1, 0.2, 0.2], comment: 'Check this' }
  const withMarks = (marks, extra = {}) => ({ section: 'Audit', ...extra, steps: [{ key: 'home', frameId: 'home', marks: [box] }, { key: 'menu', frameId: 'menu', marks }] })
  await refused(withMarks([{ rect: [0.1, 0.1, 0.2, 0.2] }]), /Box 1 on menu needs a comment/)
  await refused(withMarks([{ rect: [0.1, 0.1, 0.2, 0.2], comment: '   ' }]), /needs a comment/)
  await refused(withMarks(Array.from({ length: 6 }, () => box)), /at most 5 boxes on menu/)
  await refused(withMarks([{ rect: [0.9, 0.1, 0.2, 0.2], comment: 'x' }]), /Box 1 on menu: Expected normalized rect/)
  await refused(withMarks([{ rect: [0.1, 0.1, 0, 0.2], comment: 'x' }]), /normalized rect/)
  await refused(withMarks([{ rect: [0.1, 0.1, 0.2], comment: 'x' }]), /rect/)
  await refused(withMarks([{ ...box, label: 'Old field' }]), /unsupported fields: label/)
  await refused({ section: 'Audit', sumary: 'Typo', steps: [{ key: 'home', frameId: 'home' }] }, /Unsupported manifest fields: sumary/)
  await refused({ section: 'Audit', steps: [{ key: 'home', frameId: 'home', mark: [box] }] }, /unsupported fields: mark/)
  await refused(withMarks([box], { summary: 'Line one\nline two' }), /one non-empty line/)
  await refused(withMarks([box], { summary: 'x'.repeat(201) }), /201\/200/)

  await setSectionOrientation(canvas, 'Audit', { problem: 'Someone else wrote this.' })
  await refused(withMarks([box], { summary: 'A different summary.' }), /already has a different summary/)
  assert.equal((await getSectionOrientation(canvas, 'Audit')).problem, 'Someone else wrote this.')

  // Unreadable/hand-edited existing section doc must refuse before writing anything.
  await mkdir(join(canvas, 'sections'), { recursive: true })
  const brokenPath = join(canvas, 'sections', sectionFileName('Broken'))
  const brokenDoc = '---\nsection: Broken\nunknown_field: nope\n---\n\nKeep my manual notes.\n'
  await writeFile(brokenPath, brokenDoc)
  await refused({ section: 'Broken', summary: 'Should not overwrite.', steps: [{ key: 'home', frameId: 'home' }] }, /could not be read/)
  assert.equal(await readFile(brokenPath, 'utf8'), brokenDoc)

  // Padded section names are trimmed once so frame.json and the section summary share one name.
  const padded = JSON.parse((await gather('padded', { section: '  Menus  ', summary: 'Trimmed cleanly.', steps: [{ key: 'home', frameId: 'home' }] })).stdout)
  assert.deepEqual(padded.summary, { saved: true, text: 'Trimmed cleanly.' })
  const paddedFrame = await json(join(canvas, 'variants/padded/frame.json'))
  assert.equal(paddedFrame.section, 'Menus')
  assert.equal(paddedFrame.label, 'Menus')
  assert.equal((await getSectionOrientation(canvas, 'Menus')).problem, 'Trimmed cleanly.')
})

test('a 3-section, 12-screen, 23-box audit is rebuilt with three gather calls', async t => {
  const { canvas, gather } = await canvasFixture(t)
  const map = await json(join(canvas, 'map.json'))
  for (let n = 1; n <= 12; n++) {
    map.frames.push({ id: 'screen-' + n, route: '/s' + n, label: 'Screen ' + n, steps: [], checkpoint: [], image: `frame-${100 + n}-desktop.webp` })
    await writeFile(join(canvas, `frame-${100 + n}-desktop.webp`), 'photo ' + n)
  }
  await writeFile(join(canvas, 'map.json'), JSON.stringify(map))
  const boxes = count => Array.from({ length: count }, (_, i) => ({ rect: [0.1 * i, 0.1, 0.08, 0.1], comment: `Suggested change ${i + 1}` }))
  const sections = [['Navigation', [2, 2, 2, 2]], ['Forms', [2, 2, 2, 2]], ['Empty states', [2, 2, 2, 1]]]
  const results = []
  for (const [index, [name, counts]] of sections.entries()) {
    const steps = counts.map((count, i) => {
      const n = index * 4 + i + 1
      return { key: 's' + n, frameId: 'screen-' + n, marks: boxes(count) }
    })
    results.push(JSON.parse((await gather('audit-' + index, { section: name, summary: `${name}: showing 4 of 4 matches.`, steps })).stdout))
  }
  const marks = results.flatMap(result => result.steps.flatMap(step => step.marks))
  assert.equal(marks.length, 23)
  assert.equal(new Set(marks.map(mark => mark.callsign.toLowerCase())).size, 23)
  invalidateCanvasCatalog(canvas)
  let anchored = 0
  for (const result of results) {
    for (const step of result.steps) {
      const state = await readVariantMarks(canvas, step.id)
      assert.ok(state.marks.every(mark => mark.snapshotStale === false))
      anchored += state.comments.filter(comment => state.marks.some(mark => mark.id === comment.markId)).length
    }
  }
  assert.equal(anchored, 23)
  for (const [name] of sections) assert.equal((await getSectionOrientation(canvas, name)).problem, `${name}: showing 4 of 4 matches.`)
})

// Positions measured for a screen's current desktop photo (900x600, the fixture map viewport).
async function writeScreenPositions(canvas, frameId, photo, items) {
  await savePositions(canvas, frameId, { photo, photoBytes: await readFile(join(canvas, photo)), measured: { viewport: { width: 900, height: 600 }, items } })
}
const homeItems = [
  { k: 'control', t: 'input', r: 'textbox', n: 'Search', b: [90, 60, 270, 30] },
  { k: 'control', t: 'button', r: 'button', x: 'Save', b: [450, 300, 90, 30] },
  { k: 'control', t: 'button', r: 'button', x: 'Cancel', b: [630, 300, 90, 30] },
]

test('gather places find boxes from saved positions with the same marks format as rect boxes', async t => {
  const { canvas, gather } = await canvasFixture(t)
  await writeScreenPositions(canvas, 'home', 'frame-1-desktop.webp', homeItems)
  const { stdout } = await gather('audit', { section: 'Audit', summary: 'Search and actions.', steps: [
    { key: 'home', frameId: 'home', sectionPath: ['Search'], marks: [
      { find: { role: 'textbox', text: 'Search' }, comment: 'Search sits far from results' },
      { find: { group: [{ text: 'Save' }, { text: 'Cancel' }] }, comment: 'Actions are spread apart' },
      { find: { role: 'button', index: 1 }, comment: 'Cancel looks primary' },
      { rect: [0, 0, 0.1, 0.1], comment: 'Manual box still works' },
    ] },
  ] })
  const result = JSON.parse(stdout)
  const doc = await json(join(canvas, 'variants/audit/steps/home/marks.json'))
  assert.deepEqual(doc.marks.map(mark => mark.rect), [[0.1, 0.1, 0.3, 0.05], [0.4956, 0.4933, 0.3089, 0.0633], [0.7, 0.5, 0.1, 0.05], [0, 0, 0.1, 0.1]])
  assert.deepEqual(doc.marks.map(mark => mark.callsign), result.steps[0].marks.map(mark => mark.callsign))
  assert.equal(new Set(doc.marks.map(mark => mark.snapshotDigest)).size, 1)
  assert.match(doc.marks[0].snapshotDigest, /^[0-9a-f]{64}$/)
  assert.deepEqual(doc.comments.map(comment => [comment.body, comment.markId]), doc.marks.map((mark, i) =>
    [['Search sits far from results', 'Actions are spread apart', 'Cancel looks primary', 'Manual box still works'][i], mark.id]))
  assert.deepEqual(Object.keys(doc.marks[0]).sort(), Object.keys(doc.marks[3]).sort(), 'a find box saves exactly like a rect box')
  invalidateCanvasCatalog(canvas)
  assert.deepEqual((await readVariantMarks(canvas, 'audit~home')).marks.map(mark => mark.snapshotStale), [false, false, false, false])
})

test('gather refuses a find box that is missing, stale, empty or ambiguous before writing anything', async t => {
  const { canvas, gather } = await canvasFixture(t)
  const refused = async (marks, pattern, frameId = 'home') => {
    await assert.rejects(gather('refused', { section: 'Audit', steps: [{ key: 'one', frameId, marks }] }), pattern)
    assert.deepEqual(await readdir(join(canvas, 'variants')), [])
  }
  const note = { comment: 'Check this' }
  await refused([{ find: { text: 'Save' }, ...note }], /screen home has no saved positions. Recapture that screen first/)
  await writeScreenPositions(canvas, 'home', 'frame-1-desktop.webp', homeItems)
  await refused([{ find: { text: 'Delete' }, ...note }], /No visible match for \{"text":"Delete"\} on home — check that the element is actually visible/)
  await refused([{ find: { role: 'button' }, ...note }], /ambiguous on home: 2 matches \(#0 "Save" at \[0\.5,0\.5,0\.1,0\.05\]; #1 "Cancel"/)
  await refused([{ find: { role: 'button', index: 2 }, ...note }], /index 2 is past the 2 matches/)
  await refused([{ find: { group: [{ text: 'Save' }, { text: 'Gone' }] }, ...note }], /group part 2: No visible match/)
  await refused([{ find: { group: [{ text: 'Save' }] }, ...note }], /group must list 2 to 8/)
  await refused([{ rect: [0.1, 0.1, 0.2, 0.2], find: { text: 'Save' }, ...note }], /exactly one of rect/)
  await refused([note], /exactly one of rect/)
  await refused([{ find: { text: 'Save', tag: 'button' }, ...note }], /find has unsupported fields: tag/)
  await refused([{ find: { index: 0 }, ...note }], /needs at least one of text/)
  await writeFile(join(canvas, 'frame-1-desktop.webp'), 'a recaptured photo')
  await refused([{ find: { text: 'Save' }, ...note }], /photo of home changed since its positions were measured\. Recapture that screen first/)
})
