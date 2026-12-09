import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { captureGuard, guardedRequest, hasMockServiceWorker, unmockedApis } from '../scripts/flow/capture-context.mjs'
import { forwardedPaths, forwardedRule } from '../scripts/flow/proxy-paths.mjs'
import { captureDataSettings, loadRepoConfig, privateRepoState } from '../scripts/flow/repo-config.mjs'

async function project(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-synthetic-')))
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  t.after(async () => {
    if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  const app = join(root, 'repo')
  await mkdir(join(app, '.git'), { recursive: true })
  await writeFile(join(app, 'index.html'), '')
  const put = async (path, value) => {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value))
  }
  return { app, put, local: value => put(join(privateRepoState(app), 'config.json'), value) }
}

async function serveWorker(t, respond) {
  const server = createServer(respond).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  return 'http://127.0.0.1:' + server.address().port
}

test('synthetic data is a private attestation: committed data and scenarios are rejected', async t => {
  const { app, put, local } = await project(t)
  await put(join(app, 'inspector.config.json'), { data: 'synthetic' })
  await assert.rejects(loadRepoConfig(app), /data and scenarios are private/)
  await assert.rejects(captureDataSettings(app), /data and scenarios are private/)
  await put(join(app, 'inspector.config.json'), { scenarios: { empty: { query: { mock: 'empty' } } } })
  await assert.rejects(captureDataSettings(app), /private/)
  await put(join(app, 'inspector.config.json'), {})
  assert.equal((await captureDataSettings(app)).data, null)
  assert.equal((await captureDataSettings(app, { data: 'synthetic' })).data, 'synthetic', 'an explicit override attests')
  await assert.rejects(captureDataSettings(app, { data: 'real' }), /Expected data: 'synthetic'/)
  await local({ data: 'synthetic', api: ['/api'], scenarios: { empty: { localStorage: { 'mock-scenario': 'empty' } } } })
  const settings = await captureDataSettings(app)
  assert.equal(settings.data, 'synthetic')
  assert.deepEqual(settings.api, ['/api'])
  assert.deepEqual((await captureDataSettings(app, { api: ['/v1'] })).api, ['/v1'], 'an explicit override wins')
  assert.deepEqual(Object.keys(settings.scenarios), ['empty'])
  await local({ data: 'synthetic', scenarios: { default: {} } })
  await assert.rejects(captureDataSettings(app), /Expected scenarios/)
  await local({ scenarios: { empty: {} } })
  await assert.rejects(captureDataSettings(app), /scenarios require data/)
})

test('pure-JSON proxy configs give forwarded paths; code proxies need a non-empty api list', async t => {
  const { app, put } = await project(t)
  assert.deepEqual((await forwardedPaths(app)).rules, [])
  await put(join(app, '.proxyrc.json'), { '/api': { target: 'http://127.0.0.1:4000' }, '^/v[0-9]/': { target: 'http://127.0.0.1:4001' } })
  await put(join(app, 'package.json'), { proxy: 'http://127.0.0.1:4002' })
  const { rules } = await forwardedPaths(app)
  assert.equal(forwardedRule(rules, '/api/items', 'fetch').source, '.proxyrc.json')
  assert.equal(forwardedRule(rules, '/v2/users', 'image').source, '.proxyrc.json')
  assert.equal(forwardedRule(rules, '/profile', 'fetch').source, 'package.json proxy', 'a CRA proxy string forwards unknown fetches')
  assert.equal(forwardedRule(rules, '/logo.svg', 'image'), undefined, 'a CRA proxy string leaves static assets alone')
  await rm(join(app, '.proxyrc.json'))
  await put(join(app, '.proxyrc'), { '/graphql': { target: 'http://127.0.0.1:4003' } })
  assert.ok(forwardedRule((await forwardedPaths(app)).rules, '/graphql', 'fetch'), '.proxyrc is parsed when it is JSON')
  await put(join(app, '.proxyrc'), { '/api/**': { target: 'http://127.0.0.1:4003' } })
  await assert.rejects(forwardedPaths(app), /\.proxyrc configures the dev proxy in code/, 'glob keys require explicit api prefixes')
  await put(join(app, '.proxyrc'), 'module.exports = {}')
  await assert.rejects(forwardedPaths(app), /\.proxyrc configures the dev proxy in code/)
  await rm(join(app, '.proxyrc'))
  for (const [file, source] of [['.proxyrc.js', 'module.exports = app => app.use(proxy)'],
    ['src/setupProxy.js', "module.exports = app => app.use('/api', proxy())"],
    ['next.config.mjs', 'export default { async rewrites() { return [] } }'],
    ['webpack.config.js', "module.exports = { devServer: { proxy: { '/api': 'http://127.0.0.1:4000' } } }"]]) {
    await put(join(app, file), source)
    await assert.rejects(forwardedPaths(app), new RegExp(file.replace('.', '\\.') + '.*non-empty api'))
    await assert.rejects(forwardedPaths(app, { api: [] }), /non-empty api/, 'api: [] does not satisfy a code proxy')
    assert.ok(forwardedRule((await forwardedPaths(app, { api: ['/api'] })).rules, '/api/x', 'fetch'))
    await rm(join(app, file))
  }
  await assert.rejects(forwardedPaths(app, { api: ['http://127.0.0.1:4000'] }), /path prefixes/)
})

test('workers run only under synthetic data with a served mockServiceWorker.js; writes stay blocked', async t => {
  const { app, put, local } = await project(t)
  let mockWorker = true
  const origin = await serveWorker(t, (request, response) => {
    if (request.url === '/mockServiceWorker.js' && mockWorker) return response.writeHead(200, { 'content-type': 'text/javascript' }).end('// worker')
    if (request.url === '/mockServiceWorker.js') return response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html>')
    response.writeHead(404).end()
  })
  assert.equal(await hasMockServiceWorker(origin), true)
  assert.equal(await captureGuard(app, origin), null, 'no attestation: ordinary capture keeps workers blocked')
  await put(join(app, '.proxyrc.json'), { '/api': { target: 'http://127.0.0.1:4000' } })
  await local({ data: 'synthetic' })
  const guard = await captureGuard(app, origin)
  assert.equal(guard.serviceWorkers, 'allow')
  mockWorker = false
  assert.equal(await hasMockServiceWorker(origin), false, 'an HTML fallback is not a mock worker')
  assert.equal((await captureGuard(app, origin)).serviceWorkers, 'block')
  const request = (method, path, type = 'fetch') => ({ url: () => origin + path, method: () => method, resourceType: () => type })
  assert.equal(guardedRequest(guard, request('GET', '/app.js', 'script'), origin), true)
  assert.equal(guardedRequest(guard, request('GET', '/api/items'), origin), false)
  assert.equal(guardedRequest(guard, request('POST', '/api/items'), origin), false)
  assert.equal(guardedRequest(guard, request('POST', '/session'), origin), false)
  assert.equal(guardedRequest(guard, request('GET', '/x', 'image'), 'http://127.0.0.1:1'), false)
  assert.deepEqual(unmockedApis(guard).map(row => [row.method, row.path, row.source]),
    [['GET', '/api/items', '.proxyrc.json'], ['POST', '/api/items', '.proxyrc.json'], ['POST', '/session', 'write']])
  await put(join(app, 'src/setupProxy.js'), 'module.exports = () => {}')
  await assert.rejects(captureGuard(app, origin), /Synthetic capture refused/)
})
