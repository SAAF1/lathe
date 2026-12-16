import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { findBoxes, readVerifiedPositions, savePositions } from '../scripts/flow/capture-positions.mjs'

// A synthetic 1280x800 screen: a right panel whose toolbar row holds two buttons, and a bottom-left badge.
const doc = { viewport: { width: 1280, height: 800 }, items: [
  { k: 'block', t: 'div', x: 'Undo Sort', b: [1005, 0, 275, 800] },
  { k: 'block', t: 'div', x: 'Undo Sort', b: [1005, 73, 275, 33], p: 0 },
  { k: 'control', t: 'button', r: 'button', n: 'Undo last preview', b: [1021, 77, 24, 24], p: 1 },
  { k: 'control', t: 'button', r: 'button', st: 'p', x: 'By page', b: [1183, 77, 81, 24], p: 1 },
  { k: 'painted', t: 'output', x: '36%', b: [14, 755, 50, 31] },
] }

test('findBoxes matches by role, text, state and region, and reports a missing target as no match', () => {
  assert.deepEqual(findBoxes(doc, { role: 'button', text: 'By page', state: 'p', region: 'right-panel' }).map(hit => hit.box), [[1183, 77, 81, 24]])
  assert.deepEqual(findBoxes(doc, { text: /^\d+%$/, region: 'bottom-left' }).map(hit => hit.box), [[14, 755, 50, 31]])
  assert.deepEqual(findBoxes(doc, { cls: 'swatch' }), [])
  assert.deepEqual(findBoxes(doc, { role: 'button', text: 'By page', region: 'left-sidebar' }), [])
  assert.deepEqual(findBoxes(doc, { region: 'constructor' }), [])
})

test('findBoxes picks the innermost container and unions groups', () => {
  const rows = findBoxes(doc, { kind: 'block', has: { text: 'Undo last preview' }, innermost: true })
  assert.deepEqual(rows.map(hit => hit.box), [[1005, 73, 275, 33]])
  assert.deepEqual(findBoxes(doc, { group: [{ text: 'Undo last preview' }, { text: 'By page' }] })[0].box, [1021, 77, 243, 24])
  assert.deepEqual(findBoxes(doc, { group: [{ text: 'Undo last preview' }, { text: 'Missing' }] }), [])
})

test('savePositions ties the file to its photo and removes a stale file when measuring failed', async t => {
  const output = await mkdtemp(join(tmpdir(), 'positions-'))
  t.after(() => rm(output, { recursive: true, force: true }))
  const photoBytes = Buffer.from('photo')
  await savePositions(output, 'frame-1', { photo: 'frame-1-desktop.webp', photoBytes, measured: doc })
  const saved = JSON.parse(await readFile(join(output, 'positions', 'frame-1.json'), 'utf8'))
  assert.equal(saved.photoHash, createHash('sha256').update(photoBytes).digest('hex'))
  assert.equal(saved.items.length, doc.items.length)
  await savePositions(output, 'frame-1', { photo: 'frame-1-desktop.webp', photoBytes, measured: null })
  await assert.rejects(stat(join(output, 'positions', 'frame-1.json')), { code: 'ENOENT' })
  assert.equal(await savePositions(output, '../escape', { photoBytes, measured: doc }), null)
})

// A mapped canvas whose screens carry positions files tied to their current desktop photos.
const run = promisify(execFile)
const canvasCli = (...args) => run(process.execPath, ['scripts/flow/canvas.mjs', ...args], { encoding: 'utf8' })
const screen = { viewport: { width: 1000, height: 500 }, items: [
  { k: 'control', t: 'input', r: 'textbox', n: 'Search projects', b: [100, 20, 300, 40] },
  { k: 'control', t: 'button', r: 'button', x: 'Open menu', st: 'p', b: [900, 20, 80, 40] },
] }
async function positionsCanvas(t) {
  const root = await mkdtemp(join(tmpdir(), 'positions-canvas-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const canvas = join(root, 'canvas')
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  const frames = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, route: '/' + id, label: 'Screen ' + id, steps: [], checkpoint: [], image: `frame-${i + 1}-desktop.webp` }))
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', viewport: { width: 1000, height: 500 }, connections: [], frames }))
  await writeFile(join(canvas, 'previews.json'), JSON.stringify({ a: { desktop: { fixed: 'frame-1-desktop.webp' } } }))
  for (const frame of frames) {
    const photoBytes = Buffer.from('photo of ' + frame.id)
    await writeFile(join(canvas, frame.image), photoBytes)
    if (frame.id !== 'd') await savePositions(canvas, frame.id, { photo: frame.image, photoBytes, measured: frame.id === 'b' ? { ...screen, items: screen.items.slice(1) } : screen })
  }
  await writeFile(join(canvas, 'frame-3-desktop.webp'), 'a newer photo of c') // c's positions now describe an older photo
  return { root, canvas, frames }
}

test('readVerifiedPositions returns ok, missing or stale and never stale positions', async t => {
  const { canvas, frames } = await positionsCanvas(t)
  const map = { frames }, previews = JSON.parse(await readFile(join(canvas, 'previews.json'), 'utf8'))
  assert.equal((await readVerifiedPositions(canvas, map, previews, 'a')).status, 'ok')
  assert.deepEqual(await readVerifiedPositions(canvas, map, previews, 'd'), { status: 'missing' })
  assert.deepEqual(await readVerifiedPositions(canvas, map, previews, '../a'), { status: 'missing' })
  const stale = await readVerifiedPositions(canvas, map, previews, 'c')
  assert.equal(stale.status, 'stale')
  assert.equal(stale.actual, createHash('sha256').update('a newer photo of c').digest('hex'))
  assert.equal(stale.doc, undefined)
})

test('canvas.mjs find reads one screen or every screen with no browser and reports skipped screens', async t => {
  const { canvas } = await positionsCanvas(t)
  const one = JSON.parse((await canvasCli('find', canvas, 'a', '--role', 'textbox')).stdout)
  assert.equal(one.status, 'ok')
  assert.deepEqual(one.matches, [{ rect: [0.1, 0.04, 0.3, 0.08], text: 'Search projects', role: 'textbox', kind: 'control', tag: 'input' }])
  const summary = JSON.parse((await canvasCli('find', canvas, 'a')).stdout)
  assert.deepEqual(summary.counts, { control: 2 })
  assert.deepEqual(JSON.parse((await canvasCli('find', canvas, 'c')).stdout), { frameId: 'c', status: 'stale', hint: 'Recapture this screen before marking it.' })
  assert.equal(JSON.parse((await canvasCli('find', canvas, 'd')).stdout).status, 'missing')

  const all = JSON.parse((await canvasCli('find', canvas, '--text', 'open MENU')).stdout)
  assert.equal(all.totalMatches, 2)
  assert.deepEqual(all.frames.map(frame => [frame.frameId, frame.label, frame.route, frame.matches[0].text]), [['a', 'Screen a', '/a', 'Open menu'], ['b', 'Screen b', '/b', 'Open menu']])
  assert.deepEqual(all.skipped, { missing: ['d'], stale: ['c'] })
  const limited = JSON.parse((await canvasCli('find', canvas, '--role', 'button', '--limit', '1')).stdout)
  assert.deepEqual([limited.totalMatches, limited.shown, limited.truncated, limited.frames.length], [2, 1, true, 1])
  await assert.rejects(canvasCli('find', canvas), /needs at least one of --text/)
})

test('positions stay local: the canvas server never serves them and an export never packs them', async t => {
  const { root, canvas } = await positionsCanvas(t)
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise(resolve => socket.close(resolve))
  const child = spawn(process.execPath, ['scripts/flow/serve.mjs', canvas, String(port), canvas], { env: { ...process.env, INSPECTOR_SKIP_PROMPT_WATCH: '1' } })
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill()
    await exited
  })
  await Promise.race([once(child.stdout, 'data'), once(child, 'exit').then(() => { throw Error('Server exited') })])
  const base = `http://127.0.0.1:${port}/__inspector-flow/`
  assert.equal((await fetch(base + 'map.json')).status, 200, 'control: the canvas itself is served')
  for (const path of ['positions/a.json', 'positions/', 'positions%2Fa.json']) assert.equal((await fetch(base + path)).status, 404, path)

  const app = join(root, 'app')
  await mkdir(app)
  await writeFile(join(app, 'index.html'), '<p>App</p>')
  await canvasCli('export', canvas, join(root, 'canvas.zip'), app)
  const { stdout } = await run('python3', ['-I', '-c', 'import sys, zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', join(root, 'canvas.zip')])
  const entries = stdout.trim().split('\n')
  assert.ok(entries.includes('map.json'), 'control: the archive holds the map')
  assert.deepEqual(entries.filter(name => name.includes('positions')), [])
})

test('canvas.mjs init copies capture positions for mapped frames so find works immediately', async t => {
  const root = await mkdtemp(join(tmpdir(), 'positions-init-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const capture = join(root, 'capture'), canvas = join(root, 'canvas')
  await mkdir(capture, { recursive: true })
  const photoBytes = Buffer.from('captured photo bytes')
  await writeFile(join(capture, 'frame-1-desktop.webp'), photoBytes)
  await writeFile(join(capture, 'map.json'), JSON.stringify({
    origin: 'http://127.0.0.1:1', viewport: { width: 1000, height: 500 }, connections: [],
    frames: [{ id: 'home', route: '/', label: 'Home', steps: [], checkpoint: [], image: 'frame-1-desktop.webp' }],
  }))
  await savePositions(capture, 'home', { photo: 'frame-1-desktop.webp', photoBytes, measured: screen })
  await savePositions(capture, 'orphan', { photo: 'frame-9-desktop.webp', photoBytes, measured: screen })

  await canvasCli('init', canvas, capture)
  const found = JSON.parse((await canvasCli('find', canvas, 'home', '--role', 'textbox')).stdout)
  assert.equal(found.status, 'ok')
  assert.equal(found.matches.length, 1)
  assert.equal(found.matches[0].text, 'Search projects')
  await assert.rejects(stat(join(canvas, 'positions', 'orphan.json')), { code: 'ENOENT' })
})
