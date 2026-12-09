(() => {
  const ui = (window.LocalhostInspector = window.LocalhostInspector || {})
  const VITE_TAG_RE = /^([^:\s][^:]*\.[jt]sx):(\d+)(?::(\d+))?$/
  const COMPOSITE_TAGS = new Set([0, 1, 2, 11, 14, 15])
  const SKIPPED_NAMES = new Set([
    'Fragment', 'Context.Provider', 'Context.Consumer', 'Provider', 'Consumer',
    'Suspense', 'StrictMode', 'Profiler', 'EmotionCssPropInternal',
    'WithEmotionCache', 'Slot', 'SlotClone', 'Primitive',
  ])
  const SKIPPED_PATTERNS = [/^Styled\(/, /^styled\./i, /^Primitive\./, /^Context\.(Provider|Consumer)$/]
  const SKIPPED_PROP_KEYS = new Set(['ref', 'key', '__source', '__self', 'dangerouslySetInnerHTML'])
  const MAX_HOPS = 500
  const MAX_SIBLING_VISITS = 50_000
  const MAX_PROPS = 16
  const MAX_STRING_LEN = 160
  const MAX_OWNERS = 6

  function normalizeFileName(raw) {
    if (typeof raw !== 'string') return null
    const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')
    return cleaned || null
  }

  function extractDebugSource(fiber) {
    const src = fiber?._debugSource
    if (!src || typeof src !== 'object') return null
    const file = normalizeFileName(src.fileName)
    const line = Number(src.lineNumber)
    if (!file || !Number.isSafeInteger(line) || line < 1) return null
    const rawCol = src.columnNumber
    const col = rawCol === undefined || rawCol === null ? null : Number(rawCol)
    const column = col !== null && Number.isSafeInteger(col) && col >= 0 ? col : null
    return { file, line, column }
  }

  function findHostRoot(fiber) {
    let cur = fiber
    let hops = 0
    while (cur && hops < MAX_HOPS) {
      if (cur.tag === 3 && cur.stateNode && cur.stateNode.current) return cur
      cur = cur.return
      hops++
    }
    return null
  }

  // Return pointers inside a bailed-out subtree can lead to the previous copy of an ancestor, including
  // the previous HostRoot. Walk down from the committed HostRoot instead: at each level accept the recorded
  // ancestor or its alternate, and only through committed child/sibling links. The result lists the
  // committed copies from the fiber up to the HostRoot, or null when the fiber is no longer rendered.
  function committedPath(fiber, committedRoot) {
    const chain = []
    let cur = fiber
    while (cur && cur.tag !== 3 && chain.length < MAX_HOPS) {
      chain.push(cur)
      cur = cur.return
    }
    if (!cur || cur.tag !== 3 || (cur !== committedRoot && cur !== committedRoot.alternate)) return null
    const path = [committedRoot]
    let visits = 0
    for (let i = chain.length - 1; i >= 0; i--) {
      const wanted = chain[i]
      let child = path[0].child
      while (child && child !== wanted && (!wanted.alternate || child !== wanted.alternate)) {
        if (++visits > MAX_SIBLING_VISITS) return null
        child = child.sibling
      }
      if (!child) return null
      path.unshift(child)
    }
    return path
  }

  function resolveCommittedFiber(fiber) {
    if (!fiber || typeof fiber !== 'object') return null
    const root = findHostRoot(fiber)
    if (!root) return null
    const committedRoot = root.stateNode.current
    if (root === committedRoot) return fiber
    if (committedRoot.alternate && root === committedRoot.alternate) {
      const alt = fiber.alternate
      if (alt && findHostRoot(alt) === committedRoot) return alt
      // A single-copy fiber (or one whose alternate also leads to the previous root) is current only
      // when the committed tree still reaches it. Unmounted and pending fibers are not reachable.
      return committedPath(fiber, committedRoot)?.[0] ?? null
    }
    return null
  }

  function getComponentName(fiber) {
    if (!fiber || !COMPOSITE_TAGS.has(fiber.tag)) return null
    const type = fiber.type
    if (!type || typeof type === 'string') return null
    if (typeof type === 'function') return type.displayName || type.name || null
    if (typeof type === 'object') {
      if (type.__emotion_base) return null
      if (typeof type.displayName === 'string' && type.displayName) return type.displayName
      if (type.render) return type.render.displayName || type.render.name || null
      if (type.type) {
        const inner = type.type
        if (typeof inner === 'function') return inner.displayName || inner.name || null
        if (inner && typeof inner === 'object') {
          return inner.displayName || inner.render?.displayName || inner.render?.name || null
        }
      }
    }
    return null
  }

  function isSkippedComponent(fiber, name) {
    if (!name || SKIPPED_NAMES.has(name)) return true
    if (fiber.type && typeof fiber.type === 'object' && fiber.type.__emotion_base) return true
    return SKIPPED_PATTERNS.some(pattern => pattern.test(name))
  }

  function extractScalarProps(memoizedProps) {
    if (!memoizedProps || typeof memoizedProps !== 'object') return {}
    const out = {}
    let count = 0
    for (const key of Object.keys(memoizedProps)) {
      if (count >= MAX_PROPS) break
      if (SKIPPED_PROP_KEYS.has(key) || key.startsWith('__')) continue
      const val = memoizedProps[key]
      if (typeof val === 'string') {
        out[key] = val.length > MAX_STRING_LEN ? val.slice(0, MAX_STRING_LEN) : val
        count++
      } else if (typeof val === 'boolean') {
        out[key] = val
        count++
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        out[key] = val
        count++
      }
    }
    return out
  }

  function collectOwnerChain(compositeFiber) {
    const names = []
    let cur = compositeFiber._debugOwner || compositeFiber.return
    const useOwner = Boolean(compositeFiber._debugOwner)
    let hops = 0
    while (cur && names.length < MAX_OWNERS && hops < MAX_HOPS) {
      const name = getComponentName(cur)
      if (name && !isSkippedComponent(cur, name) && names[names.length - 1] !== name) {
        names.push(name)
      }
      cur = useOwner ? cur._debugOwner : cur.return
      hops++
    }
    return names
  }

  function locateFromFiber(rawFiber, tagName = '') {
    const committed = resolveCommittedFiber(rawFiber)
    if (!committed) return null

    const hostSrc = extractDebugSource(committed)
    const host = hostSrc
      ? { file: hostSrc.file, line: hostSrc.line, column: hostSrc.column, columnBase: 1, tagName: tagName || (typeof committed.type === 'string' ? committed.type : '') }
      : null

    let composite = null
    let cur = committed.return
    let hops = 0
    while (cur && hops < MAX_HOPS) {
      if (cur.tag === 5) break
      const name = getComponentName(cur)
      if (name && !isSkippedComponent(cur, name)) {
        const compSrc = extractDebugSource(cur)
        if (compSrc) {
          composite = {
            name,
            file: compSrc.file,
            line: compSrc.line,
            column: compSrc.column,
            columnBase: 1,
            props: extractScalarProps(cur.memoizedProps),
            ownerChain: collectOwnerChain(cur),
          }
          break
        }
      }
      cur = cur.return
      hops++
    }

    if (!host && !composite) return null
    return { provider: 'react18-fiber', host, component: composite }
  }

  function findFiberOnNode(node) {
    if (!node || typeof node !== 'object') return null
    for (const key of Object.keys(node)) {
      if (key.startsWith('__reactFiber$')) return node[key]
    }
    return null
  }

  function viteTagProvider(node) {
    if (!node || typeof node.getAttribute !== 'function') return null
    const raw = node.getAttribute('data-inspector-source')
    if (typeof raw !== 'string') return null
    const match = VITE_TAG_RE.exec(raw.trim())
    if (!match) return null
    const line = Number.parseInt(match[2], 10)
    const column = match[3] !== undefined ? Number.parseInt(match[3], 10) : null
    if (!Number.isSafeInteger(line) || line < 1) return null
    return {
      provider: 'vite-tag',
      file: match[1],
      line,
      column,
      columnBase: 0,
      tagName: node.localName || '',
    }
  }

  function react18FiberProvider(node) {
    const fiber = findFiberOnNode(node)
    if (!fiber) return null
    return locateFromFiber(fiber, node.localName || '')
  }

  const providers = {
    'vite-tag': viteTagProvider,
    'react18-fiber': react18FiberProvider,
  }
  const DEFAULT_ORDER = ['vite-tag', 'react18-fiber']

  function locateSource(node, options = {}) {
    if (!node) return null
    const order = Array.isArray(options.providers) && options.providers.length ? options.providers : DEFAULT_ORDER
    for (const name of order) {
      const fn = typeof name === 'function' ? name : providers[name]
      if (!fn) continue
      const result = fn(node, options)
      if (result) return result
    }
    return null
  }

  ui.locateSource = locateSource
  ui._testLocateFiber = locateFromFiber
  // Shared with source-stack.js, which builds the React 19 owner-stack request in the page world.
  ui.reactFibers = { findFiberOnNode, findHostRoot, resolveCommittedFiber, committedPath }
})()
