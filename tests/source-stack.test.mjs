import assert from 'node:assert/strict'
import test from 'node:test'
import { journalTarget, validSourceLocator } from '../journal-values.mjs'
import { parseLocateRequest } from '../source-locate-request.mjs'
import { loadPageModules, makeHostRoot, makeNode } from './support/source-locator-fixture.mjs'

const plain = value => JSON.parse(JSON.stringify(value))
const stack = (...frames) => ({ stack: ['Error: react-stack-top-frame', ...frames.map(frame => '    at ' + frame)].join('\n') })
const factory = 'exports.jsxDEV (http://localhost:5173/node_modules/.vite/deps/react_jsx-dev-runtime.js?v=1:250:13)'

// Build a committed tree with child/sibling links: root > Page > Button > button.
function tree({ hostStack, buttonStack, buttonProps = { variant: 'outline', children: 'Save' }, rows = 0 }) {
  const { fiberRoot, currentRoot } = makeHostRoot()
  const Button = { render: function Button() {} }
  const pageFiber = { tag: 0, type: function Page() {}, return: currentRoot, memoizedProps: {}, _debugStack: stack(factory, 'App (http://localhost:5173/src/App.tsx:4:10)') }
  currentRoot.child = pageFiber
  const button = { tag: 11, type: Button, return: pageFiber, memoizedProps: buttonProps, _debugStack: buttonStack, _debugOwner: pageFiber }
  const host = { tag: 5, type: 'button', return: button, memoizedProps: { className: 'btn' }, _debugStack: hostStack, _debugOwner: button }
  button.child = host
  pageFiber.child = button
  let previous = button
  for (let i = 1; i < rows; i++) {
    const row = { ...button, child: null, sibling: null, memoizedProps: { ...buttonProps } }
    previous.sibling = row
    previous = row
  }
  return { fiberRoot, currentRoot, host, button }
}

test('the page request carries only the immediate creator frame, same-origin paths and bounded props', async () => {
  const ui = await loadPageModules()
  const huge = Object.fromEntries(Array.from({ length: 80 }, (_, i) => ['prop' + i, 'v'.repeat(500)]))
  const { host } = tree({
    hostStack: stack('exports.createElement (http://localhost:5173/node_modules/.vite/deps/react.js?v=1:10:3)',
      'Button (http://localhost:5173/src/components/ui/button.tsx?t=17:20:9)', 'renderWithHooks (http://localhost:5173/node_modules/react-dom.js:1:1)'),
    buttonStack: stack(factory, 'Page (http://localhost:5173/src/pages/Page.tsx?t=17:12:31)', 'App (http://localhost:5173/src/App.tsx:4:10)'),
    buttonProps: { ...huge, onClick: () => {}, children: ['Sa', 've'] },
    rows: 3,
  })
  const request = plain(ui.sourceStackRequest(makeNode({ fiber: host })))
  assert.ok(JSON.stringify(request).length < 40_000)
  assert.doesNotThrow(() => parseLocateRequest(request))
  assert.deepEqual(request.fibers.map(fiber => fiber.frame), [
    { fn: 'Button', url: '/src/components/ui/button.tsx?t=17', line: 20, column: 9 },
    { fn: 'Page', url: '/src/pages/Page.tsx?t=17', line: 12, column: 31 },
    { fn: 'App', url: '/src/App.tsx', line: 4, column: 10 },
  ])
  const button = request.fibers[1]
  assert.equal(button.propsTruncated, true)
  assert.ok(Object.keys(button.props).length <= 40)
  assert.ok(Object.values(button.props).every(value => typeof value !== 'string' || value.length <= 200))
  assert.equal(button.repeatedCount, 3)
  assert.deepEqual(request.owners, ['Button', 'Page'])
})

test('placeholder, foreign-origin and factory-less stacks are marked so the helper refuses', async () => {
  const ui = await loadPageModules()
  const request = hostStack => plain(ui.sourceStackRequest(makeNode({ fiber: tree({ hostStack, buttonStack: null }).host }))).fibers
  assert.deepEqual(request(stack('UnknownOwner (http://localhost:5173/node_modules/react.js:1:1)', 'Object.react_stack_bottom_frame (x:1:1)'))[0].placeholder, true)
  assert.equal(request(stack(factory, 'Page (https://cdn.example.com/app.js:1:1)'))[0].reason, 'cross-origin-script')
  assert.equal(request(stack('Page (http://localhost:5173/src/Page.tsx:1:1)'))[0].reason, 'unrecognized-jsx-factory')
  assert.deepEqual(request(null)[0], { tag: 5, names: ['button'], key: null, props: { className: 'btn' }, frame: null, reason: 'no-creator-stack' })
  // A null stack on the Button fiber is still sent (and refused), never skipped.
  assert.equal(request(stack(factory, 'Page (http://localhost:5173/src/Page.tsx:1:1)'))[1].reason, 'no-creator-stack')
})

test('React 18 fibers without _debugStack produce no helper request', async () => {
  const ui = await loadPageModules()
  const { currentRoot } = makeHostRoot()
  const host = { tag: 5, type: 'button', return: currentRoot, _debugSource: { fileName: 'src/A.tsx', lineNumber: 1, columnNumber: 1 } }
  currentRoot.child = host
  assert.equal(ui.sourceStackRequest(makeNode({ fiber: host })), null)
})

test('a single-copy fiber below the previous HostRoot copy resolves only while the committed tree reaches it', async () => {
  const ui = await loadPageModules()
  const { fiberRoot, currentRoot } = makeHostRoot()
  const staleRoot = { tag: 3, stateNode: fiberRoot, return: null, alternate: currentRoot }
  currentRoot.alternate = staleRoot
  const sectionCurrent = { tag: 0, type: function Section() {}, return: currentRoot }
  const sectionStale = { tag: 0, type: sectionCurrent.type, return: staleRoot, alternate: sectionCurrent }
  sectionCurrent.alternate = sectionStale
  // React bailed out below Section: the untouched Button kept one copy whose return leads to stale copies.
  const button = { tag: 5, type: 'button', return: sectionStale, alternate: null }
  currentRoot.child = sectionCurrent
  sectionCurrent.child = button
  const { resolveCommittedFiber, committedPath } = ui.reactFibers
  assert.equal(resolveCommittedFiber(button), button)
  assert.deepEqual(Array.from(committedPath(button, currentRoot), fiber => fiber === sectionCurrent), [false, true, false])
  // After the Button unmounts, the committed tree no longer reaches it.
  sectionCurrent.child = null
  assert.equal(resolveCommittedFiber(button), null)
})

test('journal fields keep unique matches as relative locations and ambiguous matches as candidates only', async () => {
  const ui = await loadPageModules()
  const unique = plain(ui.remoteSource.journalFields({ located: true, mode: 'jsxdev-literal', hop: 1, sourcePath: 'src/Page.tsx', line: 7, column: 7, tag: 'Button', repeatedCount: 1 }))
  assert.deepEqual(unique, { sourceLocation: 'src/Page.tsx:7:7', sourceColumnBase: 1, expectedTag: 'Button',
    sourceLocator: { provider: 'react19-stack', mode: 'jsxdev-literal', hop: 1, repeatedCount: 1 } })
  const ambiguous = plain(ui.remoteSource.journalFields({ located: true, mode: 'props-only', hop: 2, sourcePath: 'src/Page.tsx', ambiguous: true,
    candidateCount: 2, inMap: true, repeatedCount: 3, candidates: [{ line: 6, column: 7 }, { line: 7, column: 7 }] }))
  assert.deepEqual(ambiguous, { sourceLocator: { provider: 'react19-stack', mode: 'props-only', hop: 2, repeatedCount: 3, inMap: true,
    ambiguous: true, candidates: ['src/Page.tsx:6:7', 'src/Page.tsx:7:7'], candidateCount: 2 } })
  assert.deepEqual(plain(ui.remoteSource.journalFields({ located: true, mode: 'props-only', sourcePath: '/Users/me/app/src/Page.tsx', line: 1, column: 1 })), {})
  assert.deepEqual(plain(ui.remoteSource.journalFields({ located: false, reason: 'react-owner-stack-budget' })), {})
  // P1-B refusals only describe; they never become a call site or a journal location.
  const inner = { located: false, reason: 'inner-library-element', hop: 1, enclosingName: 'Button' }
  assert.deepEqual([plain(ui.remoteSource.journalFields(inner)), ui.remoteSource.callSite(inner)], [{}, null])
  assert.equal(ui.remoteSource.notice(inner).description, 'Part of Button — press Shift+Enter to edit')
  assert.equal(ui.remoteSource.notice({ ...inner, enclosingName: 'MuiListItemTextRoot' }).name, 'ListItemText')
  assert.equal(ui.remoteSource.notice({ ...inner, enclosingName: 'MuiListItemTextRoot' }).description, 'Part of ListItemText — press Shift+Enter to edit')
  assert.equal(ui.remoteSource.notice({ ...inner, enclosingName: '<img onerror>' }).description, 'Part of a component — press Shift+Enter to edit')
  assert.equal(ui.remoteSource.notice({ located: false, reason: 'unsupported-host' }).description, 'Open via Proxy to edit component settings')
  assert.equal(ui.remoteSource.notice({ located: false, reason: 'no-creator-stack' }), null)

  assert.equal(validSourceLocator(unique.sourceLocator, unique), true)
  assert.equal(validSourceLocator(ambiguous.sourceLocator, {}), true)
  assert.equal(validSourceLocator(ambiguous.sourceLocator, { sourceLocation: 'src/Page.tsx:6:7' }), false, 'ambiguous never carries one line')
  assert.equal(validSourceLocator(unique.sourceLocator, {}), false, 'unique requires its location')
  assert.equal(validSourceLocator({ ...ambiguous.sourceLocator, candidates: ['/abs/src/Page.tsx:6:7', 'src/Page.tsx:7:7'] }, {}), false)
  assert.equal(validSourceLocator({ ...ambiguous.sourceLocator, candidates: ['../src/Page.tsx:6:7', 'src/Page.tsx:7:7'] }, {}), false)
  assert.equal(validSourceLocator({ ...unique.sourceLocator, extra: true }, unique), false)
  assert.deepEqual(journalTarget({ tag: 'button', id: null, slot: null, ...ambiguous }).sourceLocator, ambiguous.sourceLocator)
})
