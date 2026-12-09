// A disposable mock-first app. Its worker imitates MSW: listed handlers answer in
// the worker; strict mode fails every other request (onUnhandledRequest: 'error'
// plus a catch-all), lenient mode lets it through to the dev server, which
// forwards /api and /graphql to a backend like a dev proxy.
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

const worker = `
const strict = self.location.search.includes('strict')
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
const json = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
self.addEventListener('fetch', event => {
  const { request } = event
  const url = new URL(request.url)
  if (url.origin !== self.location.origin || request.mode === 'navigate' || ['/app.js', '/seen'].includes(url.pathname)) return
  const empty = url.searchParams.get('scenario') === 'empty'
  const handlers = {
    'GET /api/me': () => json({ data: [{ id: 'u1', name: 'Ada' }] }),
    'GET /api/notifications': () => json({ items: [{ id: 1 }], total: 1 }),
    'GET /api/items': () => json(empty ? { items: [], total: 0, page: 1, hasNextPage: false }
      : { items: [{ id: 1, name: 'Alpha' }, { id: 2, name: 'Beta' }], total: 12, page: 1, hasNextPage: true }),
    'POST /api/items': () => json({ id: 3 }),
    'POST /graphql': () => json({ data: { items: { edges: [{ node: { id: 1, name: 'Alpha' } }], pageInfo: { hasNextPage: true, endCursor: 'c1' }, totalCount: 7 } } }),
  }
  const handler = handlers[request.method + ' ' + url.pathname]
  if (handler) return event.respondWith(handler())
  event.respondWith(strict ? Response.error() : fetch(request))
})`

const client = `
const strict = document.documentElement.dataset.strict === '1'
if (strict) {
  // A mock-only fetch shim: anything but the mocked API is refused.
  const original = window.fetch
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href)
    return /^\\/(?:api\\/|graphql)/.test(url.pathname) ? original(input, init) : Promise.reject(new TypeError('Mock-only fetch shim blocked ' + url.pathname))
  }
}
const path = location.pathname
const heading = document.querySelector('h1')
const content = document.querySelector('#content')
const cookie = name => decodeURIComponent((document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)')) || [])[1] || '')
const getJson = async (address, init) => {
  const response = await fetch(address, init)
  if (!response.ok) throw Error('HTTP ' + response.status)
  return response.json()
}
async function retrying(load) {
  for (let attempt = 0; ; attempt++) {
    try { return await load() } catch (error) {
      if (attempt === 2) throw error
      await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt))
    }
  }
}
function listView(items, total, hasNextPage) {
  if (!items.length && total === 0 && !hasNextPage) { heading.textContent = 'No items yet'; content.textContent = 'Create your first item.'; return }
  content.replaceChildren(...items.map(name => Object.assign(document.createElement('p'), { textContent: name })),
    Object.assign(document.createElement('p'), { textContent: total + ' total' }))
  if (hasNextPage) content.append(Object.assign(document.createElement('a'), { href: '#', textContent: 'Next page' }))
}
async function render() {
  if (path === '/' || path === '/about') {
    const added = cookie('added')
    content.textContent = 'Loaded with ' + (added || 'nothing') + ' added'
    new Image().src = '/seen?route=' + encodeURIComponent(path) + '&added=' + encodeURIComponent(added)
    const dialog = document.querySelector('[role=dialog]')
    document.querySelector('#add').onclick = async () => {
      await fetch('/api/items', { method: 'POST', body: '{}' })
      document.cookie = 'added=' + encodeURIComponent(path) + '; path=/'
      dialog.hidden = false
    }
    if (path === '/about') {
      fetch('/api/unmocked').catch(() => {})
      fetch('/api/unmocked-write', { method: 'POST', body: '{}' }).catch(() => {})
    }
    return
  }
  if (path === '/items' || path === '/graph') {
    const me = await getJson('/api/me').catch(() => null)
    if (!me?.data?.[0]?.name) return location.replace('/login')
    document.querySelector('#user').textContent = me.data[0].name
    getJson('/api/notifications').then(list => { document.querySelector('#bell').textContent = list.total + ' new' }, () => {})
    try {
      if (path === '/items') {
        const scenario = localStorage.getItem('mock-scenario')
        const list = await retrying(() => getJson('/api/items?page=1' + (scenario ? '&scenario=' + scenario : '')))
        listView(list.items.map(item => item.name), list.total, list.hasNextPage)
      } else {
        const body = JSON.stringify({ operationName: 'Items', query: 'query Items { items { edges { node { id name } } pageInfo { hasNextPage } totalCount } }' })
        const { data } = await retrying(() => getJson('/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body }))
        listView(data.items.edges.map(edge => edge.node.name), data.items.totalCount, data.items.pageInfo.hasNextPage)
      }
    } catch { heading.textContent = 'Could not load items'; content.textContent = 'Try again later.' }
  }
}
navigator.serviceWorker.register('/mockServiceWorker.js' + (strict ? '?strict=1' : '')).then(async () => {
  await navigator.serviceWorker.ready
  if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }))
  await render()
  document.body.dataset.ready = 'yes'
})`

const titles = { '/': 'Home', '/about': 'About', '/items': 'Items', '/graph': 'Graph items', '/login': 'Sign in' }

export function createMswApp({ strict = false, backend = null } = {}) {
  const seen = []
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost')
    if (url.pathname === '/mockServiceWorker.js') return response.writeHead(200, { 'content-type': 'text/javascript' }).end(worker)
    if (url.pathname === '/app.js') return response.writeHead(200, { 'content-type': 'text/javascript' }).end(client)
    if (url.pathname === '/seen') {
      seen.push(Object.fromEntries(url.searchParams))
      return response.writeHead(204).end()
    }
    if (/^\/(?:api\/|graphql)/.test(url.pathname)) {
      if (!backend) return response.writeHead(502).end()
      const forwarded = await fetch(backend + request.url, { method: request.method }).catch(() => null)
      return forwarded ? response.writeHead(forwarded.status, { 'content-type': 'application/json' }).end(await forwarded.text()) : response.writeHead(502).end()
    }
    const title = titles[url.pathname]
    if (!title) return response.writeHead(404).end()
    const adds = ['/', '/about'].includes(url.pathname)
    response.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><html data-strict="${strict ? 1 : 0}"><head><title>${title}</title></head>
      <body><header><span id="user"></span> <span id="bell"></span></header><main><h1 data-inspector-target="title" style="font-size:20px">${title}</h1>
      <div id="content">Loading…</div>${adds ? '<button id="add">Add item</button><div role="dialog" aria-label="New item" hidden><p>Item added</p></div>' : ''}
      </main><script src="/app.js"></script></body></html>`)
  })
  return { server, seen }
}

// npm run open starts this file as the strict app.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  createMswApp({ strict: true }).server.listen(Number(process.env.PORT), '127.0.0.1')
}
