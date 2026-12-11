(() => {
  // Read-only React 19 source lookup through the local helper. Results belong to one selected node and
  // one generation; every inspector action ends the generation so the next lookup reads fresh bundles.
  const ui = window.LocalhostInspector
  const relativeLocation = /^(?![/\\]|[a-zA-Z]:)(?!.*\.\.)[^:\s][^:]*\.[jt]sx:\d+:\d+$/
  const modes = new Set(['jsxdev-literal', 'source-map', 'props-only'])
  let generation = 0
  const results = new WeakMap()

  function ensure(node, send) {
    if (!node?.isConnected || typeof send !== 'function') return null
    const known = results.get(node)
    if (known?.generation === generation) return known.promise
    if (ui.locateSource?.(node)) return null
    const request = ui.sourceStackRequest?.(node)
    if (!request) return null
    const entry = { generation, value: null }
    entry.promise = Promise.resolve(send({ type: 'locateSource', request }))
      .then(value => { entry.value = value && typeof value === 'object' ? value : null }, () => { entry.value = null })
      .then(() => entry.value)
    results.set(node, entry)
    return entry.promise
  }

  function peek(node) {
    const known = results.get(node)
    return known?.generation === generation ? known.value : null
  }

  async function settle(node, send, timeoutMs = 2500) {
    const pending = ensure(node, send)
    if (!pending) return
    let timer
    await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, timeoutMs) })])
    clearTimeout(timer)
  }

  function invalidate() { generation++ }

  // Journal fields for a located element. A unique match records sourceLocation; several matches record
  // candidates only and never a single sourceLocation.
  function journalFields(result) {
    if (!result?.located || !modes.has(result.mode) || typeof result.sourcePath !== 'string') return {}
    const locator = { provider: 'react19-stack', mode: result.mode }
    if (Number.isSafeInteger(result.hop) && result.hop >= 0 && result.hop <= 16) locator.hop = result.hop
    if (Number.isSafeInteger(result.repeatedCount) && result.repeatedCount > 0) locator.repeatedCount = result.repeatedCount
    if (result.inMap === true) locator.inMap = true
    const format = candidate => result.sourcePath + ':' + candidate.line + ':' + candidate.column
    if (result.ambiguous) {
      const candidates = (result.candidates ?? []).map(format).filter(value => value.length <= 260 && relativeLocation.test(value)).slice(0, 8)
      if (candidates.length < 2) return {}
      return { sourceLocator: { ...locator, ambiguous: true, candidates, candidateCount: Math.max(result.candidateCount ?? 0, candidates.length) } }
    }
    const sourceLocation = format(result)
    if (sourceLocation.length > 260 || !relativeLocation.test(sourceLocation)) return {}
    const expectedTag = typeof result.tag === 'string' && /^[a-zA-Z][a-zA-Z0-9._-]{0,60}$/.test(result.tag) ? result.tag : undefined
    return { sourceLocation, sourceColumnBase: 1, ...(expectedTag ? { expectedTag } : {}), sourceLocator: locator }
  }

  // A component call site that may offer prop dropdowns: one unique, non-repeated match whose climb began at
  // the selected host and crossed no other host element (hop >= 1), so the selection is that component's root.
  function callSite(result) {
    if (!result?.located || result.ambiguous || result.inMap || !modes.has(result.mode) || typeof result.sourcePath !== 'string') return null
    if (!Number.isSafeInteger(result.hop) || result.hop < 1 || result.hop > 16 || result.columnBase !== 1) return null
    if (typeof result.tag !== 'string' || !/^[A-Z][\w$]{0,60}(?:\.[A-Za-z_$][\w$]{0,60})*$/.test(result.tag)) return null
    const location = result.sourcePath + ':' + result.line + ':' + result.column
    if (location.length > 260 || !relativeLocation.test(location)) return null
    return { file: result.sourcePath, line: result.line, column: result.column, columnBase: 1, componentName: result.tag }
  }

  // Live scalar props of the located component fiber, read fresh from the committed tree.
  function liveProps(node) {
    const hop = peek(node)?.hop
    if (!node?.isConnected || !Number.isSafeInteger(hop)) return null
    return ui.sourceStackRequest?.(node)?.fibers?.[hop]?.props ?? null
  }

  // A read-only Component note for refusals the user can act on. It never yields a call site or sourceLocation.
  function notice(result) {
    if (result?.located !== false) return null
    if (result.reason === 'unsupported-host') return { name: 'Component', description: 'Open via Proxy to edit component settings' }
    if (result.reason !== 'inner-library-element') return null
    const raw = typeof result.enclosingName === 'string' && /^[A-Z][\w$.]{0,60}$/.test(result.enclosingName) ? result.enclosingName : null
    // Strip MUI's internal Styled wrapper naming (e.g. MuiListItemTextRoot -> ListItemText) for display only.
    const name = raw ? raw.replace(/^Mui([A-Z][\w]*)Root$/, '$1') : null
    return { name: name ?? 'Component', description: 'Part of ' + (name ?? 'a component') + ' — press Shift+Enter to edit' }
  }

  ui.remoteSource = { ensure, peek, settle, invalidate, journalFields, callSite, liveProps, notice }
})()
