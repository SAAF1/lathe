import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import {
  fetchStorybookStories, matchStorybookPreviews, parseStorybookIndex, validateStorybookOrigin,
} from '../scripts/flow/storybook-previews.mjs'

const origin = 'http://127.0.0.1:6006'
const field = {
  id: 'textfield--a&b', title: 'MUI/Inputs/TextField', name: 'A & B',
  type: 'story', importPath: './forms/inputs.stories.tsx',
}
const badge = {
  id: 'labels--quiet', title: 'Labels/Examples', name: 'Quiet', importPath: './badge.stories.tsx',
}
const docs = { ...field, id: 'textfield--docs', type: 'docs' }
const legacy = { v: 3, stories: { [badge.id]: badge, [docs.id]: docs } }

test('normalizes loopback HTTP URLs and rejects other authorities and schemes', () => {
  assert.equal(validateStorybookOrigin(origin), origin)
  assert.equal(validateStorybookOrigin('http://LOCALHOST:6006/?path=/story'), 'http://localhost:6006')
  for (const url of ['https://evil.com', 'http://evil.com', 'https://localhost:6006',
    'http://127.0.0.1.evil.com', 'http://localhost:6006@evil.com', 'http://127.1', 'invalid']) {
    assert.throws(() => validateStorybookOrigin(url))
  }
})

test('reads v4 and v5 story entries and encodes the iframe story ID', () => {
  const entries = { [field.id]: field, [docs.id]: docs, [badge.id]: badge }
  for (const v of [4, 5]) {
    assert.deepEqual(parseStorybookIndex({ v, entries }, origin), [{
      id: field.id, title: field.title, componentName: 'TextField', variantName: field.name,
      importPath: field.importPath, iframeUrl: origin + '/iframe.html?id=textfield--a%26b&viewMode=story',
    }])
  }
})

test('reads v3 stories without a type and skips explicit docs', () => {
  assert.deepEqual(parseStorybookIndex(legacy, origin), [{
    id: badge.id, title: badge.title, componentName: 'Examples', variantName: badge.name,
    importPath: badge.importPath, iframeUrl: origin + '/iframe.html?id=labels--quiet&viewMode=story',
  }])
})

test('groups MUI variants by title leaf and local stories by component file stem', () => {
  const small = { ...field, id: 'textfield--small', name: 'Small' }
  const entries = { [field.id]: field, [badge.id]: { ...badge, type: 'story' }, [small.id]: small }
  const stories = parseStorybookIndex({ v: 5, entries }, origin)
  const matches = matchStorybookPreviews([
    { id: 'mui', name: 'TextFIELD', source: '@mui/material' },
    { id: 'local', name: 'LabelBadge', source: 'local', file: 'src/Badge.tsx' },
    { id: 'unrelated', name: 'Field', file: 'src/tag.tsx' },
  ], stories)
  assert.deepEqual(matches, new Map([['mui', [stories[0], stories[2]]], ['local', [stories[1]]]]))
})

test('fetches the current index, falls back to the legacy endpoint, and handles an offline server', async () => {
  const requests = []
  let hasIndex = true
  const server = createServer((request, response) => {
    requests.push(request.url)
    if (request.url === '/index.json' && hasIndex) {
      response.end(JSON.stringify({ v: 5, entries: { [field.id]: field } }))
    } else if (request.url === '/stories.json') {
      response.end(JSON.stringify(legacy))
    } else {
      response.writeHead(404).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    const current = await fetchStorybookStories(base + '/')
    assert.equal(current.origin, base)
    assert.equal(current.version, 5)
    assert.deepEqual(current.stories.map(story => story.id), [field.id])
    assert.deepEqual(requests, ['/index.json'])

    hasIndex = false
    const fallback = await fetchStorybookStories(base)
    assert.deepEqual(fallback, { origin: base, version: 3, stories: parseStorybookIndex(legacy, base) })
    assert.deepEqual(requests.slice(1), ['/index.json', '/stories.json'])
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
  const offline = await fetchStorybookStories(base, { timeoutMs: 500 })
  assert.equal(offline.origin, base)
  assert.deepEqual(offline.stories, [])
  assert.match(offline.error, /\/index\.json/)
})
