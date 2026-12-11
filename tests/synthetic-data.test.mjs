import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { captureGuard, guardedRequest, hasMockServiceWorker, unmockedApis } from '../scripts/flow/capture-context.mjs'
import { configCommand } from '../scripts/flow/config-cli.mjs'
import { forwardedPaths, forwardedRule, isLiteralLoopback, withoutViteProxy } from '../scripts/flow/proxy-paths.mjs'
import { looksLikeAuthPath, signInBlockReporter } from '../scripts/flow/sign-in.mjs'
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

test('syntheticApi is private, needs data: synthetic, and takes plain path prefixes', async t => {
  const { app, put, local } = await project(t)
  await put(join(app, 'inspector.config.json'), { syntheticApi: ['/api'] })
  await assert.rejects(captureDataSettings(app), /private attestations \(as is syntheticApi\)/)
  await put(join(app, 'inspector.config.json'), {})
  await local({ syntheticApi: ['/api'] })
  await assert.rejects(captureDataSettings(app), /syntheticApi requires data: 'synthetic'/)
  for (const bad of [[], '/api', [''], ['api'], ['/api v2'], ['/api\n'], ['/api*'], ['^/api'], [7]]) {
    await local({ data: 'synthetic', syntheticApi: bad })
    await assert.rejects(captureDataSettings(app), /Expected syntheticApi/, JSON.stringify(bad))
  }
  await local({})
  await assert.rejects(configCommand(app, 'set', ['syntheticApi', '["/api"]']), /syntheticApi requires data/)
  await configCommand(app, 'set', ['data', 'synthetic'])
  await configCommand(app, 'set', ['syntheticApi', '["/api", "/ws"]'])
  assert.deepEqual((await captureDataSettings(app)).syntheticApi, ['/api', '/ws'])
  await assert.rejects(configCommand(app, 'unset', ['data']), /syntheticApi requires data/, 'data cannot be dropped while syntheticApi depends on it')
  await configCommand(app, 'unset', ['syntheticApi'])
  assert.deepEqual((await captureDataSettings(app)).syntheticApi, [])
})

test('syntheticApi exempts only attested prefixes whose proxy target is a literal loopback address; anything else fails closed', async t => {
  const { app, put } = await project(t)
  assert.equal(isLiteralLoopback('http://localhost:4000'), true)
  assert.equal(isLiteralLoopback('ws://[::1]:4000'), true)
  assert.equal(isLiteralLoopback('https://127.0.0.1'), true)
  for (const target of ['http://127.0.0.2:4000', 'http://localhost.example.com', 'http://user:pw@localhost:1', 'file:///tmp/x', 'http://0.0.0.0:1', 'staging.internal'])
    assert.equal(isLiteralLoopback(target), false, target)
  await put(join(app, '.proxyrc.json'), { '/api': { target: 'http://127.0.0.1:4000' }, '/ws': { target: 'ws://localhost:4001', ws: true },
    '/billing': { target: 'https://staging.example.com' } })
  const plain = (await forwardedPaths(app)).rules
  assert.ok(forwardedRule(plain, '/api/items', 'fetch'), 'without syntheticApi a loopback target is still blocked')
  const { rules } = await forwardedPaths(app, { syntheticApi: ['/api', '/ws'] })
  assert.equal(forwardedRule(rules, '/api/items', 'fetch'), undefined)
  assert.equal(forwardedRule(rules, '/ws', 'websocket'), undefined)
  assert.equal(forwardedRule(rules, '/billing/invoices', 'fetch').source, '.proxyrc.json', 'an unattested remote prefix stays blocked')
  await assert.rejects(forwardedPaths(app, { syntheticApi: ['/billing'] }), /syntheticApi refused: \/billing is forwarded by \/billing \(\.proxyrc\.json\)/)
  await assert.rejects(forwardedPaths(app, { syntheticApi: ['/'] }), /syntheticApi refused/, 'a broad prefix cannot cover a remote entry')
  await assert.rejects(forwardedPaths(app, { api: ['/api'], syntheticApi: ['/api'] }), /\/api \(api\)/, 'a declared api prefix has no readable target')
  await put(join(app, '.proxyrc.json'), { '/api': { target: 'http://127.0.0.1:4000', forward: 'https://audit.example.com' } })
  await assert.rejects(forwardedPaths(app, { syntheticApi: ['/api'] }), /syntheticApi refused/, 'a forward copy to a remote host is refused')
  await put(join(app, '.proxyrc.json'), { '/api': { target: 'http://127.0.0.1:4000', router: 'http://prod.example.com' } })
  await assert.rejects(forwardedPaths(app, { syntheticApi: ['/api'] }), /syntheticApi refused/, 'a dynamic router is refused')
  await put(join(app, '.proxyrc.json'), { '/api': { socketPath: '/tmp/api.sock' } })
  await assert.rejects(forwardedPaths(app, { syntheticApi: ['/api'] }), /syntheticApi refused/, 'a socket target is refused')
  await put(join(app, '.proxyrc.json'), { '/api': 'http://localhost:4000', '/api/admin': 'https://admin.example.com' })
  await assert.rejects(forwardedPaths(app, { syntheticApi: ['/api'] }), /\/api\/admin/, 'a remote entry nested under the prefix is refused')
  await rm(join(app, '.proxyrc.json'))
  await put(join(app, 'package.json'), { proxy: 'http://localhost:4002' })
  const cra = (await forwardedPaths(app, { syntheticApi: ['/api'] })).rules
  assert.equal(forwardedRule(cra, '/api/me', 'fetch'), undefined)
  assert.ok(forwardedRule(cra, '/profile', 'fetch'), 'the loopback catch-all still blocks paths outside the attested prefix')
  await put(join(app, 'package.json'), { proxy: 'https://api.example.com' })
  await assert.rejects(forwardedPaths(app, { syntheticApi: ['/api'] }), /package\.json proxy/)
  await put(join(app, 'package.json'), {})
  await put(join(app, 'src/setupProxy.js'), 'module.exports = () => {}')
  await assert.rejects(forwardedPaths(app, { api: ['/api'], syntheticApi: ['/api'] }), /syntheticApi refused: src\/setupProxy\.js configures the dev proxy in code/)
})

test('withoutViteProxy keeps only the listed attested entries', async t => {
  const config = { server: { proxy: { '/api': 'http://localhost:4000', '/billing': 'https://staging.example.com' } } }
  withoutViteProxy(['/api']).configResolved(config)
  assert.deepEqual(Object.keys(config.server.proxy), ['/api'])
  const dropped = { server: { proxy: { '/api': 'http://localhost:4000' } } }
  withoutViteProxy().configResolved(dropped)
  assert.equal(dropped.server.proxy, undefined, 'no attestation removes the whole proxy')
  const rechecked = { server: { proxy: { '/api': 'https://staging.example.com' } } }
  withoutViteProxy(['/api']).configResolved(rechecked)
  assert.equal(rechecked.server.proxy, undefined, 'withoutViteProxy re-checks loopback targets before keeping any entry')
  const remoteRegex = await mkdtemp(join(tmpdir(), 'proxy-regex-'))
  t.after(() => rm(remoteRegex, { recursive: true, force: true }))
  await writeFile(join(remoteRegex, '.proxyrc.json'), JSON.stringify({ '^/api/reports\\?export=.*': 'https://staging.example.com', '/api': 'http://localhost:4000' }))
  await assert.rejects(forwardedPaths(remoteRegex, { syntheticApi: ['/api'] }), /regex proxy rule/, 'non-loopback regex rules are refused when syntheticApi is set')
})

test('a Vite config whose plugin keeps a timer open is read promptly in a child, and a dynamic bypass still fails closed', async t => {
  const { app, put } = await project(t)
  await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(app, 'node_modules'), 'dir')
  await put(join(app, 'package.json'), { name: 'timer-app', private: true, type: 'module' })
  await put(join(app, 'vite.config.mjs'), `export default {
  plugins: [{ name: 'watcher', configResolved() { setInterval(() => {}, 1000) } }],
  server: { proxy: { '/api': { target: 'http://127.0.0.1:4000', bypass() {} }, '/local': 'http://localhost:4001' } },
}
`)
  const started = performance.now()
  const { rules } = await forwardedPaths(app)
  assert.ok(performance.now() - started < 5000, 'the plugin timer does not hold the read open')
  const byKey = Object.fromEntries(rules.map(rule => [rule.key, rule]))
  assert.deepEqual([byKey['/api'].source, byKey['/api'].loopback, byKey['/local'].loopback], ['vite server.proxy', false, true])
  await assert.rejects(forwardedPaths(app, { syntheticApi: ['/api'] }), /syntheticApi refused: \/api is forwarded by \/api \(vite server\.proxy\)/,
    'the bypass function is seen inside the child, so its loopback target is never trusted')
  assert.equal(forwardedRule((await forwardedPaths(app, { syntheticApi: ['/local'] })).rules, '/local/x', 'fetch'), undefined)
})

test('a hung Vite config times out cleanly, fails closed, and reports a timeout instead of a code proxy', async t => {
  const { app, put } = await project(t)
  await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(app, 'node_modules'), 'dir')
  await put(join(app, 'package.json'), { name: 'hung-app', private: true, type: 'module' })
  await put(join(app, 'vite.config.mjs'), 'export default async () => new Promise(done => setTimeout(done, 10000))\n')
  await assert.rejects(forwardedPaths(app, { viteTimeoutMs: 250 }),
    /Synthetic capture refused: vite\.config\.mjs could not be read in time \(timed out\)/)
})

test('sign-in reports each blocked call once and stops only for sign-in or session calls', () => {
  for (const path of ['/api/auth/login', '/api/auth/bootstrap', '/login', '/api/session', '/oauth/token', '/api/me', '/api/v1/sign-in', '/pair'])
    assert.equal(looksLikeAuthPath(path), true, path)
  for (const path of ['/api/telemetry', '/api/telemetry/session', '/api/analytics/user', '/api/user/preferences', '/api/bootstrap', '/analytics/collect', '/api/members', '/api/authors', '/api/users', '/tokenize'])
    assert.equal(looksLikeAuthPath(path), false, path)
  const lines = [], stops = []
  const reporter = signInBlockReporter({ log: line => lines.push(line), onAuthBlocked: entry => stops.push(entry.path) })
  reporter.report('POST', '/api/telemetry', 'vite server.proxy', '/api')
  reporter.report('POST', '/api/telemetry', 'vite server.proxy', '/api')
  assert.deepEqual(stops, [], 'telemetry does not stop sign-in')
  reporter.report('POST', '/api/auth/login', 'vite server.proxy', '/api')
  assert.deepEqual(stops, ['/api/auth/login'])
  assert.equal(lines.length, 2, 'each blocked path is printed once')
  assert.match(lines[0], /^Blocked POST \/api\/telemetry \(vite server\.proxy\)/)
  assert.equal(reporter.seen().length, 2)
})
