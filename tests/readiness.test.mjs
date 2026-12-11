import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { project } from '../scripts/check-modules.mjs'
import { configCommand } from '../scripts/flow/config-cli.mjs'
import { formatReadiness, inspectReadiness } from '../scripts/flow/readiness.mjs'
import { loginWallWarning } from '../scripts/flow/map-health.mjs'
import { loadRepoConfig, privateRepoState } from '../scripts/flow/repo-config.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)
const node = (script, args, env) => exec(process.execPath, [join(project, 'scripts/flow', script), ...args], { env: { ...process.env, ...env }, timeout: 30000 })
const status = result => Object.fromEntries(result.checklist.map(item => [item.key, item.status]))
const item = (result, key) => result.checklist.find(row => row.key === key)

async function workspace(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'inspector-readiness-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(base, 'state')
  t.after(() => { if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR; else process.env.INSPECTOR_STATE_DIR = previous })
  const env = { INSPECTOR_STATE_DIR: join(base, 'state') }
  const repo = async (name, files) => {
    const root = join(base, name)
    await mkdir(join(root, '.git'), { recursive: true })
    for (const [path, content] of Object.entries(files)) {
      await mkdir(join(root, path, '..'), { recursive: true })
      await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content))
    }
    return root
  }
  return { base, env, repo }
}

test('six-line readiness checklist across Vite, Next.js, Parcel+MSW, code proxy, Storybook and an ambiguous monorepo', { timeout: 60000 }, async t => {
  const { env, repo } = await workspace(t)

  const vite = await repo('vite', { 'package.json': { dependencies: { 'react-dom': '19.0.0' }, devDependencies: { vite: '6.0.0' } },
    'vite.config.mjs': 'export default {}\n', 'index.html': '<div id="root"></div>' })
  await symlink(join(project, 'node_modules'), join(vite, 'node_modules'))
  const viteResult = await inspectReadiness(vite)
  assert.deepEqual(status(viteResult), { app: 'Auto', start: 'Auto', url: 'Auto', data: 'Optional', components: 'Optional', build: 'Auto' })
  assert.equal(viteResult.ok, true)
  assert.equal(viteResult.mode, 'vite')
  assert.equal(viteResult.recommendedCommand, "npm run open -- '" + viteResult.repo + "'")
  const lines = formatReadiness(viteResult).split('\n')
  assert.equal(lines.length, 6, 'always six lines')
  assert.deepEqual(lines.map(line => line.split(':')[0]), ['1. App folder', '2. Start command', '3. Web address', '4. Fake data', '5. Components', '6. Variant build'])
  assert.match(lines[2], /Auto — http:\/\/127\.0\.0\.1:5485/)
  assert.match(lines[4], /Without Storybook or a components page \(componentsUrl\)/)

  const next = await repo('next', { 'package.json': { dependencies: { next: '15.0.0', 'react-dom': '19.0.0' } },
    'next.config.js': 'module.exports = { async rewrites() { return [{ source: "/api/:path*", destination: "http://localhost:9999/:path*" }] } }\n' })
  const nextResult = await inspectReadiness(next)
  assert.deepEqual(status(nextResult), { app: 'Auto', start: 'Needed', url: 'Auto', data: 'Optional', components: 'Optional', build: 'Optional' })
  assert.equal(nextResult.ok, false)
  assert.equal(nextResult.recommendedCommand, null)
  assert.equal(nextResult.bundler, 'next')
  assert.match(item(nextResult, 'url').note, /usual localhost address if your browser login cookies live there/)
  assert.match(item(nextResult, 'data').note, /next\.config\.js forwards backend calls in code/)
  assert.match(item(nextResult, 'build').note, /only for clickable offline Variants on non-Vite apps; screenshot comparison works/)
  // P1-2: start without upstream on a proxied app still reports Needed (open.mjs requires upstream).
  await configCommand(next, 'set', ['start', 'npm run dev'])
  const nextStartOnly = await inspectReadiness(next)
  assert.equal(item(nextStartOnly, 'start').status, 'Needed')
  assert.equal(nextStartOnly.ok, false)
  assert.match(item(nextStartOnly, 'start').note, /upstream port/)
  await configCommand(next, 'set', ['upstream', '3001'])
  const nextReady = await inspectReadiness(next)
  assert.equal(item(nextReady, 'start').status, 'Set')
  assert.equal(nextReady.ok, true)
  await configCommand(next, 'unset', ['start'])
  await configCommand(next, 'unset', ['upstream'])
  // P2: tiny 2-route app (/ and /login) does not trigger a false login-wall warning.
  assert.equal(loginWallWarning({ visited: 2, authLandings: new Map([['/login', '/login']]), duplicateRoutes: new Map() }), null)

  const parcel = await repo('parcel', { 'package.json': { dependencies: { 'react-dom': '19.0.0' }, devDependencies: { parcel: '2.0.0' } },
    '.parcelrc': '{}', 'index.html': '', 'public/mockServiceWorker.js': '/* msw */' })
  await configCommand(parcel, 'set', ['upstream', '4100'])
  const parcelResult = await inspectReadiness(parcel)
  assert.deepEqual(status(parcelResult), { app: 'Auto', start: 'Optional', url: 'Auto', data: 'Auto', components: 'Optional', build: 'Optional' })
  assert.equal(item(parcelResult, 'data').value, 'public/mockServiceWorker.js')
  assert.match(item(parcelResult, 'start').note, /already running on port 4100/)

  const proxy = await repo('code-proxy', { 'package.json': { dependencies: { 'react-dom': '19.0.0', webpack: '5.0.0' } },
    'webpack.config.js': 'module.exports = { devServer: { proxy: { "/api": "http://localhost:9999" } } }\n', 'index.html': '' })
  await configCommand(proxy, 'set', ['data', 'synthetic'])
  const proxyResult = await inspectReadiness(proxy)
  assert.equal(item(proxyResult, 'data').status, 'Needed', 'fake-data capture would be refused without an api list')
  assert.match(item(proxyResult, 'data').note, /webpack\.config\.js forwards backend calls in code.*set api/)
  await configCommand(proxy, 'set', ['api', '["/api"]'])
  assert.equal(item(await inspectReadiness(proxy), 'data').status, 'Set')

  const storybook = await repo('storybook', { 'package.json': { dependencies: { 'react-dom': '19.0.0' }, devDependencies: { parcel: '2.0.0', storybook: '8.0.0' } },
    '.storybook/main.js': 'export default {}\n', 'index.html': '' })
  assert.equal(item(await inspectReadiness(storybook), 'components').status, 'Auto')
  await configCommand(storybook, 'set', ['componentsUrl', 'http://localhost:6100/showcase'])
  const showcase = item(await inspectReadiness(storybook), 'components')
  assert.equal(showcase.status, 'Set')
  assert.match(showcase.value, /componentsUrl http:\/\/localhost:6100\/showcase/)

  const mono = await repo('mono', { 'package.json': { workspaces: ['apps/*'] }, 'apps/one/index.html': '', 'apps/two/index.html': '' })
  const monoResult = await inspectReadiness(mono)
  assert.equal(item(monoResult, 'app').status, 'Needed')
  assert.match(item(monoResult, 'app').note, /several web apps found \(apps\/one, apps\/two\).*set app <dir>/)

  // CLI: --json for helpers, six plain lines for people, exit code 2 while something is Needed.
  const { stdout } = await node('readiness.mjs', [vite, '--json'], env)
  assert.equal(JSON.parse(stdout).checklist.length, 6)
  await assert.rejects(node('open.mjs', [next, '--check'], env), error => {
    assert.equal(error.code, 2)
    assert.equal(error.stdout.trim().split('\n').length, 6)
    assert.match(error.stdout, /^2\. Start command: Needed — Detected next/m)
    return true
  })
  // A launch that misses config keeps its JSON line first on stderr, then explains.
  await assert.rejects(node('open.mjs', [mono], env), error => {
    const [first, ...rest] = error.stderr.split('\n')
    assert.deepEqual(JSON.parse(first).missing, ['app'])
    assert.match(rest.join('\n'), /^1\. App folder: Needed — Several web apps found/m)
    return true
  })
})

test('private config writer sets, unsets, shows and validates slots; committed config keeps private slots out', async t => {
  const { env, repo } = await workspace(t)
  const root = await repo('app', { 'index.html': '', 'package.json': { dependencies: { 'react-dom': '19.0.0' } } })
  const file = join(privateRepoState(root), 'config.json')
  assert.equal(await configCommand(root, 'path'), file)
  assert.deepEqual(JSON.parse(await configCommand(root, 'show')), {})
  const settings = [['data', 'synthetic'], ['api', '["/api", "/graphql"]'], ['upstream', '4100'], ['url', 'http://localhost:4000'],
    ['start', 'npm run dev'], ['storybook', 'http://localhost:6006'], ['componentsUrl', 'http://localhost:4000/components'],
    ['build', '{"command":"npm run build:mock","output":"dist"}'], ['signIn', '{"storageState":"storage-state.json"}'],
    ['scenarios', '{"empty":{"localStorage":{"cookie-consent":"yes"}}}']]
  for (const [slot, value] of settings) await configCommand(root, 'set', [slot, value])
  const saved = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(saved.api, ['/api', '/graphql'])
  assert.deepEqual(saved.signIn, { storageState: 'storage-state.json' })
  assert.equal(saved.upstream, '4100')
  assert.equal((await stat(file)).mode & 0o777, 0o600, 'private config is owner-only')
  assert.deepEqual(JSON.parse(await configCommand(root, 'show')), saved)

  for (const [slot, value, message] of [
    ['data', 'real', /data: 'synthetic'/], ['token', 'x', /Unknown setting/], ['signIn', '{"storageState":"../escape.json"}', /inside the private project folder/],
    ['signIn', '{"storageState":"/tmp/state.json"}', /inside the private project folder/], ['signIn', '{"bootstrapUrl":"https://example.org/login"}', /loopback/],
    ['url', 'https://localhost:4000', /HTTP loopback/], ['componentsUrl', 'http://example.org/components', /loopback/],
    ['api', '{"/api":{"authToken":"abc"}}', /Secret-like keys/],
    ['scenarios', '{"empty":{"localStorage":{"session":"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl"}}}', /Secret-like values/],
  ]) await assert.rejects(configCommand(root, 'set', [slot, value]), message, slot + ' ' + value)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), saved, 'refused writes leave the file unchanged')
  await assert.rejects(configCommand(root, 'unset', ['data']), /scenarios require data/)
  await configCommand(root, 'unset', ['scenarios'])
  await configCommand(root, 'unset', ['signIn'])
  assert.equal('signIn' in JSON.parse(await configCommand(root, 'show')), false)

  // The CLI entry point prints the same results.
  assert.equal((await node('config-cli.mjs', [root, 'path'], env)).stdout.trim(), file)
  await assert.rejects(node('config-cli.mjs', [root, 'set', 'password', 'x'], env), error => /Unknown setting/.test(error.stderr))

  for (const slot of [{ signIn: { storageState: 'storage-state.json' } }, { data: 'synthetic' }, { api: ['/api'] }]) {
    await writeFile(join(root, 'inspector.config.json'), JSON.stringify(slot))
    await assert.rejects(loadRepoConfig(root), /private/, 'committed ' + Object.keys(slot)[0] + ' is rejected')
  }
})

test('sign-in and a saved private session are refused without a synthetic-data attestation', { timeout: 60000 }, async t => {
  const { base, env, repo } = await workspace(t)
  const root = await repo('app', { 'index.html': '<h1>App</h1>' })
  const state = privateRepoState(root)
  for (const [script, args] of [['sign-in.mjs', [root, 'http://127.0.0.1:9/login', '--headless']], ['open.mjs', [root, '--sign-in', 'http://127.0.0.1:9/login', '--headless']]]) {
    await assert.rejects(node(script, args, env), error => {
      assert.match(error.stderr, /Sign-in refused: .*fake \(synthetic\) data.*--data synthetic.*Nothing was saved/)
      return true
    })
  }
  assert.equal(await readdir(state).catch(() => null), null, 'nothing was written to the private folder')

  // A saved session in private config is not used for capture until data is attested.
  await configCommand(root, 'set', ['signIn', '{"storageState":"storage-state.json"}'])
  await writeFile(join(state, 'storage-state.json'), JSON.stringify({ cookies: [], origins: [] }))
  const output = join(base, 'map')
  await assert.rejects(node('map.mjs', [root, 'http://127.0.0.1:9', output], env), error => {
    assert.match(error.stderr, /Signed-in capture refused: the private signIn setting.*--data synthetic.*unset signIn/)
    return true
  })
  assert.equal(await readdir(output).catch(() => null), null, 'no output directory was created')
})
