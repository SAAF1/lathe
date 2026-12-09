(() => {
  // React 19 removed _debugSource. Its development builds keep each element's creation stack on
  // fiber._debugStack instead. This module only gathers a small, bounded request from the page world;
  // the local helper resolves frames against the bound app's own bundles and source files.
  const ui = window.LocalhostInspector
  const JSX_TAGS = new Set([0, 1, 5, 11, 14, 15, 26, 27])
  const FACTORY = /(?:^|\.)(?:jsxDEV|jsxs?|createElement)(?:\$?\d+)?$/
  const PLACEHOLDER = /(?:^|\.)UnknownOwner$/
  const FRAME = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?\s*$/
  const MAX_FIBERS = 16
  const MAX_KEYS = 40
  const MAX_KEY_LENGTH = 64
  const MAX_STRING = 200
  const MAX_URL = 400
  const MAX_SCRIPTS = 16
  const MAX_TREE_VISITS = 60_000
  const MAX_PAYLOAD = 40_000

  function names(type) {
    if (typeof type === 'string') return [type]
    if (!type || (typeof type !== 'function' && typeof type !== 'object')) return []
    const found = [type.displayName, type.name, type.render?.displayName, type.render?.name, type.type?.displayName, type.type?.name]
    return [...new Set(found.filter(name => typeof name === 'string' && name && name.length <= 80))].slice(0, 4)
  }

  // Only same-origin script paths and bundler module ids leave the page. The helper rebuilds every
  // fetch against the bound app origin itself.
  function portableUrl(raw) {
    if (typeof raw !== 'string' || raw.length > 2048) return null
    if (/^webpack(?:-internal)?:\/\//.test(raw)) return raw.length <= MAX_URL ? raw : null
    try {
      const url = new URL(raw)
      if (url.origin !== location.origin) return null
      const path = url.pathname + url.search
      return path.length <= MAX_URL ? path : null
    } catch { return null }
  }

  function parseFrames(stack) {
    const frames = []
    for (const line of stack.split('\n', 12).slice(1)) {
      const match = FRAME.exec(line)
      if (match) frames.push({ fn: match[1] ?? null, url: match[2], line: Number(match[3]), column: Number(match[4]) })
    }
    return frames
  }

  // The first frames belong to the JSX factory that created the element. The next frame is the
  // immediate creator. Deeper frames are never sent: they belong to React's render loop, not the call site.
  function creatorFrame(debugStack) {
    const stack = typeof debugStack?.stack === 'string' ? debugStack.stack : null
    if (!stack) return { frame: null, reason: 'no-creator-stack' }
    const frames = parseFrames(stack)
    if (frames.slice(0, 3).some(frame => PLACEHOLDER.test(frame.fn ?? ''))) return { frame: null, placeholder: true }
    let index = 0
    while (index < frames.length && index < 3 && FACTORY.test(frames[index].fn ?? '')) index++
    if (index === 0) return { frame: null, reason: 'unrecognized-jsx-factory' }
    const creator = frames[index]
    if (!creator) return { frame: null, reason: 'no-creator-stack' }
    const url = portableUrl(creator.url)
    if (!url) return { frame: null, reason: 'cross-origin-script' }
    return { frame: { fn: creator.fn ? creator.fn.slice(0, 120) : null, url, line: creator.line, column: creator.column } }
  }

  function encode(key, value) {
    if (value === null || value === undefined) return null
    if (typeof value === 'string') return value.length <= MAX_STRING ? value : { $: 'long' }
    if (typeof value === 'boolean') return value
    if (typeof value === 'number') return Number.isFinite(value) ? value : { $: 'object' }
    if (typeof value === 'function') return { $: 'fn' }
    if (key === 'children' && Array.isArray(value) && value.every(item => typeof item === 'string' || typeof item === 'number')) {
      const text = value.join('')
      return text.length <= MAX_STRING ? text : { $: 'long' }
    }
    return { $: 'object' }
  }

  function shallowProps(props, budget) {
    const out = {}
    if (!props || typeof props !== 'object') return { props: out, truncated: false }
    let used = 0
    let count = 0
    for (const key of Object.keys(props)) {
      const value = encode(key, props[key])
      const cost = key.length + (typeof value === 'string' ? value.length : 12)
      if (count >= MAX_KEYS || key.length > MAX_KEY_LENGTH || used + cost > budget) return { props: out, truncated: true }
      out[key] = value
      used += cost
      count++
    }
    return { props: out, truncated: false }
  }

  function eligible(fiber) {
    if (!JSX_TAGS.has(fiber.tag)) return Boolean(fiber._debugStack)
    // The inner fiber of React.memo(Component) is created by React, not by an element.
    return Boolean(fiber._debugStack) || fiber.return?.tag !== 14
  }

  function frameKey(frame) {
    return frame ? frame.url + ':' + frame.line + ':' + frame.column : null
  }

  // Count rendered fibers created by the same JSX call site (for example rows of one .map()).
  function repeatedCounts(rootFiber, entries) {
    const wanted = new Map()
    for (const entry of entries) {
      const key = frameKey(entry.frame)
      if (!key) continue
      if (!wanted.has(entry.type)) wanted.set(entry.type, new Map())
      wanted.get(entry.type).set(key, 0)
    }
    if (!wanted.size) return
    const pending = [rootFiber.child]
    let visits = 0
    while (pending.length) {
      const fiber = pending.pop()
      if (!fiber) continue
      if (++visits > MAX_TREE_VISITS) return
      const keys = wanted.get(fiber.type)
      if (keys) {
        const key = frameKey(creatorFrame(fiber._debugStack).frame)
        if (keys.has(key)) keys.set(key, keys.get(key) + 1)
      }
      pending.push(fiber.sibling, fiber.child)
    }
    for (const entry of entries) {
      const count = wanted.get(entry.type)?.get(frameKey(entry.frame))
      if (count) entry.repeatedCount = count
    }
  }

  const HMR_SCRIPT = /\.hot-update\.[cm]?js(?:$|\?)|(?:^|[?&])t=\d+/i
  const RESOURCE_BUFFER_DEFAULT = 250

  function scriptInfo() {
    const resources = performance.getEntriesByType('resource')
    const resourceUrls = []
    for (const entry of resources) if (entry.initiatorType === 'script') resourceUrls.push(entry.name)
    const tagUrls = []
    for (const script of document.scripts) if (script.src) tagUrls.push(script.src)
    const all = [...resourceUrls, ...tagUrls]
    const hmrObserved = all.some(url => HMR_SCRIPT.test(url))
    const bufferFull = resources.length >= RESOURCE_BUFFER_DEFAULT
    const paths = []
    const add = url => {
      const path = portableUrl(url)
      if (path && path.startsWith('/') && !path.startsWith('/__inspector-flow/') && !paths.includes(path)) paths.push(path)
    }
    // Keep newest resource chunks first (for HMR), while always preserving <script> tag entries
    // so long sessions with >16 hot updates never evict the main bundle.
    const tagPaths = []
    for (const url of [...tagUrls].reverse()) {
      const path = portableUrl(url)
      if (path && path.startsWith('/') && !path.startsWith('/__inspector-flow/') && !tagPaths.includes(path)) tagPaths.push(path)
    }
    const resourceBudget = Math.max(0, MAX_SCRIPTS - tagPaths.length)
    for (const url of [...resourceUrls].reverse()) {
      if (paths.length >= resourceBudget) break
      add(url)
    }
    for (const path of tagPaths) if (!paths.includes(path)) paths.push(path)
    return { scripts: paths.slice(0, MAX_SCRIPTS), stalePositions: hmrObserved || bufferFull }
  }

  function ownerNames(fiber) {
    const owners = []
    for (let owner = fiber._debugOwner, hops = 0; owner && owners.length < 6 && hops < 50; owner = owner._debugOwner, hops++) {
      const name = names(owner.type)[0]
      if (name && owners.at(-1) !== name) owners.push(name)
    }
    return owners
  }

  function sourceStackRequest(node) {
    const { findFiberOnNode, findHostRoot, resolveCommittedFiber, committedPath } = ui.reactFibers ?? {}
    const raw = findFiberOnNode?.(node)
    const fiber = raw && resolveCommittedFiber(raw)
    // React 18 and production builds have no _debugStack field; the synchronous providers own those.
    if (!fiber || !('_debugStack' in fiber)) return null
    const committedRoot = findHostRoot(fiber)?.stateNode?.current
    if (!committedRoot) return null
    const path = committedPath(fiber, committedRoot)
    const chain = path ? path.slice(0, -1) : []
    if (!path) for (let cur = fiber; cur && cur.tag !== 3 && chain.length < 500; cur = cur.return) chain.push(cur)
    const entries = []
    for (const current of chain) {
      if (!eligible(current)) continue
      const { props, truncated } = shallowProps(current.memoizedProps, entries.length < 4 ? 1600 : 600)
      const stack = creatorFrame(current._debugStack)
      entries.push({ type: current.type, tag: current.tag, names: names(current.type),
        key: typeof current.key === 'string' ? current.key.slice(0, 80) : null, props,
        ...(truncated ? { propsTruncated: true } : {}), frame: stack.frame,
        ...(stack.placeholder ? { placeholder: true } : {}), ...(stack.reason ? { reason: stack.reason } : {}) })
      if (entries.length >= MAX_FIBERS) break
    }
    if (!entries.length) return null
    repeatedCounts(committedRoot, entries)
    const { scripts, stalePositions } = scriptInfo()
    const request = { version: 1, fibers: entries.map(({ type, ...entry }) => entry), owners: ownerNames(fiber),
      ...(stalePositions ? { stalePositions: true } : {}) }
    if (entries.some(entry => /^webpack/.test(entry.frame?.url ?? ''))) request.scripts = scripts
    while (JSON.stringify(request).length > MAX_PAYLOAD && request.fibers.length > 1) {
      request.fibers.pop()
      request.truncated = true
    }
    return request
  }

  ui.sourceStackRequest = sourceStackRequest
})()
