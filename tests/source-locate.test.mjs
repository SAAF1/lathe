import assert from 'node:assert/strict'
import { symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { boundUrl, bundleLimits, createBundleCache, createBundleReader, mappingsHaveColumns } from '../source-locate-bundle.mjs'
import { parseLocateRequest } from '../source-locate-request.mjs'
import { createSourceLocator } from '../source-locate.mjs'
import { bundleServer, evalModule, inlineMap, position, sourceMap, workspace } from './support/locate-bundles.mjs'

const page = `import { Button as AppButton } from './ui'
export function Page({ rows }) {
  return (
    <main>
      <AppButton variant="primary">Save</AppButton>
      <AppButton variant="text">Export</AppButton>
      <AppButton variant="text">Export</AppButton>
      {rows.map(row => <AppButton key={row} size="small">View</AppButton>)}
    </main>
  )
}
`
const site = (needle, occurrence = 0) => position(page, needle, occurrence)
const call = (props, literal, key = 'void 0') => literal
  ? `(0, _jsx.jsxDEV)(_ui.Button, ${props}, ${key}, false, { fileName: _jsxFileName, lineNumber: ${literal.line}, columnNumber: ${literal.column} }, this)`
  : `(0, _jsx.jsx)(_ui.Button, ${props})`

function moduleCode(root, dev) {
  const at = needle => dev ? site(needle) : null
  return `var _jsxFileName = ${JSON.stringify(root + '/src/Page.tsx')};
function Page({ rows }) {
  return (0, _jsx.jsxs)("main", { children: [
    ${call('{ variant: "primary", children: "Save" }', at('<AppButton variant="primary"'))},
    ${call('{ variant: "text", children: "Export" }', dev && site('<AppButton variant="text"', 0))},
    ${call('{ variant: "text", children: "Export" }', dev && site('<AppButton variant="text"', 1))},
    rows.map(row => ${call('{ size: "small", children: "View" }', at('<AppButton key'), 'row')})
  ] });
}`
}

const hostFiber = { tag: 5, names: ['button'], props: { className: 'btn' },
  frame: { fn: 'Button', url: 'webpack-internal:///./node_modules/ui-lib/index.js', line: 3, column: 10 } }
const buttonFiber = (props, frame, extra = {}) => ({ tag: 11, names: ['Button'], props, frame, ...extra })
const request = (fibers, scripts = ['/main.js']) => ({ version: 1, fibers, scripts })

async function setup(t, { dev = true, extraRoutes = {}, files = {} } = {}) {
  const ws = await workspace({ 'src/Page.tsx': page, 'src/ui.tsx': 'export const Button = () => null\n', ...files })
  t.after(ws.cleanup)
  const code = moduleCode(ws.root, dev)
  const routes = { '/main.js': { body: evalModule('./src/Page.tsx', code), etag: '"v1"' }, ...extraRoutes }
  const server = await bundleServer(routes)
  t.after(server.close)
  const binding = { origin: server.origin, source: ws.root }
  const frameAt = (needle, occurrence = 0) => ({ fn: 'Page', url: 'webpack-internal:///./src/Page.tsx', ...position(code, needle, occurrence) })
  return { ws, code, routes, server, binding, frameAt, locator: createSourceLocator() }
}

test('a jsxDEV source literal pins one of two identical buttons after skipping library hosts', async t => {
  const { locator, binding, frameAt } = await setup(t)
  const frame = frameAt('(0, _jsx.jsxDEV)(_ui.Button, { variant: "text"', 1)
  const result = await locator.locate(binding, request([hostFiber, buttonFiber({ variant: 'text', children: 'Export' }, frame)]))
  const expected = site('<AppButton variant="text"', 1)
  assert.deepEqual([result.located, result.sourcePath, result.line, result.column, result.tag, result.mode, result.ambiguous],
    [true, 'src/Page.tsx', expected.line, expected.column, 'AppButton', 'jsxdev-literal', false])
  assert.deepEqual(result.skipped, [{ name: 'button', hop: 0, reason: 'node_modules' }])
})

test('without a source literal or map, identical buttons are reported as candidates and no line is chosen', async t => {
  const { locator, binding, frameAt } = await setup(t, { dev: false })
  const frame = frameAt('(0, _jsx.jsx)(_ui.Button, { variant: "text"', 1)
  const result = await locator.locate(binding, request([buttonFiber({ variant: 'text', children: 'Export' }, frame)]))
  assert.deepEqual([result.located, result.mode, result.ambiguous, result.candidateCount, result.line],
    [true, 'props-only', true, 2, undefined])
  assert.deepEqual(result.candidates.map(c => c.line), [site('<AppButton variant="text"', 0).line, site('<AppButton variant="text"', 1).line])
})

test('a line-only source map is never trusted, a column-accurate map is', async t => {
  const ws = await workspace({ 'src/Page.tsx': page, 'src/ui.tsx': '' })
  t.after(ws.cleanup)
  const code = moduleCode(ws.root, false)
  const generated = position(code, '(0, _jsx.jsx)(_ui.Button, { variant: "text"', 1)
  const save = site('<AppButton variant="primary"')
  const second = site('<AppButton variant="text"', 1)
  // Cheap maps record column 0 and here even point at the wrong (Save) line.
  const cheap = sourceMap('webpack://app/./src/Page.tsx', [{ ...generated, sourceLine: save.line, sourceColumn: 1 }])
  const exact = sourceMap('webpack://app/./src/Page.tsx', [{ ...generated, sourceLine: second.line, sourceColumn: second.column }])
  assert.equal(mappingsHaveColumns(cheap.mappings), false)
  assert.equal(mappingsHaveColumns(exact.mappings), true)
  const server = await bundleServer({
    '/cheap.js': evalModule('./src/Page.tsx', code + '\n' + inlineMap(cheap)),
    '/exact.js': evalModule('./src/Page.tsx', code + '\n' + inlineMap(exact)),
  })
  t.after(server.close)
  const binding = { origin: server.origin, source: ws.root }
  const fiber = buttonFiber({ variant: 'text', children: 'Export' }, { fn: 'Page', url: 'webpack-internal:///./src/Page.tsx', ...generated })
  const locator = createSourceLocator()
  const lineOnly = await locator.locate(binding, request([fiber], ['/cheap.js']))
  assert.deepEqual([lineOnly.mode, lineOnly.ambiguous, lineOnly.lineOnlyMap, lineOnly.line], ['props-only', true, true, undefined])
  const mapped = await locator.locate(binding, request([fiber], ['/exact.js']))
  assert.deepEqual([mapped.mode, mapped.line, mapped.column, mapped.ambiguous], ['source-map', second.line, second.column, false])
})

test('a line-only map that points at a lookalike starting in column 1 still yields candidates, not that line', async t => {
  const flat = `import { Button } from './ui'
export const Page = () => [
<Button variant="text">Export</Button>,
<Button variant="text">Export</Button>,
]
`
  const ws = await workspace({ 'src/Flat.tsx': flat })
  t.after(ws.cleanup)
  const code = 'const Page = () => [(0, _jsx.jsx)(_ui.Button, { variant: "text", children: "Export" }), (0, _jsx.jsx)(_ui.Button, { variant: "text", children: "Export" })]'
  const generated = position(code, '(0, _jsx.jsx)', 1)
  const cheap = sourceMap('webpack://app/./src/Flat.tsx', [{ ...generated, sourceLine: 3, sourceColumn: 1 }])
  const server = await bundleServer({ '/main.js': evalModule('./src/Flat.tsx', code + '\n' + inlineMap(cheap)) })
  t.after(server.close)
  const fiber = buttonFiber({ variant: 'text', children: 'Export' }, { fn: 'Page', url: 'webpack-internal:///./src/Flat.tsx', ...generated })
  const result = await createSourceLocator().locate({ origin: server.origin, source: ws.root }, request([fiber]))
  assert.deepEqual([result.mode, result.ambiguous, result.line, result.candidates.map(c => c.line)], ['props-only', true, undefined, [3, 4]])
})

test('hashed chunks use their own external map, and per-module dev URLs name their source file', async t => {
  const ws = await workspace({ 'src/Page.tsx': page, 'src/ui.tsx': '' })
  t.after(ws.cleanup)
  const code = moduleCode(ws.root, false)
  const generated = position(code, '(0, _jsx.jsx)(_ui.Button, { variant: "text"', 1)
  const second = site('<AppButton variant="text"', 1)
  const map = sourceMap('../src/Page.tsx', [{ ...generated, sourceLine: second.line, sourceColumn: second.column }])
  const server = await bundleServer({
    '/assets/index-3f9a2c.js': code + '\n//# sourceMappingURL=index-3f9a2c.js.map',
    '/assets/index-3f9a2c.js.map': JSON.stringify(map),
    '/src/Page.tsx?t=1712': code,
  })
  t.after(server.close)
  const binding = { origin: server.origin, source: ws.root }
  const fiber = url => buttonFiber({ variant: 'text', children: 'Export' }, { fn: 'Page', url, ...generated })
  const locator = createSourceLocator()
  const chunk = await locator.locate(binding, request([fiber('/assets/index-3f9a2c.js')], []))
  assert.deepEqual([chunk.sourcePath, chunk.mode, chunk.line, chunk.column], ['src/Page.tsx', 'source-map', second.line, second.column])
  const perModule = await locator.locate(binding, request([fiber('/src/Page.tsx?t=1712')], []))
  assert.deepEqual([perModule.sourcePath, perModule.mode, perModule.ambiguous], ['src/Page.tsx', 'props-only', true])
  assert.deepEqual(server.requests, ['/assets/index-3f9a2c.js', '/assets/index-3f9a2c.js.map', '/src/Page.tsx?t=1712'])
})

test('a .map() row reports its rendered row count and that it is repeated', async t => {
  const { locator, binding, frameAt } = await setup(t)
  const frame = frameAt('(0, _jsx.jsxDEV)(_ui.Button, { size: "small"')
  const result = await locator.locate(binding, request([buttonFiber({ size: 'small', children: 'View' }, frame, { key: 'b', repeatedCount: 3 })]))
  assert.deepEqual([result.line, result.inMap, result.repeatedCount, result.ambiguous], [site('<AppButton key').line, true, 3, false])
})

test('it never climbs on doubt: missing, unknown and unmapped creator frames refuse without reading deeper fibers', async t => {
  const { locator, binding, frameAt, server } = await setup(t, { extraRoutes: { '/plain.js': 'function Page() { return jsx("div") }\n' } })
  const app = buttonFiber({ variant: 'primary', children: 'Save' }, { ...frameAt('(0, _jsx.jsxDEV)(_ui.Button, { variant: "primary"'), url: '/never.js' })
  const cases = [
    [{ ...hostFiber, frame: null, reason: 'no-creator-stack' }, 'no-creator-stack', 0],
    [{ ...hostFiber, frame: null, reason: 'unrecognized-jsx-factory' }, 'unrecognized-jsx-factory', 0],
    [{ ...hostFiber, frame: { url: '/plain.js', line: 1, column: 19 } }, 'unmapped-creator-frame', 0],
    [{ ...hostFiber, frame: { url: '/missing-chunk.js', line: 1, column: 1 } }, 'bundle-fetch-failed', 0],
    [{ ...hostFiber, frame: { url: 'webpack-internal:///./src/Elsewhere.tsx', line: 1, column: 1 } }, 'module-not-in-page-scripts', 0],
  ]
  for (const [doubtful, reason, hop] of cases) {
    const result = await locator.locate(binding, request([doubtful, app]))
    assert.deepEqual([result.located, result.reason, result.hop], [false, reason, hop], reason)
  }
  // Only a positive node_modules verdict moves up one fiber; the next doubt still refuses.
  const climbed = await locator.locate(binding, request([hostFiber, { ...hostFiber, frame: null }, app]))
  assert.deepEqual([climbed.reason, climbed.hop, climbed.skipped.length], ['no-creator-stack', 1, 1])
  assert.equal(server.requests.includes('/never.js'), false)
})

test("React 19's 10,000-element placeholder stack refuses instead of reporting an ancestor", async t => {
  const { locator, binding, frameAt } = await setup(t)
  const app = buttonFiber({ variant: 'primary', children: 'Save' }, frameAt('(0, _jsx.jsxDEV)(_ui.Button, { variant: "primary"'))
  const result = await locator.locate(binding, request([hostFiber, { ...hostFiber, frame: null, placeholder: true }, app]))
  assert.deepEqual([result.located, result.reason, result.hop], [false, 'react-owner-stack-budget', 1])
})

test('bundles are fetched only from the bound loopback origin, with size and time limits', async t => {
  assert.equal(boundUrl('http://127.0.0.1:5173', '//evil.test/x.js'), null)
  assert.equal(boundUrl('http://127.0.0.1:5173', '/\\evil.test/x.js'), null)
  assert.equal(boundUrl('http://127.0.0.1:5173', 'http://evil.test/x.js'), null)
  assert.equal(boundUrl('http://127.0.0.1:5173', '/assets/index-3f9a.js?v=2').href, 'http://127.0.0.1:5173/assets/index-3f9a.js?v=2')
  assert.throws(() => createBundleReader({ origin: 'http://example.com:80', cache: createBundleCache() }), /unsupported-origin/)
  for (const url of ['http://evil.test/main.js', '//evil.test/main.js', 'javascript:alert(1)']) {
    assert.throws(() => parseLocateRequest(request([{ ...hostFiber, frame: { url, line: 1, column: 1 } }])), /Invalid source lookup/)
  }
  const big = 'x'.repeat(5000)
  const { locator, binding, server, ws } = await setup(t, { extraRoutes: {
    '/big.js': big, '/slow.js': { body: '', delayMs: 1500 },
    '/foreign-map.js': 'var a = 1\n//# sourceMappingURL=http://127.0.0.2:9/a.js.map',
  } })
  const reader = createBundleReader({ origin: server.origin, cache: createBundleCache(), limits: { ...bundleLimits, maxScriptBytes: 1000, timeoutMs: 300 } })
  await assert.rejects(reader.resolveFrame({ url: '/big.js', line: 1, column: 1 }, []), error => error.reason === 'bundle-too-large')
  await assert.rejects(reader.resolveFrame({ url: '/slow.js', line: 1, column: 1 }, []), error => error.reason === 'bundle-fetch-timeout')
  const foreign = await locator.locate(binding, request([{ ...hostFiber, frame: { url: '/foreign-map.js', line: 1, column: 1 } }]))
  assert.equal(foreign.reason, 'cross-origin-source-map')
  assert.equal(ws.root.length > 0, true)
})

test('resolved paths go through resolveSafeFile: symlinks out of the working copy refuse, shared UI roots are skipped', async t => {
  const outside = await workspace({ 'Secret.tsx': page })
  t.after(outside.cleanup)
  const ws = await workspace({ 'src/Page.tsx': page, 'src/components/ui/button.tsx': 'export const Button = () => null\n' })
  t.after(ws.cleanup)
  await symlink(join(outside.root, 'Secret.tsx'), join(ws.root, 'src', 'Linked.tsx'))
  const code = moduleCode(ws.root, true)
  const server = await bundleServer({ '/main.js': evalModule('./src/Linked.tsx', code) + evalModule('./src/components/ui/button.tsx', code) +
    evalModule('./src/Page.tsx', code) })
  t.after(server.close)
  const binding = { origin: server.origin, source: ws.root }
  const at = id => ({ fn: 'Page', url: 'webpack-internal:///' + id, ...position(code, '(0, _jsx.jsxDEV)(_ui.Button, { variant: "primary"') })
  const fiber = id => buttonFiber({ variant: 'primary', children: 'Save' }, at(id))
  const locator = createSourceLocator()
  const linked = await locator.locate(binding, request([fiber('./src/Linked.tsx')]))
  assert.deepEqual([linked.located, linked.reason], [false, 'path-escapes-repo'])
  const shared = await locator.locate(binding, request([{ ...hostFiber, frame: at('./src/components/ui/button.tsx') }, fiber('./src/Page.tsx')]))
  assert.deepEqual([shared.sourcePath, shared.skipped[0].reason], ['src/Page.tsx', 'protected-ui-root'])
})

test('requests are bounded and validated by allow-list', () => {
  const props = Object.fromEntries(Array.from({ length: 41 }, (_, i) => ['p' + i, 'x']))
  assert.throws(() => parseLocateRequest(request([{ ...hostFiber, props }])), /props/)
  assert.throws(() => parseLocateRequest(request(Array.from({ length: 17 }, () => hostFiber))), /fibers/)
  assert.throws(() => parseLocateRequest(request([{ ...hostFiber, props: { a: 'x'.repeat(201) } }])), /prop string/)
  assert.throws(() => parseLocateRequest(request([{ ...hostFiber, props: { a: { $: 'script' } } }])), /prop value/)
  const heavy = Array.from({ length: 16 }, () => ({ ...hostFiber, props: Object.fromEntries(Array.from({ length: 40 }, (_, i) => ['k' + i, 'v'.repeat(200)])) }))
  assert.throws(() => parseLocateRequest(request(heavy)), /too large/)
  const parsed = parseLocateRequest({ ...request([{ ...hostFiber, extra: 'dropped' }]), extra: 'dropped' })
  assert.equal(Object.hasOwn(parsed.fibers[0], 'extra'), false)
  assert.equal(Object.hasOwn(parsed, 'extra'), false)
})

test('every write drops cached bundles; unchanged bundles revalidate and changed bundles are read fresh', async t => {
  const { locator, binding, frameAt, routes, server, ws } = await setup(t)
  const fiber = () => buttonFiber({ variant: 'primary', children: 'Save' }, frameAt('(0, _jsx.jsxDEV)(_ui.Button, { variant: "primary"'))
  assert.equal((await locator.locate(binding, request([fiber()]))).line, site('<AppButton variant="primary"').line)
  await locator.locate(binding, request([fiber()]))
  assert.deepEqual(server.requests, ['/main.js', '/main.js'])
  assert.ok(locator.cacheStats().texts > 0)
  locator.invalidate()
  assert.deepEqual(locator.cacheStats(), { texts: 0, maps: 0, regions: 0, bytes: 0 })
  // An HMR rebuild shifts the source and serves new bundle content under the same URL.
  const shifted = '// one\n// two\n' + page
  await writeFile(join(ws.root, 'src', 'Page.tsx'), shifted)
  const literal = position(shifted, '<AppButton variant="primary"')
  routes['/main.js'] = { body: routes['/main.js'].body.replace(/lineNumber: 5, columnNumber: 7/, `lineNumber: ${literal.line}, columnNumber: ${literal.column}`), etag: '"v2"' }
  const fresh = await locator.locate(binding, request([fiber()]))
  assert.deepEqual([fresh.line, fresh.mode], [literal.line, 'jsxdev-literal'])
})

test('P1-A: after an HMR update or full resource buffer, stale coordinates never break a tie between identical buttons', async t => {
  const { locator, binding, frameAt, routes, ws } = await setup(t)
  // User had clicked the second Export button; an added import line shifts the new bundle so the
  // fiber's old creation-time frame now lands on the FIRST Export button's jsxDEV call.
  const oldFrame = frameAt('(0, _jsx.jsxDEV)(_ui.Button, { variant: "text"', 1)
  const shifted = 'import "./extra"\n' + page
  await writeFile(join(ws.root, 'src', 'Page.tsx'), shifted)
  const shiftedFirst = position(shifted, '<AppButton variant="text"', 0)
  const shiftedSecond = position(shifted, '<AppButton variant="text"', 1)
  routes['/main.js'] = {
    body: routes['/main.js'].body.replace(
      `lineNumber: ${site('<AppButton variant="text"', 1).line}, columnNumber: ${site('<AppButton variant="text"', 1).column}`,
      `lineNumber: ${shiftedFirst.line}, columnNumber: ${shiftedFirst.column}`,
    ),
    etag: '"v2"',
  }
  locator.invalidate()
  const result = await locator.locate(binding, { ...request([buttonFiber({ variant: 'text', children: 'Export' }, oldFrame)]), stalePositions: true })
  assert.deepEqual([result.located, result.mode, result.ambiguous, result.line], [true, 'props-only', true, undefined])
  assert.deepEqual(result.candidates.map(c => c.line), [shiftedFirst.line, shiftedSecond.line])
})

test('P1-B: an inner host element inside a library component refuses instead of claiming the enclosing component', async t => {
  const { locator, binding, frameAt } = await setup(t)
  const innerSpan = { tag: 5, names: ['span'], props: { className: 'label' },
    frame: { fn: 'ButtonLabel', url: 'webpack-internal:///./node_modules/ui-lib/index.js', line: 4, column: 10 } }
  const buttonCall = buttonFiber({ variant: 'primary', children: 'Save' }, frameAt('(0, _jsx.jsxDEV)(_ui.Button, { variant: "primary"'))
  // Clicking the inner <span> walks span (tag 5, hop 0) -> button (tag 5, hop 1) -> Button (tag 11, hop 2).
  // Climbing past the intermediate <button> host refuses cleanly.
  const inner = await locator.locate(binding, request([innerSpan, hostFiber, buttonCall]))
  assert.deepEqual([inner.located, inner.reason, inner.hop, inner.enclosingName], [false, 'inner-library-element', 1, 'Button'])
  // Clicking the root <button> host itself (hop 0 -> Button at hop 1) still resolves cleanly with hop: 1.
  const root = await locator.locate(binding, request([hostFiber, buttonCall]))
  assert.deepEqual([root.located, root.tag, root.hop], [true, 'AppButton', 1])
})

test('a bundler-deduplicated library name (esbuild Button2, Rolldown Button$1) matches only above a node_modules hop', async t => {
  const { locator, binding, frameAt } = await setup(t)
  const frame = frameAt('(0, _jsx.jsxDEV)(_ui.Button, { variant: "primary"')
  const expected = site('<AppButton variant="primary"')
  for (const name of ['Button2', 'Button$1']) {
    const fiber = { ...buttonFiber({ variant: 'primary', children: 'Save' }, frame), names: [name] }
    const result = await locator.locate(binding, request([hostFiber, fiber]))
    assert.deepEqual([result.located, result.tag, result.line, result.ambiguous], [true, 'AppButton', expected.line, false], name)
  }
})

test('an app-authored Heading2 with no library hop below never matches a sibling <Heading> with the same props', async t => {
  const headings = `import { Heading, Heading2 } from './ui'
export const Page = () => [
<Heading level="1">Title</Heading>,
<Heading2 level="1">Title</Heading2>,
]
`
  const ws = await workspace({ 'src/Headings.tsx': headings })
  t.after(ws.cleanup)
  const code = 'const Page = () => [(0, _jsx.jsx)(_ui.Heading, { level: "1", children: "Title" }), (0, _jsx.jsx)(_ui.Heading2, { level: "1", children: "Title" })]'
  const server = await bundleServer({ '/main.js': evalModule('./src/Headings.tsx', code) })
  t.after(server.close)
  const frame = { fn: 'Page', url: 'webpack-internal:///./src/Headings.tsx', ...position(code, '(0, _jsx.jsx)(_ui.Heading2') }
  const fiber = { tag: 0, names: ['Heading2'], props: { level: '1', children: 'Title' }, frame }
  const result = await createSourceLocator().locate({ origin: server.origin, source: ws.root }, request([fiber]))
  assert.deepEqual([result.located, result.tag, result.line, result.candidateCount], [true, 'Heading2', 4, 1])
})

test('exact library names (Trash2 beside <Trash>) stay unique instead of becoming ambiguous via suffix stripping', async t => {
  const icons = `import { Trash, Trash2 } from 'lucide-react'
export const Icons = () => [
<Trash size="sm" />,
<Trash2 size="sm" />,
]
`
  const ws = await workspace({ 'src/Icons.tsx': icons })
  t.after(ws.cleanup)
  const code = 'const Icons = () => [(0, _jsx.jsx)(_i.Trash, { size: "sm" }), (0, _jsx.jsx)(_i.Trash2, { size: "sm" })]'
  const lib = 'function Trash2() { return (0, _jsx.jsx)("svg", {}) }'
  const server = await bundleServer({
    '/main.js': evalModule('./src/Icons.tsx', code),
    '/vendor.js': evalModule('./node_modules/lucide-react/index.js', lib),
  })
  t.after(server.close)
  const svgHost = { tag: 5, names: ['svg'], props: {}, frame: { fn: 'Trash2', url: 'webpack-internal:///./node_modules/lucide-react/index.js', ...position(lib, '(0, _jsx.jsx)("svg"') } }
  const call = { tag: 0, names: ['Trash2'], props: { size: 'sm' }, frame: { fn: 'Icons', url: 'webpack-internal:///./src/Icons.tsx', ...position(code, '(0, _jsx.jsx)(_i.Trash2') } }
  const result = await createSourceLocator().locate({ origin: server.origin, source: ws.root }, request([svgHost, call]))
  assert.deepEqual([result.located, result.tag, result.line, result.ambiguous, result.candidateCount], [true, 'Trash2', 4, false, 1])
})

test('Parcel 2.13 React 19 bundles resolve /__parcel_source_root/ maps under a subpath and fall back to source maps above maxParseBytes', async t => {
  const ws = await workspace({ 'src/Page.tsx': page, 'src/ui.tsx': 'export const Button = () => null\n' })
  t.after(ws.cleanup)
  const first = site('<AppButton variant="text"', 0)
  const second = site('<AppButton variant="text"', 1)
  // Shape emitted by Parcel 2.13 dev server: parcelRequire wrapper, inline relative fileName in jsxDEV,
  // and an external source map with sourceRoot "/__parcel_source_root/".
  const parcelBundle = `parcelRequire94c2({"lib":[function(require,module,exports){
function Button(p) { return (0, _jsxDevRuntime.jsxDEV)("button", { children: p.children }, void 0, false, { fileName: "node_modules/ui-lib/index.js", lineNumber: 2, columnNumber: 10 }, this); }
},{}],"app":[function(require,module,exports){
function Page() {
  return (0, _jsxDevRuntime.jsxDEV)("main", { children: [
    /*#__PURE__*/ (0, _jsxDevRuntime.jsxDEV)((0, _ui.Button), { variant: "text", children: "Export" }, void 0, false, { fileName: "src/Page.tsx", lineNumber: ${first.line}, columnNumber: ${first.column} }, this),
    /*#__PURE__*/ (0, _jsxDevRuntime.jsxDEV)((0, _ui.Button), { variant: "text", children: "Export" }, void 0, false, { fileName: "src/Page.tsx", lineNumber: ${second.line}, columnNumber: ${second.column} }, this)
  ] }, void 0, true, { fileName: "src/Page.tsx", lineNumber: 3, columnNumber: 5 }, this);
}
},{}]},["app"],"app","parcelRequire94c2")
//# sourceMappingURL=index.2d3ace14.js.map
`
  const libPos = position(parcelBundle, 'jsxDEV)("button"')
  const secondPos = position(parcelBundle, 'jsxDEV)((0, _ui.Button)', 1)
  const appMap = sourceMap('src/Page.tsx', [{ ...secondPos, sourceLine: second.line, sourceColumn: second.column }])
  const libMap = sourceMap('node_modules/ui-lib/index.js', [{ ...libPos, sourceLine: 2, sourceColumn: 10 }])
  const parcelMap = { ...appMap, sourceRoot: '/__parcel_source_root/' }
  const vendorMap = { ...libMap, sourceRoot: '/__parcel_source_root/' }
  const server = await bundleServer({
    '/ui/index.2d3ace14.js': parcelBundle,
    '/ui/index.2d3ace14.js.map': JSON.stringify(parcelMap),
    '/ui/vendor.2d3ace14.js': parcelBundle.replace('index.2d3ace14.js.map', 'vendor.2d3ace14.js.map'),
    '/ui/vendor.2d3ace14.js.map': JSON.stringify(vendorMap),
  })
  t.after(server.close)
  const binding = { origin: server.origin, source: ws.root }
  const fibers = [
    { tag: 5, names: ['button'], props: {}, frame: { fn: 'Button', url: '/ui/vendor.2d3ace14.js', ...libPos } },
    buttonFiber({ variant: 'text', children: 'Export' }, { fn: 'Page', url: '/ui/index.2d3ace14.js', ...secondPos }),
  ]
  const located = await createSourceLocator().locate(binding, request(fibers, ['/ui/index.2d3ace14.js']))
  assert.deepEqual([located.located, located.sourcePath, located.line, located.column, located.mode, located.hop, located.ambiguous],
    [true, 'src/Page.tsx', second.line, second.column, 'jsxdev-literal', 1, false])

  // Above maxParseBytes (typical large MUI Parcel bundle), column-accurate Parcel source maps still pinpoint the exact call site.
  const padded = '// ' + 'x'.repeat(bundleLimits.maxParseBytes + 1024) + '\n'
  const tail = parcelBundle.lastIndexOf('\n//# sourceMappingURL=')
  const bigServer = await bundleServer({
    '/ui/big.js': parcelBundle.slice(0, tail) + '\n' + padded + parcelBundle.slice(tail).replace('index.2d3ace14.js.map', 'big.js.map'),
    '/ui/big.js.map': JSON.stringify(parcelMap),
  })
  t.after(bigServer.close)
  const big = await createSourceLocator().locate({ origin: bigServer.origin, source: ws.root },
    request([buttonFiber({ variant: 'text', children: 'Export' }, { fn: 'Page', url: '/ui/big.js', ...secondPos })], ['/ui/big.js']))
  assert.deepEqual([big.located, big.sourcePath, big.line, big.column, big.mode, big.ambiguous],
    [true, 'src/Page.tsx', second.line, second.column, 'source-map', false])
})
