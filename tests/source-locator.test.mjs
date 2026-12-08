import assert from 'node:assert/strict'
import test from 'node:test'
import { loadLocator, makeHostRoot, makeNode } from './support/source-locator-fixture.mjs'

test('vite-tag provider parses valid data-inspector-source and respects provider order', async () => {
  const ui = await loadLocator()
  const { currentRoot } = makeHostRoot()
  const fiber = {
    tag: 5,
    type: 'div',
    return: currentRoot,
    _debugSource: { fileName: 'src/pages/PortalPage.tsx', lineNumber: 51, columnNumber: 7 },
  }
  const node = makeNode({
    localName: 'div',
    attrs: { 'data-inspector-source': 'src/pages/PortalPage.tsx:51:6' },
    fiber,
  })

  assert.deepEqual(ui.locateSource(node), {
    provider: 'vite-tag',
    file: 'src/pages/PortalPage.tsx',
    line: 51,
    column: 6,
    columnBase: 0,
    tagName: 'div',
  })

  // Swappable order can bypass vite-tag and use react18-fiber directly.
  const fiberResult = ui.locateSource(node, { providers: ['react18-fiber'] })
  assert.equal(fiberResult.provider, 'react18-fiber')
  assert.deepEqual(fiberResult.host, {
    file: 'src/pages/PortalPage.tsx',
    line: 51,
    column: 7,
    columnBase: 1,
    tagName: 'div',
  })

  // Invalid vite-tag falls through cleanly to react18-fiber.
  const badTagNode = makeNode({
    localName: 'div',
    attrs: { 'data-inspector-source': 'not-a-valid-source:0' },
    fiber,
  })
  assert.equal(ui.locateSource(badTagNode).provider, 'react18-fiber')

  // Column is optional in vite-tag.
  const noColNode = makeNode({
    localName: 'section',
    attrs: { 'data-inspector-source': 'src/App.jsx:10' },
  })
  assert.deepEqual(ui.locateSource(noColNode), {
    provider: 'vite-tag',
    file: 'src/App.jsx',
    line: 10,
    column: null,
    columnBase: 0,
    tagName: 'section',
  })
})

test('react18-fiber committed-root check keeps committed fiber even when alternate exists and is read-only', async () => {
  const ui = await loadLocator()
  const { fiberRoot, currentRoot } = makeHostRoot()
  const staleRoot = { tag: 3, stateNode: fiberRoot, return: null, alternate: currentRoot }
  currentRoot.alternate = staleRoot

  const staleBtn = Object.freeze({
    tag: 5,
    type: 'button',
    return: staleRoot,
    _debugSource: { fileName: 'src/stale.tsx', lineNumber: 1, columnNumber: 1 },
  })
  const committedBtn = Object.freeze({
    tag: 5,
    type: 'button',
    return: currentRoot,
    alternate: staleBtn,
    _debugSource: { fileName: 'src/committed.tsx', lineNumber: 20, columnNumber: 5 },
  })

  const res = ui._testLocateFiber(committedBtn, 'button')
  assert.equal(res.provider, 'react18-fiber')
  assert.equal(res.host.file, 'src/committed.tsx')
  assert.equal(res.host.line, 20)
  assert.equal(res.host.column, 5)
})

test('react18-fiber switches from stale alternate fiber to committed fiber.alternate and abstains when unmounted', async () => {
  const ui = await loadLocator()
  const { fiberRoot, currentRoot } = makeHostRoot()
  const staleRoot = { tag: 3, stateNode: fiberRoot, return: null, alternate: currentRoot }
  currentRoot.alternate = staleRoot

  const committedPortal = { tag: 0, type: function PortalPage() {}, return: currentRoot }
  const committedButtonComp = {
    tag: 11,
    type: { displayName: 'Button', render: function Button() {} },
    return: committedPortal,
    _debugOwner: committedPortal,
    _debugSource: { fileName: 'src/pages/PortalPage.tsx', lineNumber: 52, columnNumber: 9 },
    memoizedProps: { variant: 'destructive', size: 'lg' },
  }
  const committedHost = {
    tag: 5,
    type: 'button',
    return: committedButtonComp,
    _debugSource: { fileName: 'src/components/ui/button.tsx', lineNumber: 40, columnNumber: 10 },
  }

  const staleButtonComp = {
    tag: 11,
    type: { displayName: 'Button', render: function Button() {} },
    return: staleRoot,
    _debugSource: { fileName: 'src/pages/PortalPage.tsx', lineNumber: 52, columnNumber: 9 },
    memoizedProps: { variant: 'outline', size: 'sm' },
  }
  const staleHost = {
    tag: 5,
    type: 'button',
    return: staleButtonComp,
    alternate: committedHost,
    _debugSource: { fileName: 'src/components/ui/button.tsx', lineNumber: 40, columnNumber: 10 },
  }

  const resolved = ui._testLocateFiber(staleHost, 'button')
  assert.equal(resolved.component.name, 'Button')
  assert.deepEqual(resolved.component.props, { variant: 'destructive', size: 'lg' })

  // Stale alternate whose fiber.alternate is missing must abstain cleanly.
  const unmountedStaleHost = {
    tag: 5,
    type: 'button',
    return: staleRoot,
    alternate: null,
    _debugSource: { fileName: 'src/components/ui/button.tsx', lineNumber: 40, columnNumber: 10 },
  }
  assert.equal(ui._testLocateFiber(unmountedStaleHost, 'button'), null)

  // Detached fiber with no HostRoot must abstain cleanly.
  const detached = {
    tag: 5,
    type: 'button',
    return: null,
    _debugSource: { fileName: 'src/orphan.tsx', lineNumber: 3, columnNumber: 1 },
  }
  assert.equal(ui._testLocateFiber(detached, 'button'), null)
})

test('react18-fiber keeps host vs composite strictly distinct and skips Emotion/Radix/React plumbing', async () => {
  const ui = await loadLocator()
  const { currentRoot } = makeHostRoot()

  const appFiber = { tag: 0, type: function App() {}, return: currentRoot }
  const portalFiber = { tag: 0, type: function PortalPage() {}, return: appFiber, _debugOwner: appFiber }
  const strictMode = { tag: 8, type: null, return: portalFiber }
  const buttonMemo = {
    tag: 14,
    type: {
      type: { displayName: 'Button', render: function ButtonRender() {} },
    },
    return: strictMode,
    _debugOwner: portalFiber,
    _debugSource: { fileName: '.\\src\\pages\\PortalPage.tsx', lineNumber: 53, columnNumber: 9 },
    memoizedProps: { 'data-testid': 'save-btn', variant: 'outline', disabled: false },
  }
  const innerForwardRef = {
    tag: 11,
    type: { displayName: 'Button', render: function ButtonRender() {} },
    return: buttonMemo,
    // No _debugSource on inner fiber — locator walks to outer memo carrying call-site _debugSource.
  }
  const emotionWrapper = {
    tag: 11,
    type: { displayName: 'Styled(button)', __emotion_base: 'button' },
    return: innerForwardRef,
    _debugSource: { fileName: 'src/components/ui/button.tsx', lineNumber: 38, columnNumber: 5 },
  }
  const emotionCssInternal = {
    tag: 0,
    type: { displayName: 'EmotionCssPropInternal' },
    return: emotionWrapper,
    _debugSource: { fileName: 'node_modules/@emotion/react/index.js', lineNumber: 1, columnNumber: 1 },
  }
  const radixSlot = {
    tag: 11,
    type: { displayName: 'SlotClone' },
    return: emotionCssInternal,
    _debugSource: { fileName: 'node_modules/@radix-ui/react-slot/index.js', lineNumber: 12, columnNumber: 3 },
  }
  const radixPrimitive = {
    tag: 11,
    type: { displayName: 'Primitive.button' },
    return: radixSlot,
    _debugSource: { fileName: 'node_modules/@radix-ui/react-primitive/index.js', lineNumber: 5, columnNumber: 2 },
  }
  const hostButton = {
    tag: 5,
    type: 'button',
    return: radixPrimitive,
    _debugSource: { fileName: './src/components/ui/button.tsx', lineNumber: 40, columnNumber: 10 },
  }

  const node = makeNode({ localName: 'button', fiber: hostButton })
  const res = ui.locateSource(node)

  assert.equal(res.provider, 'react18-fiber')
  assert.deepEqual(res.host, {
    file: 'src/components/ui/button.tsx',
    line: 40,
    column: 10,
    columnBase: 1,
    tagName: 'button',
  })
  assert.deepEqual(res.component, {
    name: 'Button',
    file: 'src/pages/PortalPage.tsx',
    line: 53,
    column: 9,
    columnBase: 1,
    props: { 'data-testid': 'save-btn', variant: 'outline', disabled: false },
    ownerChain: ['PortalPage', 'App'],
  })
})

test('react18-fiber sanitizes memoizedProps to bounded scalars only', async () => {
  const ui = await loadLocator()
  const { currentRoot } = makeHostRoot()

  const manyProps = {
    variant: 'outline',
    size: 'sm',
    disabled: true,
    tabIndex: 0,
    badNum: Number.NaN,
    infNum: Number.POSITIVE_INFINITY,
    longText: 'x'.repeat(250),
    onClick: () => {},
    ref: { current: null },
    key: 'btn-1',
    __source: { fileName: 'x' },
    dangerouslySetInnerHTML: { __html: '<b>no</b>' },
    children: { $$typeof: Symbol.for('react.element'), type: 'span', props: {} },
    userRecord: { email: 'secret@example.com' },
    items: ['a', 'b'],
  }
  for (let i = 0; i < 25; i++) manyProps[`extra${i}`] = `val-${i}`

  const comp = {
    tag: 0,
    type: function Button() {},
    return: currentRoot,
    _debugSource: { fileName: 'src/Page.tsx', lineNumber: 4, columnNumber: 3 },
    memoizedProps: manyProps,
  }
  const host = {
    tag: 5,
    type: 'button',
    return: comp,
    _debugSource: { fileName: 'src/components/ui/button.tsx', lineNumber: 10, columnNumber: 3 },
  }

  const res = ui._testLocateFiber(host, 'button')
  const props = res.component.props

  assert.equal(Object.keys(props).length, 16)
  assert.equal(props.variant, 'outline')
  assert.equal(props.size, 'sm')
  assert.equal(props.disabled, true)
  assert.equal(props.tabIndex, 0)
  assert.equal(props.longText.length, 160)
  assert.equal(Object.hasOwn(props, 'onClick'), false)
  assert.equal(Object.hasOwn(props, 'ref'), false)
  assert.equal(Object.hasOwn(props, 'key'), false)
  assert.equal(Object.hasOwn(props, '__source'), false)
  assert.equal(Object.hasOwn(props, 'dangerouslySetInnerHTML'), false)
  assert.equal(Object.hasOwn(props, 'children'), false)
  assert.equal(Object.hasOwn(props, 'userRecord'), false)
  assert.equal(Object.hasOwn(props, 'items'), false)
  assert.equal(Object.hasOwn(props, 'badNum'), false)
  assert.equal(Object.hasOwn(props, 'infNum'), false)
})

test('only the root host exposes Card props', async () => {
  const ui = await loadLocator()
  const { currentRoot } = makeHostRoot()
  const source = { fileName: 'src/Page.tsx', lineNumber: 2, columnNumber: 10 }
  const card = { tag: 0, type: function Card() {}, return: currentRoot, _debugSource: source }
  const div = { tag: 5, type: 'div', return: card, _debugSource: source }
  const copy = { tag: 5, type: 'p', return: div, _debugSource: source }
  assert.equal(ui._testLocateFiber(div).component.name, 'Card')
  assert.equal(ui._testLocateFiber(copy).component, null)
})
