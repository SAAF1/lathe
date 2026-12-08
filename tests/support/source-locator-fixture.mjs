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
