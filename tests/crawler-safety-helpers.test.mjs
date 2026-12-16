// The live-replay write gate and the request classifiers capture uses to tell reads from writes.
import assert from 'node:assert/strict'
import test from 'node:test'
import { isBlockedPostClickGet, isGraphQlRead, isHotReloadSocket, isWriteRequest } from '../scripts/flow/capture-context.mjs'
import { frameLiveAllowed, recipeLiveAllowed } from '../scripts/flow/replay.mjs'

const click = (extra = {}) => ({ id: 'delete', route: '/items', label: 'Delete', steps: [{ role: 'button', label: 'Delete' }], checkpoint: [], ...extra })
const recipe = (extra = {}) => ({ ...click(), steps: [{ op: 'click', label: 'Create' }], expectText: 'Created', recipe: { readOnly: true, nonGetRequests: 0 }, ...extra })
const realData = { syntheticData: false, sandboxActive: false }
const synthetic = { syntheticData: true, sandboxActive: false }
const sandbox = { syntheticData: true, sandboxActive: true }

test('a frame that wrote during capture replays live only in declarative sandbox mode', () => {
  for (const frame of [click({ writeCount: 1 }), click({ liveAllowed: false }), click({ writeCount: 'unknown' }),
    recipe({ recipe: { readOnly: false, nonGetRequests: 2 } }), recipe({ writeCount: 1 })]) {
    assert.equal(frameLiveAllowed(frame, realData), false, frame.label + ' on real data')
    assert.equal(frameLiveAllowed(frame, synthetic), false, frame.label + ' on a non-sandbox synthetic backend')
    assert.equal(frameLiveAllowed(frame, sandbox), true, frame.label + ' in sandbox mode')
  }
  // The legacy signature passes the synthetic flag alone, which never means sandbox mode.
  assert.equal(recipeLiveAllowed(click({ writeCount: 1 }), true), false)
  assert.equal(recipeLiveAllowed(click({ writeCount: 1 }), sandbox), true)
})

test('read-only frames keep their existing live rules', () => {
  for (const mode of [realData, synthetic, sandbox]) {
    assert.equal(frameLiveAllowed(click({ writeCount: 0 }), mode), true)
    assert.equal(frameLiveAllowed(click(), mode), true)
    assert.equal(frameLiveAllowed(recipe(), mode), true)
    assert.equal(frameLiveAllowed(recipe({ recipe: { readOnly: true, fullReload: true } }), mode), false, 'a full reload stays a screenshot')
  }
  const unverified = recipe({ recipe: undefined, startRoute: '/start' })
  assert.equal(frameLiveAllowed(unverified, realData), false)
  assert.equal(frameLiveAllowed(unverified, synthetic), true)
  const signIn = recipe({ route: '/login' })
  assert.equal(frameLiveAllowed(signIn, realData), false)
  assert.equal(frameLiveAllowed(signIn, synthetic), true)
})

test('only GET and HEAD and GraphQL queries are reads; anything unclear is a write', () => {
  const request = (method, url, body) => ({ method, url, body })
  const graphql = query => request('POST', 'http://127.0.0.1:3000/graphql', JSON.stringify({ query }))
  assert.equal(isWriteRequest(request('GET', 'http://127.0.0.1:3000/api/items')), false)
  assert.equal(isWriteRequest(request('HEAD', 'http://127.0.0.1:3000/')), false)
  assert.equal(isWriteRequest(request('POST', 'http://127.0.0.1:3000/api/item', '{"title":"x"}')), true)
  assert.equal(isWriteRequest(request('DELETE', 'http://127.0.0.1:3000/api/item/1')), true)
  assert.equal(isWriteRequest(graphql('query Items { items { id } }')), false)
  assert.equal(isWriteRequest(graphql('{ items { id } }')), false)
  assert.equal(isWriteRequest(graphql('# a mutation would be here\nquery Notes { notes(filter: "mutation { x }") { id } }')), false)
  assert.equal(isWriteRequest(graphql('mutation DeleteItem { deleteItem(id: 1) }')), true)
  assert.equal(isWriteRequest(graphql('query A { a }\nmutation B { b }')), true)
  assert.equal(isWriteRequest(graphql('query X { f(a: """\\""" """) }\nmutation Hidden { wipe }')), true, 'escaped triple quotes cannot hide a mutation')
  assert.equal(isWriteRequest(request('POST', 'http://127.0.0.1:3000/api/saved-queries', JSON.stringify({ query: '{ users { id } }' }))), true, 'non-GraphQL path is a write')
  assert.equal(isWriteRequest(graphql('subscription Feed { feed }')), true)
  assert.equal(isWriteRequest(graphql('query Broken { a ')), true)
  assert.equal(isWriteRequest(request('POST', 'http://127.0.0.1:3000/graphql', 'not json')), true)
  assert.equal(isWriteRequest(request('POST', 'http://127.0.0.1:3000/graphql', '{"extensions":{"persistedQuery":{"sha256Hash":"abc"}}}')), true)
  assert.equal(isWriteRequest(request('POST', 'http://127.0.0.1:3000/api/search', '{"query":"red shoes"}')), true)
  // A batched request reads only when every operation does.
  assert.equal(isGraphQlRead(request('POST', 'http://127.0.0.1:3000/graphql', JSON.stringify([{ query: '{ a }' }, { query: 'mutation { b }' }]))), false)
  // Playwright requests expose the same fields as methods.
  const playwright = { method: () => 'POST', url: () => 'http://127.0.0.1:3000/graphql', postData: () => JSON.stringify({ query: '{ me { id } }' }) }
  assert.equal(isWriteRequest(playwright), false)
  assert.equal(isWriteRequest({ ...playwright, postData: () => { throw Error('unreadable') } }), true)
})

test('same-origin GETs to sign-out or destructive paths are blocked after a click', () => {
  const origin = 'http://127.0.0.1:3000'
  for (const path of ['/logout', '/auth/sign-out', '/api/delete', '/deleteItem?id=1', '/items?action=delete', '/items/1/remove', '/account/reset', '/cart/clear', '/session/destroy'])
    assert.equal(isBlockedPostClickGet(origin + path, origin), true, path)
  for (const path of ['/dashboard', '/orders/123', '/settings/clearance', '/deleted-items-help', '/reset-password'])
    assert.equal(isBlockedPostClickGet(origin + path, origin), false, path)
  assert.equal(isBlockedPostClickGet('http://localhost:3000/logout', origin), true, 'loopback aliases are the same server')
  assert.equal(isBlockedPostClickGet('/logout', origin), true, 'relative URLs resolve against the app')
  assert.equal(isBlockedPostClickGet('https://accounts.example.com/logout', origin), false, 'other hosts are blocked elsewhere')
})

test('bundler hot-reload sockets are told apart from the app’s own sockets', () => {
  for (const url of ['ws://localhost:5173/?token=AbCdEf123_-x', 'ws://localhost:5173/app/?token=AbCdEf123_-x', 'ws://localhost:3000/_next/webpack-hmr',
    'ws://localhost:8080/sockjs-node/123/abc/websocket', 'ws://localhost:3000/__webpack_hmr', 'ws://localhost:1234/__parcel_hmr', 'ws://localhost:3000/hmr'])
    assert.equal(isHotReloadSocket(url), true, url)
  for (const url of ['ws://localhost:3000/ws/app', 'ws://localhost:3000/socket.io/?EIO=4&transport=websocket', 'ws://localhost:3000/api/shmr',
    'ws://localhost:3000/?token=a-longer-session-token-value', 'ws://localhost:3000/feed?token=AbCdEf123_-x', 'not a url'])
    assert.equal(isHotReloadSocket(url), false, url)
})
