import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { canonicalRoute, validateMap } from '../scripts/flow/map-validate.mjs'
import { probeError } from '../scripts/flow/open.mjs'
import { detectProjectEntry } from '../scripts/flow/setup.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), 'inspector-entry-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}
const cli = (name, ...args) => execFileSync(process.execPath, ['scripts/flow/' + name + '.mjs', ...args],
  { stdio: 'pipe', encoding: 'utf8' })

test('validate canonical routes and write contracts while accepting sparse legacy reads', () => {
  assert.equal(canonicalRoute('/tasks/?a=1#/page'), '/tasks?a=1#/page')
  assert.equal(canonicalRoute('/'), '/')
  assert.throws(() => canonicalRoute('//elsewhere'), /app-relative/)
  assert.equal(validateMap({ frames: [] }), 0)
  assert.equal(validateMap({ frames: [{ id: 'a' }, { route: '/tasks/' }] }), 1)
  const frame = { id: 'a', route: '/', steps: [], checkpoint: [] }
  assert.throws(() => validateMap({ frames: [frame, frame] }, { strict: true }), /Duplicate frame ID/)
  assert.throws(() => validateMap({ frames: [{ ...frame, checkpoint: {} }] }, { strict: true }), /checkpoint array/)
})

test('canvas init and variant writes refuse noncanonical routes before publishing', async t => {
  const root = await temp(t), saved = join(root, 'saved'), capture = join(root, 'capture')
  await mkdir(capture)
  const seed = route => writeFile(join(capture, 'map.json'), JSON.stringify({ frames: [{ id: 'home', route }] }))
  await seed('/tasks/?a=1')
  assert.throws(() => cli('canvas', 'init', saved, capture), /Route "\/tasks\/\?a=1" must be canonical: use "\/tasks\?a=1"/)
  await seed('/')
  cli('canvas', 'init', saved, capture)
  const { frames } = JSON.parse(await readFile(join(saved, 'map.json')))
  assert.deepEqual(frames[0], { id: 'home', route: '/', steps: [], checkpoint: [] })
  assert.throws(() => cli('canvas', 'add', saved, 'v', 'home', 'Tasks', capture, '/tasks/'), /must be canonical: use "\/tasks"/)
  const file = join(root, 'flow.json')
  await writeFile(file, JSON.stringify({ section: 'Tasks', steps: [{ key: 'a', label: 'A', route: '/' },
    { key: 'b', label: 'B', route: '/tasks/' }] }))
  assert.throws(() => cli('canvas', 'add-flow', saved, 'v', 'home', capture, file), /must be canonical: use "\/tasks"/)
  await writeFile(join(capture, 'index.html'), 'Tasks')
  cli('canvas', 'add', saved, 'v', 'home', 'Tasks', capture, '/tasks')
  validateMap({ frames: [JSON.parse(await readFile(join(saved, 'variants/v/frame.json')))] }, { strict: true })
})

test('workspace Parcel and Webpack configs and dependencies beat root Vite', async t => {
  const root = await temp(t), app = join(root, 'apps/web')
  await mkdir(app, { recursive: true })
  await mkdir(join(root, 'node_modules'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ workspaces: ['apps/*'], devDependencies: { vite: '7' } }))
  for (const [bundler, config] of [['parcel', '.parcelrc'], ['webpack', 'webpack.config.cjs']]) {
    await writeFile(join(app, config), '{}')
    const entry = await detectProjectEntry(root)
    assert.equal(entry.appRoot, app)
    assert.equal(entry.bundler, bundler)
    assert.equal(entry.hasNodeModules, true)
    await rm(join(app, config))
    await writeFile(join(app, 'package.json'), JSON.stringify({ devDependencies: { [bundler]: '1' } }))
    assert.equal((await detectProjectEntry(root)).bundler, bundler)
    await rm(join(app, 'package.json'))
  }
})

test('directory guidance distinguishes Vite, non-JS, Parcel, and ambiguous workspaces', async t => {
  const root = await temp(t)
  assert.throws(() => cli('open', '.'), /npm run open -- designs\/shadcn-admin.*npm run preview:study/)
  for (const bundler of ['unknown', 'parcel']) {
    if (bundler === 'parcel') await writeFile(join(root, '.parcelrc'), '{}')
    assert.throws(() => cli('open', root), error => {
      assert.match(error.stderr, new RegExp('Detected bundler: ' + bundler))
      assert.match(error.stderr, /npm run open -- http:\/\/localhost:<port> --app /)
      assert.doesNotMatch(error.stderr, /Missing node_modules|local-helper.mjs/)
      return true
    })
  }
  await rm(join(root, '.parcelrc'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { vite: '7' }, packageManager: 'pnpm@10', workspaces: ['apps/*'] }))
  // Plain Vite without React opens through Proxy-Canvas, so it needs a running upstream.
  assert.throws(() => cli('open', root), /Detected bundler: vite \(not a React app with its own vite.config\)/)
  await writeFile(join(root, 'vite.config.js'), 'export default {}')
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { vite: '7', 'react-dom': '19' }, packageManager: 'pnpm@10', workspaces: ['apps/*'] }))
  assert.throws(() => cli('open', root), /Missing node_modules.*pnpm install/)
  await rm(join(root, 'vite.config.js'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { vite: '7' }, packageManager: 'pnpm@10', workspaces: ['apps/*'] }))
  for (const app of ['one', 'two']) {
    await mkdir(join(root, 'apps', app), { recursive: true })
    await writeFile(join(root, 'apps', app, 'index.html'), '')
  }
  assert.throws(() => cli('open', root), /Multiple web apps[\s\S]*apps\/one[\s\S]*apps\/two[\s\S]*--app <dir> --repo/)
})

test('probe errors name the localhost endpoint and likely cause', () => {
  const host = 'localhost:5080'
  for (const [error, expected] of [
    [{ cause: { errors: [{ code: 'ECONNREFUSED' }, { code: 'EPERM' }] } }, /localhost:5080.*sandbox or firewall/],
    [{ cause: { code: 'EACCES' } }, /sandbox or firewall/],
    [{ cause: { code: 'ECONNREFUSED' } }, /Nothing is listening on localhost:5080/],
    [{ name: 'TimeoutError' }, /Timed out waiting for localhost:5080/],
    [{ name: 'AbortError' }, /Timed out waiting for localhost:5080/],
    [{ cause: { code: 'HPE_INVALID_CONSTANT' } }, /usable HTTP response/],
    [{ cause: { code: 'ENETDOWN', message: 'network down' } }, /ENETDOWN network down/],
  ]) assert.match(probeError(error, host), expected)
})
