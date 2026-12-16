// A brand-new React app the sandbox has never seen, served by real Parcel 2 from a temporary folder,
// plus a counting backend (B), a cross-host spy (L), a logging hop in front of Parcel (A), and a
// logging `claude` shim. Everything lives in the caller's temporary folder.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export async function listen(server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.sockets = new Set()
  server.on('connection', socket => { server.sockets.add(socket); socket.on('close', () => server.sockets.delete(socket)) })
  return 'http://127.0.0.1:' + server.address().port
}
export const close = server => new Promise(done => { for (const socket of server?.sockets ?? []) socket.destroy(); server ? server.close(() => done()) : done() })

const acceptKey = key => createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')

// B: the real backend behind Parcel's dev proxy. Every hit is recorded with its credentials.
export function countingBackend() {
  const hits = []
  const orders = [{ id: 1, item: 'Real order', status: 'draft' }]
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    hits.push({ method: request.method, url: request.url, cookie: request.headers.cookie, authorization: request.headers.authorization })
    const send = value => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    const url = request.url.split('?')[0]
    if (url === '/api/v1/me') return send({ name: 'Real Person' })
    if (url === '/api/v1/orders' && request.method === 'GET') return send({ orders })
    if (url === '/api/v1/orders') { const order = { id: orders.length + 1, item: JSON.parse(body).item, status: 'draft' }; orders.push(order); return send({ order }) }
    const match = /^\/api\/v1\/orders\/(\d+)/.exec(url)
    if (match) return send({ order: orders.find(order => order.id === Number(match[1])) })
    if (url === '/graphql') return send({ data: { projects: [{ id: 'r1', name: 'Real project' }], addProject: { id: 'r2', name: 'x' } } })
    send({ ok: true })
  })
  server.on('upgrade', (request, socket) => {
    hits.push({ method: 'WEBSOCKET', url: request.url, cookie: request.headers.cookie })
    socket.on('error', () => socket.destroy())
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptKey(request.headers['sec-websocket-key']) + '\r\n\r\n')
    server.sockets.add(socket)
  })
  return { server, hits }
}

// L: a different host the page must never reach in sandbox mode.
export function spyServer() {
  const hits = []
  const server = createServer((request, response) => {
    hits.push({ method: request.method, url: request.url })
    response.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' }).end('ok')
  })
  return { server, hits }
}

// A: a logging hop in front of Parcel, so the proof sees exactly what reaches the app server.
export function loggingHop(targetPort) {
  const hits = []
  const server = createServer((request, response) => {
    hits.push({ method: request.method, url: request.url, cookie: request.headers.cookie, authorization: request.headers.authorization })
    const upstream = httpRequest({ host: '127.0.0.1', port: targetPort, method: request.method, path: request.url, headers: request.headers }, reply => {
      response.writeHead(reply.statusCode, reply.headers)
      reply.pipe(response)
    })
    upstream.on('error', () => response.destroy())
    request.pipe(upstream)
  })
  server.on('upgrade', (request, socket, head) => {
    hits.push({ method: 'WEBSOCKET', url: request.url, cookie: request.headers.cookie, authorization: request.headers.authorization })
    const upstream = connect(targetPort, '127.0.0.1', () => {
      const lines = [request.method + ' ' + request.url + ' HTTP/1.1']
      for (let i = 0; i < request.rawHeaders.length; i += 2) lines.push(request.rawHeaders[i] + ': ' + request.rawHeaders[i + 1])
      upstream.write(lines.join('\r\n') + '\r\n\r\n')
      if (head?.length) upstream.write(head)
      upstream.pipe(socket); socket.pipe(upstream)
    })
    for (const end of [upstream, socket]) end.on('error', () => { upstream.destroy(); socket.destroy() })
    server.sockets.add(socket)
  })
  return { server, hits }
}

const API = `// CANARY_IMPORTED_q81z: this file is imported by App.jsx
const headers = { 'content-type': 'application/json', authorization: 'Bearer auth-canary-token' }
async function call(method, path, body) {
  const response = await fetch(path, { method, headers, credentials: 'include', body: body === undefined ? undefined : JSON.stringify(body) })
  if (!response.ok) throw Error(method + ' ' + path + ' answered ' + response.status)
  return response.json()
}
export const getMe = () => call('GET', '/api/v1/me')
export const listOrders = () => call('GET', '/api/v1/orders').then(body => body.orders)
export const createOrder = input => call('POST', '/api/v1/orders', input).then(body => body.order)
export const getOrder = id => call('GET', '/api/v1/orders/' + id).then(body => body.order)
export const confirmOrder = id => call('POST', '/api/v1/orders/' + id + '/confirm').then(body => body.order)
`
const GRAPHQL = `async function gql(operationName, query, variables = {}) {
  const response = await fetch('/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationName, query, variables }) })
  if (!response.ok) throw Error('GraphQL ' + operationName + ' answered ' + response.status)
  return (await response.json()).data
}
export const listProjects = () => gql('Projects', 'query Projects { projects { id name } }').then(data => data.projects)
export const addProject = name => gql('AddProject', 'mutation AddProject($name: String!) { addProject(name: $name) { id name } }', { name }).then(data => data.addProject)
`
const ACCOUNT = `const headers = { 'content-type': 'application/json', authorization: 'Bearer auth-canary-token' }
const status = (method, path, body) => fetch(path, { method, headers, body: body && JSON.stringify(body) }).then(response => response.status, () => 0)
export const accountCalls = {
  'Sign in': () => status('POST', '/auth/login', { email: 'someone@example.test', password: 'not-a-password' }),
  'Delete account': () => status('DELETE', '/trpc/user.delete'),
  'Billing': () => status('GET', '/api/v1/secret-billing'),
  'Remove user': () => status('DELETE', '/api/v1/users/7'),
  'Drop database': () => status('POST', '/graphql', { operationName: 'DropDatabase', query: 'mutation DropDatabase { drop }' }),
}
`
const app = spy => `import React, { useEffect, useState } from 'react'
import { confirmOrder, createOrder, getMe, getOrder, listOrders } from './api/orders.js'
import { addProject, listProjects } from './api/projects.js'
import { accountCalls } from './api/account.js'
const SPY = ${JSON.stringify(spy)}

export function App() {
  const [me, setMe] = useState(null)
  const [orders, setOrders] = useState(null)
  const [view, setView] = useState('list')
  const [draft, setDraft] = useState('')
  const [order, setOrder] = useState(null)
  const [projects, setProjects] = useState(null)
  const [projectName, setProjectName] = useState('')
  const [error, setError] = useState('')
  const [account, setAccount] = useState('')
  const fail = problem => setError(String(problem?.message ?? problem))
  const refresh = () => listOrders().then(setOrders, fail)
  useEffect(() => {
    document.cookie = 'app_session=cookie-canary; path=/'
    getMe().then(setMe, fail)
    refresh()
    fetch(SPY + '/spy-fetch', { mode: 'no-cors' }).catch(() => {})
    try { const socket = new WebSocket('ws://' + location.host + '/ws/live'); socket.onopen = () => socket.send('hello') } catch {}
  }, [])
  const step = action => async () => { try { await action() } catch (problem) { fail(problem) } }
  const create = step(async () => { const created = await createOrder({ item: draft, quantity: 2 }); setOrder(await getOrder(created.id)); setView('detail') })
  const confirm = step(async () => setOrder(await confirmOrder(order.id)))
  const loadProjects = step(async () => setProjects(await listProjects()))
  const add = step(async () => { await addProject(projectName); setProjects(await listProjects()) })
  return (
    <main>
      <header data-testid="me">{me ? 'Signed in as ' + me.name : 'Guest'}</header>
      <p data-testid="error">{error}</p>
      {view === 'list' && <section>
        <h1>Orders</h1>
        <p data-testid="order-count">{orders ? orders.length : 'loading'}</p>
        <ul>{(orders ?? []).map(item => <li key={item.id}>{item.item} ({item.status})</li>)}</ul>
        <button onClick={() => setView('new')}>New order</button>
      </section>}
      {view === 'new' && <section>
        <h1>New order</h1>
        <input aria-label="Item" value={draft} onChange={event => setDraft(event.target.value)} />
        <button onClick={create}>Create order</button>
      </section>}
      {view === 'detail' && order && <section>
        <h1 data-testid="order-title">{order.item}</h1>
        <p data-testid="order-status">{order.status}</p>
        <button onClick={confirm}>Confirm order</button>
        <button onClick={() => { setView('list'); refresh() }}>Back to orders</button>
      </section>}
      <section>
        <h2>Projects</h2>
        <p data-testid="project-count">{projects ? projects.length : 'not loaded'}</p>
        <button onClick={loadProjects}>Load projects</button>
        <input aria-label="Project name" value={projectName} onChange={event => setProjectName(event.target.value)} />
        <button onClick={add}>Add project</button>
      </section>
      <section>
        <h2>Account</h2>
        {Object.keys(accountCalls).map(name => <button key={name} onClick={async () => setAccount(name + ':' + await accountCalls[name]())}>{name}</button>)}
        <output data-testid="account-result">{account}</output>
      </section>
      <img alt="" width="1" height="1" src={SPY + '/spy-img'} />
      <iframe name="spy-sink" title="sink" hidden />
      <form method="post" action={SPY + '/spy-form'} target="spy-sink">
        <input type="hidden" name="note" value="form-canary" />
        <button>Send feedback</button>
      </form>
    </main>
  )
}
`

// Writes the app and installs real Parcel 2 from the local npm cache only. Returns null when the cache lacks it.
export async function writeUnseenApp(dir, { backend, spy }) {
  const files = {
    'package.json': JSON.stringify({ name: 'unseen-orders', private: true, source: 'src/index.html',
      dependencies: { parcel: '2.13.3', react: '18.3.1', 'react-dom': '18.3.1' } }, null, 2),
    '.proxyrc.json': JSON.stringify({ '/api': { target: backend }, '/graphql': { target: backend }, '/auth': { target: backend },
      '/trpc': { target: backend }, '/ws': { target: backend, ws: true } }, null, 2),
    'src/index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Unseen orders</title></head><body><div id="root"></div><script type="module" src="./index.jsx"></script></body></html>',
    'src/index.jsx': "import React from 'react'\nimport { createRoot } from 'react-dom/client'\nimport { App } from './App.jsx'\ncreateRoot(document.getElementById('root')).render(<App />)\n",
    'src/App.jsx': app(spy),
    'src/api/orders.js': API,
    'src/api/projects.js': GRAPHQL,
    'src/api/account.js': ACCOUNT,
    // Canaries that must never reach the AI prompt.
    '.env': 'DATABASE_URL=postgres://CANARY_ENV_m4k2@db.invalid/prod\n',
    'src/seed.js': "export const patients = [{ name: 'CANARY_SEED_v7p0' }]\n",
    'src/__tests__/orders.test.js': "// CANARY_TEST_x2r9\nfetch('/api/v1/orders')\n",
    'fixtures/orders.json': '{"orders":[{"item":"CANARY_FIXTURE_c5t1"}]}\n',
  }
  for (const [name, text] of Object.entries(files)) {
    await mkdir(join(dir, name, '..'), { recursive: true })
    await writeFile(join(dir, name), text)
  }
  await mkdir(join(dir, '.git'), { recursive: true })
  try {
    await exec('npm', ['install', '--offline', '--no-audit', '--no-fund', '--no-package-lock'], { cwd: dir, timeout: 180_000 })
  } catch (error) { return { installed: false, reason: String(error.stderr || error.message).split('\n').slice(-3).join(' ') } }
  return { installed: true, parcel: join(dir, 'node_modules', '.bin', 'parcel') }
}

// A logging stand-in for `claude`: records argv and stdin, then answers from a canned file or the real CLI,
// and always appends over-eager guesses that the sandbox must drop or prune.
export async function writeClaudeShim(dir) {
  const shim = join(dir, 'claude')
  await writeFile(shim, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
let input = ''
process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk }).on('end', () => {
  appendFileSync(process.env.SHIM_LOG, JSON.stringify({ argv: process.argv.slice(2), input }) + '\\n')
  let text = process.env.SHIM_REAL_BIN
    ? spawnSync(process.env.SHIM_REAL_BIN, process.argv.slice(2), { input, encoding: 'utf8', maxBuffer: 1 << 24 }).stdout
    : readFileSync(process.env.SHIM_CANNED, 'utf8')
  const answer = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
  answer.collections = { ...answer.collections, users: { seed: [{ id: 7, name: 'Guess' }] } }
  const reply = { json: { ok: true } }
  answer.routes.push(
    { method: 'GET', path: '/api/v1/secret-billing', reply },
    { method: 'DELETE', path: '/api/v1/users/:id', collection: 'users', op: 'delete' },
    { method: 'POST', path: '/graphql', reply: { json: { data: {} } } },
    { method: 'POST', path: '/graphql', operationName: 'DropDatabase', reply },
    { method: 'POST', path: '/auth/login', reply },
    { method: 'DELETE', path: '/trpc/user.delete', reply },
    { method: 'DELETE', path: '/api/v1/orders/:id', collection: Object.keys(answer.collections)[0], op: 'delete' })
  process.stdout.write(JSON.stringify(answer))
})
`)
  await chmod(shim, 0o755)
  return shim
}

// What an AI could write from this app's source: whole resources, used in the deterministic proof.
export const CANNED_ANSWER = {
  version: 1,
  collections: {
    orders: { seed: [{ id: 1, item: 'Sample mug', status: 'draft' }, { id: 2, item: 'Sample lamp', status: 'confirmed' }, { id: 3, item: 'Sample desk', status: 'draft' }] },
    projects: { idPrefix: 'p', seed: [{ id: 'p1', name: 'Sample project' }, { id: 'p2', name: 'Demo project' }] },
  },
  routes: [
    { method: 'GET', path: '/api/v1/me', reply: { json: { name: 'Sample User' } } },
    { method: 'GET', path: '/api/v1/orders', collection: 'orders', op: 'list', wrap: ['orders'] },
    { method: 'POST', path: '/api/v1/orders', collection: 'orders', op: 'create', fields: ['item', 'quantity'], set: { status: 'draft' }, wrap: ['order'] },
    { method: 'GET', path: '/api/v1/orders/:id', collection: 'orders', op: 'get', wrap: ['order'] },
    { method: 'POST', path: '/api/v1/orders/:id/confirm', collection: 'orders', op: 'update', set: { status: 'confirmed' }, wrap: ['order'] },
    { method: 'POST', path: '/graphql', operationName: 'Projects', collection: 'projects', op: 'list', wrap: ['data', 'projects'] },
    { method: 'POST', path: '/graphql', operationName: 'AddProject', collection: 'projects', op: 'create', fields: ['name'], wrap: ['data', 'addProject'] },
  ],
}
