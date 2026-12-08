import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createProposal, publishProposal, resolveCanvasTarget } from '../scripts/proposal.mjs'
import { loadRepoConfig, privateRepoState } from '../scripts/flow/repo-config.mjs'
import { proposalContext } from '../scripts/proposal-context.mjs'

const slot = { command: 'node export.mjs', output: 'frozen' }
const put = (path, data) => writeFile(path, JSON.stringify(data))
async function fixture(t, build, wholeRepo = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'static-variant-')))
  const repo = join(root, 'repo'), app = join(repo, 'apps/web'), canvas = join(root, 'canvas')
  const env = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  t.after(async () => {
    if (env === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = env
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(app, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repo })
  await put(join(repo, 'inspector.config.json'), { app: 'apps/web', build })
  await writeFile(join(app, 'index.html'), '<main>original</main>')
  await writeFile(join(app, 'export.mjs'), "import {mkdirSync,copyFileSync} from 'node:fs'; mkdirSync('frozen'); copyFileSync('index.html','frozen/index.html')")
  await put(join(app, 'package.json'), { scripts: { build: 'node export.mjs' } })
  await mkdir(join(canvas, 'variants'), { recursive: true })
  const map = { origin: 'http://127.0.0.1:5090', frames: [{ id: 'home', route: '/' }] }
  await put(join(canvas, 'map.json'), map)
  await put(join(canvas, 'canvas-project.json'), { version: 1 })
  const draft = join(root, 'draft')
  const { appRoot } = createProposal(wholeRepo ? repo : app, draft, { directory: canvas, id: 'one', context: proposalContext(map, '/') })
  return { repo, app, draft, canvas, draftApp: wholeRepo ? join(appRoot, 'apps/web') : appRoot,
    publish: build => publishProposal(draft, 'One', 'Review', 'Draft', undefined, build) }
}

test('non-Vite publication requires an explicit mock-safe build even with an npm build script', async t => {
  const { publish, draftApp, canvas } = await fixture(t)
  await assert.rejects(publish(), /explicit mock-safe build slot.*screenshot review/)
  assert.equal(existsSync(join(draftApp, 'frozen')), false)
  assert.deepEqual(await readdir(join(canvas, 'variants')), [])
})

for (const wholeRepo of [false, true]) test('publication honors the original repo approval and builds draft edits from ' +
    (wholeRepo ? 'a monorepo draft' : 'an app-only draft'), async t => {
  const { publish, draftApp, app, repo, canvas } = await fixture(t, slot, wholeRepo)
  await writeFile(join(draftApp, 'index.html'), '<main>draft</main>')
  await assert.rejects(publish(), /committed build.*--approve-commands/)
  await loadRepoConfig(repo, { 'approve-commands': true })
  await publish()
  assert.equal(await readFile(join(canvas, 'variants/one/preview/index.html'), 'utf8'), '<main>draft</main>')
  assert.equal(await readFile(join(app, 'index.html'), 'utf8'), '<main>original</main>')
  assert.equal(existsSync(join(app, 'frozen')), false)
  assert.equal(existsSync(join(draftApp, 'frozen')), false)
})

test('private and publication CLI build slots override a committed command', async t => {
  const { publish, repo } = await fixture(t, { ...slot, command: 'exit 10' })
  const state = privateRepoState(repo)
  await mkdir(state, { recursive: true })
  await put(join(state, 'config.json'), { build: { ...slot, command: 'exit 20' } })
  await assert.rejects(publish(), error => error.cause?.status === 20)
  await publish(slot)
})

test('invalid static exports and linked output paths leave no published files', async t => {
  const { publish, app, draftApp, canvas } = await fixture(t)
  for (const [command, output, error] of [
    ['exit 1', '.next', /static export.*screenshot review/],
    ['mkdir out', 'out', /index.html.*screenshot review/],
    ['mkdir out && touch out/index.html', 'out', /index.html.*screenshot review/],
    ['mkdir out && cp index.html out/ && ln -s index.html out/link', 'out', /link or special file/],
  ]) await assert.rejects(publish({ command, output }), error)
  await symlink(app, join(draftApp, 'linked'))
  await assert.rejects(publish({ command: 'exit 1', output: 'linked/dist' }), /real directory inside the draft/)
  assert.deepEqual(await readdir(join(canvas, 'variants')), [])
})

test('localhost Canvas target must match the saved canvas identity', async t => {
  const { canvas } = await fixture(t)
  let id = createHash('sha256').update(canvas).digest('hex')
  const host = createServer((_req, res) => res.end(JSON.stringify({ origin, canvasId: id })))
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  t.after(() => new Promise(done => host.close(done)))
  const origin = 'http://localhost:' + host.address().port
  const active = origin + '/__inspector-flow/#context=1&frame=home&page=%2F'
  assert.equal((await resolveCanvasTarget(canvas, active)).origin, origin)
  id = 'wrong'
  await assert.rejects(resolveCanvasTarget(canvas, active), /different canvas/)
})

test('flow publication builds once in a disposable draft or the supplied nested proposal, retaining the correct source', async t => {
  const { repo, app, draftApp, canvas } = await fixture(t, slot, true)
  await loadRepoConfig(repo, { 'approve-commands': true })
  const cli = resolve('scripts/flow/canvas.mjs')
  const manifest = join(canvas, 'flow.json')
  await put(manifest, { section: 'Review', steps: [{ key: 'a', label: 'One', route: '/' }, { key: 'b', label: 'Two', route: '/two' }] })
  await writeFile(join(draftApp, 'index.html'), '<main>edited</main>')
  for (const [owner, source, expected] of [['raw', app, 'original'], ['draft', draftApp, 'edited']]) {
    execFileSync(process.execPath, [cli, 'add-flow', canvas, owner, 'home', '--from-source', source, manifest])
    const path = join(canvas, 'variants', owner)
    assert.equal(await readFile(join(path, 'preview/index.html'), 'utf8'), '<main>' + expected + '</main>')
    assert.equal(resolve(canvas, JSON.parse(await readFile(join(path, 'source.json'))).path), source)
    assert.equal(existsSync(join(source, 'frozen')), false)
  }
})

test('a prior export survives a failed build and cannot supply stale files to a successful export', async t => {
  const { draftApp, publish, canvas } = await fixture(t)
  await mkdir(join(draftApp, 'frozen'))
  await writeFile(join(draftApp, 'frozen/index.html'), '<main>stale</main>')
  await writeFile(join(draftApp, 'frozen/old.css'), 'body{}')
  await assert.rejects(publish({ ...slot, command: 'true' }), /index.html.*screenshot review/)
  assert.equal(await readFile(join(draftApp, 'frozen/index.html'), 'utf8'), '<main>stale</main>')
  await publish(slot)
  assert.deepEqual(await readdir(join(canvas, 'variants/one/preview')), ['index.html'])
  assert.equal(await readFile(join(draftApp, 'frozen/old.css'), 'utf8'), 'body{}')
})

test('Vite publication uses its native instrumented build even with an unapproved configured command', async t => {
  const { publish, app, draftApp, canvas } = await fixture(t, { ...slot, command: 'exit 30' })
  await put(join(app, 'package.json'), { devDependencies: { vite: '*' } })
  await mkdir(join(draftApp, 'node_modules'))
  await symlink(resolve('node_modules/vite'), join(draftApp, 'node_modules/vite'), 'dir')
  await writeFile(join(draftApp, 'index.html'), '<script type="module" src="/entry.jsx"></script>')
  await writeFile(join(draftApp, 'entry.jsx'), 'window.view = <table><tbody><tr><td>Review</td></tr></tbody></table>')
  await publish()
  const assets = join(canvas, 'variants/one/preview/assets')
  const bundle = (await readdir(assets)).find(name => name.endsWith('.js'))
  assert.match(await readFile(join(assets, bundle), 'utf8'), /data-inspector-template/)
})
