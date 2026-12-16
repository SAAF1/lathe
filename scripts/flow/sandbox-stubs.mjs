// Declarative fake backend for sandbox mode. A stub file is plain JSON with a fixed operator set:
// a static JSON reply, path templates (no regex), echoed input fields, and an in-memory collection
// (list | get | create | update | delete) with deterministic ID counters. POST routes can also match
// a GraphQL operationName. Nothing in a stub file is ever executed.
// Guardrail: see docs/decisions/sandbox-declarative.md

export const MAX_STUB_FILE = 1024 * 1024
export const MAX_REPLY = 64 * 1024
export const MAX_SESSIONS = 64
const MAX_ROUTES = 200
const MAX_COLLECTIONS = 50
const MAX_SEED = 500
const MAX_RECORDS = 1000
const READS = new Set(['GET', 'HEAD'])
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
const OPS = ['list', 'get', 'create', 'update', 'delete']
const FORBIDDEN = new Set(['__proto__', 'constructor', 'prototype'])
const TOP_KEYS = ['version', 'collections', 'routes']
const COLLECTION_KEYS = ['idField', 'idPrefix', 'seed']
const ROUTE_KEYS = ['method', 'path', 'operationName', 'status', 'reply', 'collection', 'op', 'fields', 'set', 'echo', 'wrap', 'idParam', 'input']
const REPLY_KEYS = ['json', 'headers']
const HEADER_ALLOW = new Set(['content-type', 'cache-control'])
const STATIC_FILE = /\.(?:m?js|cjs|jsx|tsx?|css|s[ac]ss|less|html?|map|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|wasm|webmanifest|txt|xml)$/i
const RESERVED = ['/__inspector-flow', '/node_modules', '/__parcel', '/__webpack', '/sockjs-node', '/mockServiceWorker.js']
const NAME = /^[A-Za-z_$][\w$-]{0,63}$/
const SEGMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]{0,127}$/
const OPERATION = /^[_A-Za-z][_0-9A-Za-z]{0,63}$/
const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json(?:\s*;\s*charset=utf-8)?$/i

// A route on a GraphQL endpoint must name its operation: a catch-all would answer every mutation.
export const isGraphqlPath = path => typeof path === 'string' && /(?:^|\/)graphql$/i.test(path)
export const isCatchAllGraphql = route => isGraphqlPath(route?.path) && !(typeof route.operationName === 'string' && route.operationName)

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = (where, message) => { throw Error('Sandbox stub file refused (' + where + '): ' + message) }
const keysOnly = (value, allowed, where) => {
  if (!object(value)) fail(where, 'expected an object')
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(where, 'unknown key "' + key + '"')
}
const names = (list, where) => {
  if (!Array.isArray(list) || list.length > 64 || list.some(item => typeof item !== 'string' || !NAME.test(item) || FORBIDDEN.has(item)))
    fail(where, 'expected an array of plain field names')
  return list
}

// __proto__, constructor and prototype never appear as a key anywhere, so no copy can touch a prototype.
function rejectForbiddenKeys(value, where) {
  if (Array.isArray(value)) value.forEach((item, index) => rejectForbiddenKeys(item, where + '[' + index + ']'))
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN.has(key)) fail(where, 'forbidden key "' + key + '"')
      rejectForbiddenKeys(item, where + '.' + key)
    }
  }
}

// /api/v1/orders/:id style templates only: literal segments or :params, no wildcards, regex or encoding.
export function parseTemplate(path, where = 'path') {
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 256) fail(where, 'expected a path starting with /')
  if (path === '/' || path.endsWith('/') || path.includes('//')) fail(where, 'stubs cannot target / or an empty segment')
  if (path.startsWith('/@') || RESERVED.some(prefix => path === prefix || path.startsWith(prefix + '/')))
    fail(where, 'stubs cannot target bundler, Inspector or service-worker paths')
  const segments = path.slice(1).split('/')
  const params = []
  for (const segment of segments) {
    if (segment === '..' || segment === '.') fail(where, 'path traversal is not allowed')
    if (segment.startsWith(':')) {
      const name = segment.slice(1)
      if (!NAME.test(name) || FORBIDDEN.has(name) || params.includes(name)) fail(where, 'bad path parameter ' + segment)
      params.push(name)
    } else if (!SEGMENT.test(segment)) fail(where, 'segment "' + segment + '" is not a plain literal (no regex, wildcards or encoding)')
  }
  if (STATIC_FILE.test(segments.at(-1))) fail(where, 'stubs cannot replace static assets')
  return { segments, params }
}

function validateReply(reply, where) {
  keysOnly(reply, REPLY_KEYS, where)
  if (reply.headers !== undefined) {
    if (!object(reply.headers)) fail(where, 'headers must be an object')
    for (const [name, value] of Object.entries(reply.headers)) {
      const lower = name.toLowerCase()
      if (lower === 'set-cookie') fail(where, 'Set-Cookie is never allowed')
      if (lower === 'location') fail(where, 'redirects are never allowed')
      if (!HEADER_ALLOW.has(lower) || typeof value !== 'string') fail(where, 'header "' + name + '" is not allowed')
      if (lower === 'content-type' && !JSON_TYPE.test(value.trim())) fail(where, 'only JSON content types are allowed')
    }
  }
  if (Buffer.byteLength(JSON.stringify(reply.json ?? null)) > MAX_REPLY) fail(where, 'reply body is larger than 64 KB')
}

function validateRoute(route, index, collections) {
  const where = 'routes[' + index + ']'
  keysOnly(route, ROUTE_KEYS, where)
  if (!METHODS.includes(route.method)) fail(where, 'method must be one of ' + METHODS.join(', '))
  const template = parseTemplate(route.path, where + '.path')
  if (route.operationName !== undefined && (route.method !== 'POST' || typeof route.operationName !== 'string' || !OPERATION.test(route.operationName)))
    fail(where, 'operationName must be a GraphQL name on a POST route')
  if (isCatchAllGraphql(route)) fail(where, 'a GraphQL route needs an operationName; a catch-all would answer every operation')
  if (route.status !== undefined && (!Number.isInteger(route.status) || route.status < 200 || route.status > 599 || (route.status >= 300 && route.status < 400)))
    fail(where, 'status must be 200-299 or 400-599 (no redirects)')
  if ((route.reply === undefined) === (route.op === undefined)) fail(where, 'use exactly one of reply or op')
  if (route.reply !== undefined) {
    validateReply(route.reply, where + '.reply')
    for (const key of ['collection', 'fields', 'set', 'wrap', 'idParam']) if (route[key] !== undefined) fail(where, key + ' needs an op')
  } else {
    if (!OPS.includes(route.op)) fail(where, 'op must be one of ' + OPS.join(', '))
    if (typeof route.collection !== 'string' || !Object.hasOwn(collections, route.collection)) fail(where, 'unknown collection')
    if (['get', 'update', 'delete'].includes(route.op)) {
      const idParam = route.idParam ?? 'id'
      if (typeof idParam !== 'string' || !NAME.test(idParam) || FORBIDDEN.has(idParam)) fail(where, 'bad idParam')
      if (route.operationName === undefined && !template.params.includes(idParam)) fail(where, 'the path needs :' + idParam)
    } else if (route.idParam !== undefined) fail(where, 'idParam needs get, update or delete')
  }
  if (route.fields !== undefined) names(route.fields, where + '.fields')
  if (route.echo !== undefined) names(route.echo, where + '.echo')
  if (route.wrap !== undefined && (names(route.wrap, where + '.wrap').length > 4)) fail(where, 'wrap is at most 4 keys deep')
  if (route.set !== undefined && (!object(route.set) || Buffer.byteLength(JSON.stringify(route.set)) > 8192)) fail(where, 'set must be a small object')
  if (route.input !== undefined && !['body', 'variables'].includes(route.input)) fail(where, 'input must be body or variables')
  return { ...route, template }
}

// Returns a frozen, validated copy or throws a message naming the first problem.
export function validateStubs(text) {
  if (typeof text !== 'string') text = JSON.stringify(text)
  if (Buffer.byteLength(text) > MAX_STUB_FILE) fail('file', 'larger than 1 MB')
  let file
  try { file = JSON.parse(text) } catch { fail('file', 'not valid JSON') }
  rejectForbiddenKeys(file, 'file')
  keysOnly(file, TOP_KEYS, 'file')
  if (file.version !== 1) fail('file', 'version must be 1')
  const collections = file.collections ?? {}
  if (!object(collections) || Object.keys(collections).length > MAX_COLLECTIONS) fail('collections', 'expected at most 50 collections')
  for (const [name, collection] of Object.entries(collections)) {
    const where = 'collections.' + name
    if (!NAME.test(name)) fail(where, 'bad collection name')
    keysOnly(collection, COLLECTION_KEYS, where)
    if (collection.idField !== undefined && (typeof collection.idField !== 'string' || !NAME.test(collection.idField) || FORBIDDEN.has(collection.idField))) fail(where, 'bad idField')
    if (collection.idPrefix !== undefined && (typeof collection.idPrefix !== 'string' || !/^[\w-]{0,16}$/.test(collection.idPrefix))) fail(where, 'bad idPrefix')
    const seed = collection.seed ?? []
    if (!Array.isArray(seed) || seed.length > MAX_SEED || seed.some(item => !object(item))) fail(where, 'seed must be an array of objects')
    if (Buffer.byteLength(JSON.stringify(seed)) > MAX_REPLY) fail(where, 'seed is larger than 64 KB')
  }
  if (!Array.isArray(file.routes) || !file.routes.length || file.routes.length > MAX_ROUTES) fail('routes', 'expected 1-200 routes')
  const routes = file.routes.map((route, index) => validateRoute(route, index, collections))
  return { source: file, collections, routes }
}

export const routeKey = route => route.method + ' ' + route.path + (route.operationName ? ' #' + route.operationName : '')

function matchTemplate(template, pathname) {
  const parts = pathname.slice(1).split('/')
  if (parts.length !== template.segments.length) return null
  const params = {}
  for (let i = 0; i < parts.length; i++) {
    const want = template.segments[i]
    if (want.startsWith(':')) {
      if (!parts[i]) return null
      let value
      try { value = decodeURIComponent(parts[i]) } catch { return null }
      params[want.slice(1)] = value
    } else if (want !== parts[i]) return null
  }
  return params
}

function seedState(collection) {
  const idField = collection.idField ?? 'id'
  const items = structuredClone(collection.seed ?? [])
  const numbers = items.map(item => Number(String(item[idField] ?? '').slice((collection.idPrefix ?? '').length))).filter(Number.isFinite)
  return { items, next: Math.max(0, ...numbers) + 1 }
}

const parseJson = text => { try { return JSON.parse(text) } catch { return undefined } }
const copyFields = (target, source, fields = []) => {
  for (const field of fields) if (object(source) && Object.hasOwn(source, field)) target[field] = structuredClone(source[field])
  return target
}
const wrapped = (wrap = [], value) => wrap.reduceRight((inner, key) => ({ [key]: inner }), value)
const reply = (status, json, headers = {}) => ({ status, headers: { 'content-type': 'application/json', ...headers }, json })
const tooLarge = result => Buffer.byteLength(JSON.stringify(result.json)) > MAX_REPLY
const oversized = () => reply(507, { ok: false, error: 'Sandbox reply is larger than 64 KB' })
const refuse = (reason, message) => ({ ...reply(403, { ok: false, error: message, reason }), refused: reason })

// One fake backend: per-frame session stores, least recently used first out, so a frame in use never loses its records.
export function createSandbox(stubs, { maxSessions = MAX_SESSIONS } = {}) {
  const sessions = new Map()
  const matched = new Set()
  const freshStore = () => Object.fromEntries(Object.entries(stubs.collections).map(([name, collection]) => [name, seedState(collection)]))
  function storeFor(session) {
    if (!session) return freshStore()
    let store = sessions.get(session)
    if (store) sessions.delete(session)
    else store = freshStore()
    sessions.set(session, store)
    while (sessions.size > maxSessions) sessions.delete(sessions.keys().next().value)
    return store
  }
  function find(method, pathname, body) {
    let parsed
    for (const route of stubs.routes) {
      if (route.method !== method) continue
      const params = matchTemplate(route.template, pathname)
      if (!params) continue
      if (route.operationName !== undefined) {
        parsed ??= parseJson(body) ?? null
        if (!object(parsed) || parsed.operationName !== route.operationName) continue
      }
      return { route, params, parsed }
    }
    return null
  }
  function run(route, params, input, store) {
    const collection = stubs.collections[route.collection]
    const state = store[route.collection]
    const idField = collection.idField ?? 'id'
    const id = params[route.idParam ?? 'id'] ?? (object(input) ? input[route.idParam ?? 'id'] : undefined)
    const index = id === undefined ? -1 : state.items.findIndex(item => String(item[idField]) === String(id))
    if (route.op === 'list') return reply(route.status ?? 200, wrapped(route.wrap, structuredClone(state.items)))
    if (route.op === 'create') {
      if (state.items.length >= MAX_RECORDS) return reply(507, { ok: false, error: 'Sandbox collection is full' })
      const item = copyFields({ ...structuredClone(route.set ?? {}) }, input, route.fields)
      item[idField] = collection.idPrefix ? collection.idPrefix + state.next : state.next
      // An oversized record is refused before it is stored or uses up an ID.
      const result = reply(route.status ?? 201, wrapped(route.wrap, structuredClone(item)))
      if (tooLarge(result)) return oversized()
      state.next++
      state.items.push(item)
      return result
    }
    if (index < 0) return reply(404, { ok: false, error: 'Not found in sandbox' })
    if (route.op === 'get') return reply(route.status ?? 200, wrapped(route.wrap, structuredClone(state.items[index])))
    if (route.op === 'update') {
      // The record keeps its own ID whatever the request body or set says; an oversized result changes nothing.
      const item = copyFields({ ...structuredClone(state.items[index]), ...structuredClone(route.set ?? {}) }, input, route.fields)
      item[idField] = state.items[index][idField]
      const result = reply(route.status ?? 200, wrapped(route.wrap, structuredClone(item)))
      if (tooLarge(result)) return oversized()
      state.items[index] = item
      return result
    }
    const [removed] = state.items.splice(index, 1)
    return reply(route.status ?? 200, wrapped(route.wrap, removed))
  }
  // session is a verified per-frame tag or null. Untagged requests may read seeds but never write.
  function answer({ method, pathname, body = '', session = null }) {
    const hit = find(method === 'HEAD' ? 'GET' : method, pathname, body)
    if (!READS.has(method) && !session) return { ...refuse('untagged-write', 'Sandbox mode refused a write without a frame session tag'), stubbed: Boolean(hit) }
    if (!hit) return null
    matched.add(routeKey(hit.route))
    const { route, params } = hit
    const usesVariables = (route.input ?? (route.operationName ? 'variables' : 'body')) === 'variables'
    const parsed = hit.parsed === undefined ? parseJson(body) : hit.parsed
    const input = usesVariables ? parsed?.variables : parsed
    const result = route.op ? run(route, params, input, storeFor(session)) : (storeFor(session), reply(route.status ?? 200,
      route.echo && object(route.reply.json) ? copyFields(structuredClone(route.reply.json), input, route.echo) : structuredClone(route.reply.json ?? null),
      route.reply.headers))
    if (tooLarge(result)) return oversized()
    return { ...result, route: routeKey(route) }
  }
  return { answer, matched: () => [...matched].sort(), sessionCount: () => sessions.size, hasSession: session => sessions.has(session) }
}
