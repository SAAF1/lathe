import assert from 'node:assert/strict'
import test from 'node:test'
import { createSandbox, MAX_SESSIONS, routeKey, validateStubs } from '../scripts/flow/sandbox-stubs.mjs'

const base = () => ({
  version: 1,
  collections: { orders: { seed: [{ id: 1, item: 'Fake lamp', status: 'draft' }, { id: 2, item: 'Fake desk', status: 'draft' }] },
    projects: { idPrefix: 'p', seed: [{ id: 'p1', name: 'Sample' }] } },
  routes: [
    { method: 'GET', path: '/api/v1/me', reply: { json: { name: 'Sample User' } } },
    { method: 'GET', path: '/api/v1/orders', collection: 'orders', op: 'list', wrap: ['orders'] },
    { method: 'POST', path: '/api/v1/orders', collection: 'orders', op: 'create', fields: ['item'], set: { status: 'draft' }, wrap: ['order'] },
    { method: 'GET', path: '/api/v1/orders/:id', collection: 'orders', op: 'get', wrap: ['order'] },
    { method: 'POST', path: '/api/v1/orders/:id/confirm', collection: 'orders', op: 'update', set: { status: 'confirmed' }, wrap: ['order'] },
    { method: 'DELETE', path: '/api/v1/orders/:id', collection: 'orders', op: 'delete' },
    { method: 'POST', path: '/api/v1/echo', reply: { json: { ok: true } }, echo: ['note'] },
    { method: 'POST', path: '/graphql', operationName: 'Projects', collection: 'projects', op: 'list', wrap: ['data', 'projects'] },
    { method: 'POST', path: '/graphql', operationName: 'AddProject', collection: 'projects', op: 'create', fields: ['name'], wrap: ['data', 'addProject'] },
  ],
})
const stubs = () => validateStubs(JSON.stringify(base()))
const gql = (operationName, variables = {}) => JSON.stringify({ operationName, query: 'query', variables })

test('collection operators keep per-session records with deterministic IDs', () => {
  const sandbox = createSandbox(stubs())
  const a = 'session-a'
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/orders', session: a }).json.orders.length, 2)
  const created = sandbox.answer({ method: 'POST', pathname: '/api/v1/orders', session: a, body: JSON.stringify({ item: 'Fake chair', status: 'shipped', admin: true }) })
  assert.equal(created.status, 201)
  assert.deepEqual(created.json, { order: { status: 'draft', item: 'Fake chair', id: 3 } })
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/orders/3', session: a }).json.order.item, 'Fake chair')
  assert.equal(sandbox.answer({ method: 'POST', pathname: '/api/v1/orders/3/confirm', session: a }).json.order.status, 'confirmed')
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/orders', session: a }).json.orders.length, 3)
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/orders', session: 'session-b' }).json.orders.length, 2)
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/orders/99', session: a }).status, 404)
  assert.equal(sandbox.answer({ method: 'DELETE', pathname: '/api/v1/orders/3', session: a }).status, 200)
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/orders', session: a }).json.orders.length, 2)
  assert.deepEqual(sandbox.answer({ method: 'POST', pathname: '/api/v1/echo', session: a, body: '{"note":"hi","other":1}' }).json, { ok: true, note: 'hi' })
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/unknown', session: a }), null)
})

test('GraphQL routes match POST bodies by operationName only', () => {
  const sandbox = createSandbox(stubs())
  assert.deepEqual(sandbox.answer({ method: 'POST', pathname: '/graphql', session: 's', body: gql('Projects') }).json, { data: { projects: [{ id: 'p1', name: 'Sample' }] } })
  assert.deepEqual(sandbox.answer({ method: 'POST', pathname: '/graphql', session: 's', body: gql('AddProject', { name: 'Second' }) }).json,
    { data: { addProject: { name: 'Second', id: 'p2' } } })
  assert.equal(sandbox.answer({ method: 'POST', pathname: '/graphql', session: 's', body: gql('Projects') }).json.data.projects.length, 2)
  assert.equal(sandbox.answer({ method: 'POST', pathname: '/graphql', session: 's', body: gql('DropDatabase') }), null)
  assert.equal(sandbox.answer({ method: 'POST', pathname: '/graphql', session: 's', body: 'not json' }), null)
  assert.deepEqual(sandbox.matched(), ['POST /graphql #AddProject', 'POST /graphql #Projects'])
})

test('untagged writes are refused and never touch any store; untagged reads see seeds only', () => {
  const sandbox = createSandbox(stubs())
  const refused = sandbox.answer({ method: 'POST', pathname: '/api/v1/orders', body: '{"item":"x"}' })
  assert.equal(refused.status, 403)
  assert.equal(refused.refused, 'untagged-write')
  assert.equal(sandbox.answer({ method: 'DELETE', pathname: '/api/v1/orders/1' }).status, 403)
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/orders' }).json.orders.length, 2)
  assert.equal(sandbox.sessionCount(), 0)
})

test('sessions are evicted least-recently-used, so an active frame keeps its records past the cap', () => {
  const sandbox = createSandbox(stubs())
  sandbox.answer({ method: 'POST', pathname: '/api/v1/orders', session: 'active', body: '{"item":"Kept"}' })
  sandbox.answer({ method: 'POST', pathname: '/api/v1/orders', session: 'idle', body: '{"item":"Dropped"}' })
  for (let i = 0; i < MAX_SESSIONS + 5; i++) {
    sandbox.answer({ method: 'GET', pathname: '/api/v1/orders', session: 'other-' + i })
    if (i % 10 === 0) sandbox.answer({ method: 'GET', pathname: '/api/v1/me', session: 'active' })
  }
  assert.equal(sandbox.sessionCount(), MAX_SESSIONS)
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/orders', session: 'active' }).json.orders.length, 3)
  assert.equal(sandbox.hasSession('idle'), false)
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/orders', session: 'idle' }).json.orders.length, 2)
})

test('hostile stub files are refused before anything runs', () => {
  const withRoute = route => ({ ...base(), routes: [route] })
  const hostile = {
    'proto key': '{"version":1,"routes":[{"method":"GET","path":"/api/x","reply":{"json":{"__proto__":{"admin":true}}}}]}',
    'constructor key': withRoute({ method: 'GET', path: '/api/x', reply: { json: { constructor: { prototype: 1 } } } }),
    'prototype field': withRoute({ method: 'POST', path: '/api/x', collection: 'orders', op: 'create', fields: ['prototype'] }),
    'traversal': withRoute({ method: 'GET', path: '/api/../etc/passwd', reply: { json: 1 } }),
    'regex path': withRoute({ method: 'GET', path: '/api/(.*)', reply: { json: 1 } }),
    'wildcard path': withRoute({ method: 'GET', path: '/api/*', reply: { json: 1 } }),
    'encoded path': withRoute({ method: 'GET', path: '/api/%2e%2e', reply: { json: 1 } }),
    'regex key': withRoute({ method: 'GET', path: '/api/x', pattern: '^/api', reply: { json: 1 } }),
    'script key': withRoute({ method: 'GET', path: '/api/x', reply: { json: 1 }, script: 'fetch("http://example.test")' }),
    'oversized reply': withRoute({ method: 'GET', path: '/api/x', reply: { json: 'x'.repeat(70 * 1024) } }),
    'set-cookie': withRoute({ method: 'GET', path: '/api/x', reply: { json: 1, headers: { 'Set-Cookie': 'sid=1' } } }),
    'html content type': withRoute({ method: 'GET', path: '/api/x', reply: { json: 1, headers: { 'content-type': 'text/html' } } }),
    'redirect status': withRoute({ method: 'GET', path: '/api/x', status: 302, reply: { json: 1 } }),
    'location header': withRoute({ method: 'GET', path: '/api/x', reply: { json: 1, headers: { location: 'http://example.test' } } }),
    'root path': withRoute({ method: 'GET', path: '/', reply: { json: 1 } }),
    'static asset': withRoute({ method: 'GET', path: '/app.js', reply: { json: 1 } }),
    'bundler path': withRoute({ method: 'GET', path: '/@vite/client', reply: { json: 1 } }),
    'inspector path': withRoute({ method: 'GET', path: '/__inspector-flow/proxy-api', reply: { json: 1 } }),
    'service worker': withRoute({ method: 'GET', path: '/mockServiceWorker.js', reply: { json: 1 } }),
    'operationName on GET': withRoute({ method: 'GET', path: '/graphql', operationName: 'Q', reply: { json: 1 } }),
    'catch-all GraphQL POST': withRoute({ method: 'POST', path: '/graphql', reply: { json: { data: {} } } }),
    'catch-all nested GraphQL': withRoute({ method: 'POST', path: '/api/v2/graphql', reply: { json: { data: {} } } }),
    'catch-all GraphQL GET': withRoute({ method: 'GET', path: '/graphql', reply: { json: { data: {} } } }),
    'empty operationName': withRoute({ method: 'POST', path: '/graphql', operationName: '', reply: { json: 1 } }),
    'unknown method': withRoute({ method: 'TRACE', path: '/api/x', reply: { json: 1 } }),
    'unknown top key': { ...base(), handler: 'x' },
    'unknown collection key': { ...base(), collections: { orders: { seed: [], load: 'http://x' } } },
    'reply and op': withRoute({ method: 'GET', path: '/api/x', reply: { json: 1 }, collection: 'orders', op: 'list' }),
    'missing id param': withRoute({ method: 'GET', path: '/api/orders', collection: 'orders', op: 'get' }),
    'not json': '{"version":1,',
  }
  for (const [name, file] of Object.entries(hostile)) {
    assert.throws(() => validateStubs(typeof file === 'string' ? file : JSON.stringify(file)), /Sandbox stub file refused/, name)
  }
  assert.ok(Object.keys(hostile).length >= 10)
})

test('route keys name the method, template and GraphQL operation', () => {
  assert.equal(routeKey({ method: 'POST', path: '/graphql', operationName: 'AddProject' }), 'POST /graphql #AddProject')
  assert.equal(routeKey({ method: 'GET', path: '/api/v1/orders/:id' }), 'GET /api/v1/orders/:id')
})

test('update keeps the record ID; an oversized create or update changes nothing and uses no ID', () => {
  const file = base()
  file.routes.push({ method: 'PATCH', path: '/api/v1/orders/:id', collection: 'orders', op: 'update', fields: ['id', 'item', 'note'], set: { id: 99 }, wrap: ['order'] })
  const sandbox = createSandbox(validateStubs(JSON.stringify(file)))
  const a = 'session-a'
  const patched = sandbox.answer({ method: 'PATCH', pathname: '/api/v1/orders/1', session: a, body: '{"id":"hijacked","item":"Renamed"}' })
  assert.deepEqual(patched.json.order, { id: 1, item: 'Renamed', status: 'draft' })
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/orders/1', session: a }).json.order.item, 'Renamed')
  assert.equal(sandbox.answer({ method: 'GET', pathname: '/api/v1/orders/hijacked', session: a }).status, 404)
  const huge = 'x'.repeat(70 * 1024)
  assert.equal(sandbox.answer({ method: 'POST', pathname: '/api/v1/orders', session: a, body: JSON.stringify({ item: huge }) }).status, 507)
  assert.equal(sandbox.answer({ method: 'PATCH', pathname: '/api/v1/orders/1', session: a, body: JSON.stringify({ note: huge }) }).status, 507)
  const orders = sandbox.answer({ method: 'GET', pathname: '/api/v1/orders', session: a }).json.orders
  assert.deepEqual(orders.map(order => order.id), [1, 2])
  assert.equal(orders[0].note, undefined)
  assert.equal(sandbox.answer({ method: 'POST', pathname: '/api/v1/orders', session: a, body: '{"item":"Small"}' }).json.order.id, 3)
})
