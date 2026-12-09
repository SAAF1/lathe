import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadRepoConfig, privateRepoState } from '../scripts/flow/repo-config.mjs'

test('repo-root config precedence, command approval and slot boundaries', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'slot-in-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  t.after(() => {
    if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = previous
  })
  const put = (path, value) => writeFile(path, JSON.stringify(value))
  const commit = value => put(join(root, 'inspector.config.json'), value)
  const load = cli => loadRepoConfig(root, cli)
  for (const app of ['apps/one', 'apps/two']) {
    await mkdir(join(root, app), { recursive: true })
    await writeFile(join(root, app, 'index.html'), '')
  }
  await put(join(root, 'package.json'), { workspaces: ['apps/*'] })
  await assert.rejects(load(), err => {
    assert.deepEqual(JSON.parse(err.message).missing, ['app'])
    return true
  })
  const config = { app: 'apps/one', upstream: 6500, url: 'http://localhost:6501',
    start: 'npm run dev', build: { command: 'npm run mock-build', output: 'dist' },
    storybook: ['http://localhost:6502', 'http://localhost:6503'], componentsUrl: 'http://localhost:6504' }
  await commit(config)
  await assert.rejects(load(), /start.*--approve-commands/)
  await assert.rejects(load({ start: 'private-command' }), /build.*--approve-commands/)
  const approved = await load({ 'approve-commands': true })
  assert.deepEqual((await load()).config, config)
  assert.equal(approved.state, privateRepoState(root))
  assert.notEqual(approved.state, privateRepoState(approved.entry.appRoot))
  await commit({ ...config, start: 'changed' })
  await assert.rejects(load(), /start.*--approve-commands/)
  await commit({ ...config, build: { command: 'changed', output: 'other' } })
  await assert.rejects(load(), /build.*--approve-commands/)
  await commit({ ...config, start: undefined, build: undefined })
  await put(join(approved.state, 'config.json'), { app: 'apps/two', upstream: 6510 })
  assert.equal((await load()).config.upstream, 6510)
  const selected = await load({ upstream: '6520', url: 'http://127.0.0.1:6521' })
  assert.equal(selected.config.upstream, 6520)
  assert.equal(selected.entry.appRelative, 'apps/two')
  assert.equal(selected.state, approved.state)
  assert.equal(selected.config.url, 'http://127.0.0.1:6521')
  assert.deepEqual(selected.config.storybook, config.storybook)
  for (const bad of [{ app: '/absolute' }, { app: '../outside' }, { api: { authToken: 'abc' } },
    { url: 'https://localhost:1234' }, { upstream: 70000 }, { storybook: 'http://example.org' },
    { api: ['/api'] }, { signIn: { storageState: 'storage-state.json' } }, { componentsUrl: 'http://example.org' },
    { api: { path: '/absolute' } }, { build: { command: 'build', output: '../escape' } }]) {
    await commit(bad)
    await assert.rejects(load())
  }
  await commit({})
  await symlink(tmpdir(), join(root, 'outside'))
  await assert.rejects(load({ app: 'outside' }), /inside/)
  await writeFile(join(root, 'apps/one/package.json'), JSON.stringify({ devDependencies: { vite: '6.0.0' } }))
  await commit({ app: 'apps/one', start: 'npm run vite-dev', build: { command: 'npm run mock-build', output: 'dist' } })
  // A plain Vite app opens through Proxy-Canvas, which runs the committed start command.
  await assert.rejects(load({ app: 'apps/one' }), /start.*--approve-commands/)
  await writeFile(join(root, 'apps/one/package.json'), JSON.stringify({ dependencies: { 'react-dom': '19.0.0' }, devDependencies: { vite: '6.0.0' } }))
  await writeFile(join(root, 'apps/one/vite.config.ts'), 'export default {}')
  const viteLoaded = await load({ app: 'apps/one' })
  assert.equal(viteLoaded.entry.bundler, 'vite')
  assert.equal(viteLoaded.entry.reactViteHost, true)
  await assert.rejects(loadRepoConfig(root, { app: 'apps/one' }, { proxy: true }), /start.*--approve-commands/)
  // Listener-detected app acts as an auto-detect fallback and yields to committed/local config.
  await rm(join(approved.state, 'config.json'))
  await commit({ app: 'apps/one' })
  assert.equal((await loadRepoConfig(root, {}, { detectedApp: join(root, 'apps/two') })).entry.appRelative, 'apps/one')
  await commit({})
  assert.equal((await loadRepoConfig(root, {}, { detectedApp: join(root, 'apps/two') })).entry.appRelative, 'apps/two')
})
