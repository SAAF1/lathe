import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { captureDataSettings, privateRepoState } from '../scripts/flow/repo-config.mjs'
import { observedFilePath, refuseServiceWorkerApp, stubFilePath } from '../scripts/flow/sandbox-guard.mjs'
import { admitRoutes, discover, parseAnswer, prune, pruneStubs, resourceOf, runClaude, selectSources, skippedSource } from '../scripts/flow/sandbox-synthesize.mjs'

// Common seed, test, snapshot and env file names: each would score as API code, and none may be sent.
const DATA_FILES = { 'db/seeders/x.ts': 'CANARY_SEEDERS_7', 'prisma/seeders/y.ts': 'CANARY_PRISMA_8', 'test-utils/a.ts': 'CANARY_TESTUTILS_9',
  'testing/b.ts': 'CANARY_TESTING_10', '__snapshots__/c.snap': 'CANARY_SNAP_11', '__snapshots__/d.ts': 'CANARY_SNAPTS_12', 'env.local.js': 'CANARY_ENVLOCAL_13' }

async function repo(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-sandbox-synth-')))
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  t.after(async () => {
    if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  const app = join(root, 'app')
  const write = async (path, text) => {
    await mkdir(join(app, path, '..'), { recursive: true })
    await writeFile(join(app, path), text)
  }
  await mkdir(join(app, '.git'), { recursive: true })
  await write('package.json', '{"name":"unseen","private":true}')
  await write('index.html', '<!doctype html>')
  await write('.proxyrc.json', JSON.stringify({ '/api': { target: 'http://127.0.0.1:9' }, '/graphql': { target: 'http://127.0.0.1:9' } }))
  await write('.env', 'CANARY_ENV_1=secret')
  await write('src/seed.js', 'export default "CANARY_SEED_2"')
  await write('src/__tests__/orders.test.js', 'fetch("/api/v1/orders") // CANARY_TEST_3')
  await write('fixtures/orders.json', '{"note":"CANARY_FIXTURE_4"}')
  await write('src/orders.spec.js', 'fetch("/api/v1/orders") // CANARY_SPEC_5')
  await write('src/api/orders.js', '// CANARY_IMPORTED_6\nexport const list = () => fetch("/api/v1/orders")\nconst apiKey = "sk-live-0123456789abcdef"\n')
  await write('src/App.jsx', 'import { list } from "./api/orders.js"\nexport const App = () => list()\n')
  for (const [path, canary] of Object.entries(DATA_FILES)) await write(path, 'fetch("/api/v1/orders") // ' + canary)
  const setPrivate = async config => {
    await mkdir(privateRepoState(app), { recursive: true })
    await writeFile(join(privateRepoState(app), 'config.json'), JSON.stringify(config))
  }
  return { root, app, write, setPrivate }
}

test('resourceOf anchors on the forwarding prefix, an optional version and exactly one resource name', () => {
  assert.equal(resourceOf('/api/v1/me', ['/api']), '/api/v1/me')
  assert.equal(resourceOf('/api/v1/orders/7/confirm', ['/api']), '/api/v1/orders')
  assert.equal(resourceOf('/api/orders/7', ['/api']), '/api/orders')
  assert.equal(resourceOf('/graphql', ['/graphql']), '/graphql')
  assert.equal(resourceOf('/backend/api/v2/users/1', ['/backend/api']), '/backend/api/v2/users')
  assert.equal(resourceOf('/auth/login', []), '/auth/login')
  assert.equal(resourceOf('/api/v1/:resource', ['/api']), '/api/v1/:resource')
})

test('discovery admits only routes inside observed resources and observed GraphQL operations; prune keeps verified routes', () => {
  const observed = [{ method: 'GET', path: '/api/v1/me' }, { method: 'GET', path: '/api/v1/orders' },
    { method: 'POST', path: '/graphql', operationName: 'Projects' }]
  const reply = { json: { ok: true } }
  const candidate = { version: 1, collections: { orders: { seed: [] }, users: { seed: [] } }, routes: [
    { method: 'GET', path: '/api/v1/me', reply },
    { method: 'GET', path: '/api/v1/secret-billing', reply },
    { method: 'DELETE', path: '/api/v1/users/:id', collection: 'users', op: 'delete' },
    { method: 'GET', path: '/api/v1/:resource', reply },
    { method: 'GET', path: '/api/v1/orders', collection: 'orders', op: 'list' },
    { method: 'DELETE', path: '/api/v1/orders/:id', collection: 'orders', op: 'delete' },
    { method: 'POST', path: '/graphql', reply },
    { method: 'POST', path: '/graphql', operationName: 'DropDatabase', reply },
    { method: 'POST', path: '/graphql', operationName: 'Projects', reply },
    { method: 'POST', path: '/auth/login', reply },
  ] }
  // A catch-all GraphQL route is never admitted, even where no operation was observed on that path.
  assert.deepEqual(admitRoutes({ ...candidate, routes: [{ method: 'POST', path: '/graphql', reply }] }, [{ method: 'POST', path: '/graphql' }], ['/graphql']).routes, [])
  const parsed = parseAnswer('Sure: ' + JSON.stringify({ ...candidate, routes: [{ method: 'POST', path: '/graphql', reply }, { method: 'GET', path: '/api/v1/me', reply }] }))
  assert.deepEqual(parsed.stubs.routes.map(route => route.path), ['/api/v1/me'])
  assert.deepEqual(parsed.refused.map(route => route.path), ['/graphql'])
  const admitted = admitRoutes(candidate, observed, ['/api', '/graphql'])
  assert.deepEqual(admitted.routes.map(route => route.method + ' ' + route.path + (route.operationName ?? '')),
    ['GET /api/v1/me', 'GET /api/v1/orders', 'DELETE /api/v1/orders/:id', 'POST /graphqlProjects'])
  const pruned = pruneStubs(admitted, ['GET /api/v1/orders', 'POST /graphql #Projects'])
  assert.deepEqual(pruned.routes.map(route => route.path), ['/api/v1/orders', '/graphql'])
  assert.deepEqual(Object.keys(pruned.collections), ['orders'])
})

test('source selection sends imported API code but never env, seed, test, spec or fixture files', async t => {
  const { app } = await repo(t)
  const sources = await selectSources(app, [{ method: 'GET', path: '/api/v1/orders' }], ['/api'])
  const text = sources.map(file => file.text).join('\n')
  assert.deepEqual(sources.map(file => file.path).sort(), ['src/App.jsx', 'src/api/orders.js'])
  assert.match(text, /CANARY_IMPORTED_6/)
  for (const canary of ['CANARY_ENV_1', 'CANARY_SEED_2', 'CANARY_TEST_3', 'CANARY_FIXTURE_4', 'CANARY_SPEC_5', 'sk-live-0123456789abcdef', ...Object.values(DATA_FILES)])
    assert.doesNotMatch(text, new RegExp(canary))
  for (const path of Object.keys(DATA_FILES)) assert.ok(skippedSource(path), path)
  for (const path of ['src/api/orders.ts', 'src/environment.ts', 'src/testimonials/list.tsx']) assert.ok(!skippedSource(path), path)
})

test('runClaude sends the prompt over stdin with no tools', async t => {
  const { root } = await repo(t)
  const shim = join(root, 'claude-shim.mjs')
  const log = join(root, 'shim.json')
  await writeFile(shim, '#!/usr/bin/env node\nimport { writeFileSync } from "node:fs"\nlet input = ""\n' +
    'process.stdin.on("data", c => { input += c }).on("end", () => {\n' +
    '  writeFileSync(' + JSON.stringify(log) + ', JSON.stringify({ argv: process.argv.slice(2), input }))\n  process.stdout.write("{}")\n})\n')
  await chmod(shim, 0o755)
  const previous = process.env.INSPECTOR_CLI_BIN
  process.env.INSPECTOR_CLI_BIN = shim
  t.after(() => { if (previous === undefined) delete process.env.INSPECTOR_CLI_BIN; else process.env.INSPECTOR_CLI_BIN = previous })
  const prompt = 'PROMPT-CANARY ' + 'x'.repeat(200_000)
  assert.equal(await runClaude(prompt), '{}')
  const call = JSON.parse(await readFile(log, 'utf8'))
  assert.equal(call.input, prompt)
  assert.ok(!call.argv.join(' ').includes('PROMPT-CANARY'))
  assert.deepEqual(call.argv.slice(call.argv.indexOf('--tools'), call.argv.indexOf('--tools') + 2), ['--tools', ''])
  assert.ok(call.argv.includes('-p'))
})

test('discover writes anchored stubs, prune keeps verified routes, and INSPECTOR_NO_AI=1 reuses them with no AI call', async t => {
  const { app, setPrivate } = await repo(t)
  await setPrivate({ sandbox: 'declarative' })
  await writeFile(observedFilePath(app), JSON.stringify({ unstubbed: [{ method: 'GET', path: '/api/v1/orders', count: 1 }], matched: [] }))
  const calls = []
  const answer = { version: 1, collections: { orders: { seed: [{ id: 1, item: 'Fake' }] } }, routes: [
    { method: 'GET', path: '/api/v1/orders', collection: 'orders', op: 'list', wrap: ['orders'] },
    { method: 'POST', path: '/api/v1/orders', collection: 'orders', op: 'create', fields: ['item'] },
    { method: 'GET', path: '/api/v1/secret-billing', reply: { json: { card: 'fake' } } },
  ] }
  const result = await discover(app, { noAi: false, ask: async prompt => { calls.push(prompt); return 'Here you go:\n' + JSON.stringify(answer) } })
  assert.equal(calls.length, 1)
  assert.deepEqual(result.dropped, ['GET /api/v1/secret-billing'])
  assert.match(calls[0], /CANARY_IMPORTED_6/)
  assert.doesNotMatch(calls[0], /CANARY_ENV_1|CANARY_SEED_2|CANARY_TEST_3|CANARY_FIXTURE_4/)
  await writeFile(observedFilePath(app), JSON.stringify({ unstubbed: [], matched: ['GET /api/v1/orders'] }))
  const pruned = await prune(app)
  assert.deepEqual(pruned.removed, ['POST /api/v1/orders'])
  const saved = await readFile(stubFilePath(app), 'utf8')
  assert.deepEqual(JSON.parse(saved).routes.map(route => route.method + ' ' + route.path), ['GET /api/v1/orders'])
  const cached = await discover(app, { noAi: true, ask: async () => { calls.push('unexpected'); return '{}' } })
  assert.equal(cached.cached, true)
  assert.equal(calls.length, 1)
  assert.equal(await readFile(stubFilePath(app), 'utf8'), saved)
})

test('sandbox is a private local setting: a committed opt-in is refused', async t => {
  const { app, write } = await repo(t)
  await write('inspector.config.json', JSON.stringify({ sandbox: 'declarative' }))
  await assert.rejects(captureDataSettings(app), /sandbox are private settings/)
})

test('sandbox mode refuses an app that serves its own MSW service worker', async t => {
  const server = createServer((request, response) => {
    if (request.url === '/mockServiceWorker.js') response.writeHead(200, { 'content-type': 'text/javascript' }).end('self.addEventListener("fetch", () => {})')
    else response.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  await assert.rejects(refuseServiceWorkerApp('http://127.0.0.1:' + server.address().port), error => error.code === 'SANDBOX_SERVICE_WORKER')
})
