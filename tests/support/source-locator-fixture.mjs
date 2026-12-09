import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const locatorPath = new URL('../../extension/source-locator.js', import.meta.url)

const plain = value => (value === null || value === undefined ? value : structuredClone(value))

export async function loadLocator() {
  const code = await readFile(locatorPath, 'utf8')
  const win = {}
  const context = vm.createContext({ window: win })
  vm.runInContext(code, context, { filename: 'extension/source-locator.js' })
  return {
    locateSource: (node, opts) => plain(win.LocalhostInspector.locateSource(node, opts)),
    _testLocateFiber: (fiber, tagName) => plain(win.LocalhostInspector._testLocateFiber(fiber, tagName)),
  }
}

export function makeHostRoot() {
  const fiberRoot = { current: null }
  const currentRoot = { tag: 3, stateNode: fiberRoot, return: null, alternate: null }
  fiberRoot.current = currentRoot
  return { fiberRoot, currentRoot }
}

export function makeNode({ localName = 'button', attrs = {}, fiber = null } = {}) {
  const node = {
    localName,
    getAttribute: name => (Object.hasOwn(attrs, name) ? attrs[name] : null),
  }
  if (fiber) node.__reactFiber$test123 = fiber
  return node
}

// Load the page-world locator modules in the Inspector's injection order.
export async function loadPageModules({ origin = 'http://localhost:5173', scripts = [] } = {}) {
  const win = {}
  const context = vm.createContext({
    window: win, location: { origin }, URL, JSON, Promise, setTimeout, clearTimeout,
    performance: { getEntriesByType: () => scripts.map(name => ({ initiatorType: 'script', name })) },
    document: { scripts: [] },
  })
  for (const file of ['source-locator.js', 'source-stack.js', 'remote-source.js']) {
    const code = await readFile(new URL('../../extension/' + file, import.meta.url), 'utf8')
    vm.runInContext(code, context, { filename: 'extension/' + file })
  }
  return win.LocalhostInspector
}
