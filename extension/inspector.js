(() => {
  if (!window.phaseABridge) return
  const dock = window.localhostInspectorDock
  // The extension and the built-in editor can request the same document.
  // Keep the mounted editor, along with its selection, when it already owns this dock.
  if (dock && !document.dispatchEvent(new Event('check-workspace-inspector', { cancelable: true }))) return
  const ui = window.LocalhostInspector
  const { host, root, panel, setOpen, get } = ui.createPanel()
  if (dock) document.addEventListener('check-workspace-inspector', event => {
    if (dock.firstElementChild === host && host.isConnected) event.preventDefault()
  })
  const isCanvasExpanded = window.localhostInspectorIsCanvasExpanded
  const usePopover = () => Boolean(dock?.hasAttribute('data-workspace-toolbar')) && !dock.hasAttribute('data-inspector-open')
  const selection = ui.createSelection({
    host, panel, get,
    relatedPadding: () => paddingOutlineMembers,
    onHover(node) {
      if (host.isConnected && host.hasAttribute('data-workspace-toolbar')) {
        (node || document).dispatchEvent(new Event('workspace-inspector-hover', { bubbles: true, composed: true }))
      }
    },
    onSelect: () => {
      if (!host.isConnected) return
      renderSelection()
      if (host.hasAttribute('data-workspace-toolbar')) {
        const target = selection.current?.isConnected ? selection.current : document
        ui.dispatchNodeList(target, 'workspace-inspector-selection', selection.group)
      }
    },
    inspect: () => editsUI.showDesign(),
    openPanel: () => setOpen(true, usePopover()),
  })
  let discovered
  let componentRead = 0
  let hasOlderComponentOverrides = false
  let currentComponent
  let catalogRequest
  async function getCatalog(refresh) {
    if (!refresh && discovered && !catalogRequest) return discovered
    catalogRequest ??= send({ type: 'variablesCatalog' }).then(result => {
      discovered = result
      return result
    }).catch(() => discovered).finally(() => { catalogRequest = null })
    return catalogRequest
  }
  const directPropReasons = {
    'uses-spread-props': 'Controlled by a parent component — ask a dev or edit in code.',
    'dynamic-prop-expression': 'Set dynamically by app data — can’t be changed here.',
    'inside-repeated-map': 'Part of a repeated list — edit in code to change all items.',
    'shared-ui-primitive': 'Part of your shared library — select where it’s used on the page instead.',
    'protected-root': 'Part of your shared library — edit where it’s used instead.',
    'protected-ui-root': 'Part of your shared library — edit where it’s used instead.',
    'not-fast-refresh-safe': 'Can’t live-update this file safely — edit in code.',
    'unresolved-component-import': 'Couldn’t find this component’s options — edit in code.',
    'unverified-component-options': 'Options aren’t available for this component here.',
    'jsx-element-not-found': 'This file changed — click the element again to refresh.',
    'stale-file-version': 'This file changed — click the element again to refresh.',
    'stale-prop-value': 'This file changed — click the element again to refresh.',
    'component-tag-mismatch': 'This file changed — click the element again to refresh.',
    'invalid-prop-value': 'Keep text to one line (up to 500 characters).',
  }
  const directReadOnlyLabels = {
    'uses-spread-props': 'Controlled by parent',
    'dynamic-prop-expression': 'Set by app data',
    'inside-repeated-map': 'Repeated list item',
    'protected-ui-root': 'Shared component',
    'not-fast-refresh-safe': 'Edit in code',
    'jsx-element-not-found': 'File updated — reselect to edit',
    'component-tag-mismatch': 'File updated — reselect to edit',
    'unresolved-component-import': 'Edit in code',
  }
  const directBlockedSummaryReasons = new Set(['protected-ui-root', 'not-fast-refresh-safe', 'jsx-element-not-found', 'component-tag-mismatch'])
  let directSourceDirty = false
  // The selected element's own component call site: React 18 _debugSource, or (React 19) a unique owner-stack
  // match that remote-source.js verified as this element's root host. Never ambiguous or inside .map().
  function react18CallSite(node) {
    const located = typeof ui.locateSource === 'function' ? ui.locateSource(node) : null
    const comp = located?.provider === 'react18-fiber' ? located.component : null
    if (!comp?.name || !comp.file) return null
    return { file: comp.file, line: comp.line, column: comp.column, columnBase: comp.columnBase ?? 1, componentName: comp.name }
  }
  const liveCallSite = node => react18CallSite(node) ?? ui.remoteSource?.callSite(ui.remoteSource.peek(node)) ?? null
  const sameCallSite = (a, b) => Boolean(a && b) && a.file === b.file && a.line === b.line && a.column === b.column &&
    a.columnBase === b.columnBase && a.componentName === b.componentName
  const liveComponentProps = node => ui.locateSource?.(node)?.component?.props ?? ui.remoteSource?.liveProps(node) ?? null
  const booleanOptions = [{ value: true, label: 'True' }, { value: false, label: 'False' }]
  // Text props proven visible on a selected element stay editable after a save changes or clears the page text.
  const provenTextProps = new WeakMap()
  async function inspectDirectSourceComponent(node) {
    let callSite = react18CallSite(node)
    let remote = false
    if (!callSite) {
      // React 19: the owner-stack lookup and TypeScript options hydrate off the write queue; stale replies are dropped.
      await ui.remoteSource?.ensure(node, send)
      callSite = ui.remoteSource?.callSite(ui.remoteSource.peek(node)) ?? null
      remote = true
      const notice = !callSite && node.isConnected ? ui.remoteSource?.notice(ui.remoteSource.peek(node)) : null
      if (notice) return { id: 'notice', ...notice, remote, properties: [] }
    }
    if (!callSite || !node.isConnected) return null
    const comp = { name: callSite.componentName, file: callSite.file, line: callSite.line, column: callSite.column }
    const site = await send({ type: 'inspectComponentCallSite', request: callSite }).catch(() => null)
    if (!site) return null
    if (!site.ok) {
      if (!directBlockedSummaryReasons.has(site.reason)) return null
      return {
        id: comp.file + ':' + comp.line + ':' + comp.column,
        name: comp.name,
        library: comp.file + ':' + comp.line,
        directSource: true, remote,
        description: directReadOnlyLabels[site.reason] ?? 'Read only',
        callSite,
        properties: [],
      }
    }
    if (!site.fileSha256) return null
    const siteBlock = sourceApplyUI && !sourceApplyUI.isSupported() ? 'Read-only preview'
      : site.reason ? directReadOnlyLabels[site.reason] ?? 'Read only' : null
    const properties = []
    for (const [id, prop] of Object.entries(site.props)) {
      const unavailableReason = siteBlock ?? (prop.reason && (directReadOnlyLabels[prop.reason] ?? 'Read only'))
      if (unavailableReason && prop.authored === 'omitted') continue
      if (prop.text === true) {
        const provenKey = callSite.file + '\0' + callSite.componentName + '\0' + id
        const proven = provenTextProps.get(node) ?? new Set()
        if (!proven.has(provenKey) && !ui.textEditing?.shows?.(node, prop.value)) continue
        provenTextProps.set(node, proven.add(provenKey))
        properties.push({ id, value: prop.value, rawValue: prop.value, authored: prop.authored, text: true, unavailableReason, options: [] })
        continue
      }
      const value = prop.authored === 'omitted' ? prop.defaultValue : prop.value
      // An unknown boolean default (TypeScript-only options) shows Default and offers explicit True and False.
      const unknownBoolean = value === undefined && prop.options?.length === 2 && prop.options.includes(true) && prop.options.includes(false)
      properties.push({
        id, value, rawValue: prop.value, authored: prop.authored, unavailableReason,
        options: unknownBoolean ? booleanOptions : prop.options, validOptions: prop.options,
        ...(prop.fixedStyle ? { fixedStyle: prop.fixedStyle } : {}),
      })
    }
    properties.sort((a, b) => Number(a.authored === 'omitted') - Number(b.authored === 'omitted') ||
      Number(typeof a.value === 'boolean') - Number(typeof b.value === 'boolean'))
    if (!properties.length && !siteBlock) return null
    return {
      id: comp.file + ':' + comp.line + ':' + comp.column,
      name: comp.name,
      library: comp.file + ':' + comp.line,
      directSource: true, remote, description: properties.length ? null : siteBlock,
      callSite: { ...callSite, fileSha256: site.fileSha256 },
      properties,
    }
  }
  // keep: leave the current component in place while a background refresh runs (React 19 lookups can take a
  // moment); a refresh that finds nothing clears it.
  async function inspectSelectedComponent(node, route, { keep = false } = {}) {
    const request = ++componentRead
    const kept = keep ? currentComponent : null
    currentComponent = kept
    if (!node?.isConnected) {
      currentComponent = null
      return
    }
    let component
    if (node.hasAttribute('data-inspector-component')) {
      const registered = await ui.inspectComponent(node, route)
      if (registered) component = { ...registered, properties: [
        ...registered.properties, ...registered.slots.map(slot => ({ ...slot, registeredSlot: true })),
      ] }
    }
    if (!component && node.hasAttribute('data-inspector-instance')) {
      const live = ui.sourceComponentRequest(node, { type: 'inspect' })
      if (live?.source === node.getAttribute('data-inspector-source') && live.id === node.getAttribute('data-inspector-instance')) {
        component = { ...live, sourcePreview: true }
      }
    }
    if (!component) component = await inspectDirectSourceComponent(node)
    if (request !== componentRead || node !== selection.current || !node.isConnected || route !== currentRoute) return
    if (!component) {
      if (kept) {
        currentComponent = null
        renderFields({ keepPopup: true })
      }
      return
    }
    directSourceDirty = false
    currentComponent = component
    renderFields({ keepPopup: true })
  }
  async function previewComponentProperty(node, component, property, next, reset = false) {
    const path = currentRoute
    const version = activeRouteVersion
    const selectedVersion = selectionVersion
    const stillSelected = () => selectedVersion === selectionVersion && selection.current === node &&
      node.isConnected && !comparing && isCurrentRoute(path, version)
    if (!stillSelected()) {
      throw Error('Select the component again before changing its preview.')
    }
    if (component.directSource) {
      let activeComponent = component
      let activeProp = property
      const site = liveCallSite(node)
      const siteChanged = !sameCallSite(site, component.callSite)
      const liveProps = liveComponentProps(node)
      const liveMismatch = liveProps && (property.authored === 'present'
        ? liveProps[property.id] !== property.rawValue
        : Object.hasOwn(liveProps, property.id))
      if (siteChanged || directSourceDirty || liveMismatch) {
        await inspectSelectedComponent(node, path)
        if (siteChanged || !stillSelected() || !currentComponent?.directSource ||
            !sameCallSite(site, currentComponent.callSite) || !sameCallSite(liveCallSite(node), component.callSite)) {
          throw Error('The selected component changed. Review its properties and try again.')
        }
        activeComponent = currentComponent
        activeProp = activeComponent.properties.find(item => item.id === property.id)
        if (!activeProp || activeProp.unavailableReason) return
      }
      if (activeProp.authored === 'present' && activeProp.rawValue === next) return
      const result = await send({
        type: 'applyComponentProp',
        request: {
          ...activeComponent.callSite,
          prop: activeProp.id,
          authored: activeProp.authored,
          ...(activeProp.authored === 'present' ? { before: activeProp.rawValue } : {}),
          requested: next,
          ...(activeProp.validOptions?.length ? { validOptions: activeProp.validOptions } : {}),
        },
      })
      if (result?.ok && !result.applied) return
      if (!result?.applied) {
        throw Error(directPropReasons[result?.reason] || result?.reason || 'Could not update component prop.')
      }
      await sourceApplyUI?.checkStatus({ clearError: true })
      const matchesLive = () => {
        const liveProps = liveComponentProps(node)
        return Boolean(liveProps && (liveProps[property.id] === next ||
          (result.authored === 'omitted' && !Object.hasOwn(liveProps, property.id))))
      }
      const deadline = performance.now() + 600
      let synced = false
      while (node.isConnected && performance.now() < deadline) {
        if (matchesLive()) { synced = true; break }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      if (selection.current === node && node.isConnected && isCurrentRoute(path, version)) {
        await inspectSelectedComponent(node, path)
        if (!synced && liveComponentProps(node)) {
          // Give slower bundlers (Webpack/Next) up to 2.5s before surfacing a reload hint, and clear it if it lands.
          const reloadHint = 'Saved, but the page hasn’t updated — try reloading.'
          void (async () => {
            const slowDeadline = performance.now() + 1900
            while (selection.current === node && node.isConnected && isCurrentRoute(path, version) && performance.now() < slowDeadline) {
              if (matchesLive()) { await inspectSelectedComponent(node, path); return }
              await new Promise(resolve => setTimeout(resolve, 100))
            }
            if (selection.current !== node || !node.isConnected || !isCurrentRoute(path, version) || matchesLive()) return
            status(reloadHint)
            const clearDeadline = performance.now() + 3000
            while (selection.current === node && node.isConnected && isCurrentRoute(path, version) && performance.now() < clearDeadline) {
              if (matchesLive()) {
                if (get('status')?.textContent === reloadHint) status('')
                await inspectSelectedComponent(node, path)
                return
              }
              await new Promise(resolve => setTimeout(resolve, 150))
            }
          })()
        }
      }
      return
    }
    const kind = component.sourcePreview ? 'source' : 'slot'
    if (kind === 'slot' && !property.registeredSlot) throw Error('The slot is no longer available.')
    const target = { kind, mount: component.id, field: property.id, tag: node.localName, id: null,
      slot: component.name, key: component.id,
      definition: node.getAttribute(kind === 'source' ? 'data-inspector-source' : 'data-inspector-component-definition') }
    if (ui.componentEdits.liveNode(target) !== node) throw Error('Select the component again.')
    const beforeState = ui.componentEdits.state(property, kind)
    if (!reset && beforeState.value === next && (kind === 'source' || beforeState.visible === (next !== null))) return
    const afterState = await ui.componentEdits.change(target, path, beforeState, kind === 'source'
      ? { value: next, ...(reset ? { overridden: false } : {}) } : { value: next, visible: next !== null })
    await saveInstanceChange(path, version, target, beforeState, afterState, component.name)
    if (selection.current === node && isCurrentRoute(path, version)) {
      if (node.isConnected) await inspectSelectedComponent(node, path)
      else if (component.sourcePreview) {
        const replacement = document.querySelector('[data-inspector-instance="' + CSS.escape(component.id) + '"]')
        if (replacement?.getAttribute('data-inspector-source') === component.source) selection.select(replacement)
      }
    }
  }
  async function saveInstanceChange(path, version, target, beforeState, afterState, name) {
    const edit = { id: crypto.randomUUID(), route: path, target, property: target.kind === 'text' ? 'text' : 'component-' + target.field,
      before: String(beforeState.value ?? 'None'), requested: String(afterState.value ?? 'None'), restore: 'session',
      beforeState, afterState, component: { name, prop: target.field } }
    edit.observed = edit.requested
    try {
      if (!isCurrentRoute(path, version)) throw Error('The page changed while editing the component.')
      await write({ type: 'saveComponentProperty', record: edit }, path, version)
    } catch (error) {
      if (ui.componentEdits.liveNode(target)) await ui.componentEdits.change(target, path, afterState, beforeState)
      throw error
    }
    const mounted = ui.componentEdits.liveNode(target)
    if (isCurrentRoute(path, version)) recovery.remember(edit, mounted ? { ...edit, node: mounted, liveTarget: target, path } : undefined)
    reportRecovery()
  }
  function editText(text, before, next) {
    const path = currentRoute, version = activeRouteVersion
    return run(async () => {
      if (comparing || !text.isConnected || text.data !== before || overlayFor(text.parentElement)) throw Error('Select the text again.')
      const target = ui.textEditing.targetFor(text)
      const original = { value: before, visible: true }
      const updated = await ui.componentEdits.change(target, path, original, { value: next, visible: true })
      await saveInstanceChange(path, version, target, original, updated, 'Text')
    })
  }
  ui.textEditing.bind(() => !busy && !comparing && !loadingRoute && journalRevision !== null &&
    (isCanvasExpanded?.() || !panel.hidden), editText)
  function renderSelection() {
    numericScrub?.cancel()
    selectionVersion++
    strokeScope = null
    strokeError = ''
    void inspectSelectedComponent(selection.current, currentRoute).catch(() => {})
    void ui.remoteSource?.ensure(selection.current, send)
    renderFields()
    const node = selection.current
    const key = buttonSizeKey
    const path = currentRoute
    const version = activeRouteVersion
    const size = ui.buttonSize.currentSize(node, key)
    if (!size || buttonSizeRequiresReload || confirmedButton === node) return
    void ui.buttonSize.setSize(node, key, size, size, path).then(confirmed => {
      if (confirmed && !buttonSizeRequiresReload && selection.current === node && isCurrentRoute(path, version)) {
        confirmedButton = node
        renderFields({ keepPopup: true })
      }
    }).catch(() => {})
  }
  const revertDialog = ui.createRevertDialog(root)
  const { apply, scrub, remove, temporary, discardTemporary } = ui.createStylePreview(() => ({
    colorCatalog, spacingCatalog, textStyleCatalog,
  }), (node, property) => recovery.originalStyleInline(node, property))
  const recovery = ui.createPreviewRecovery({
    apply: applyRestored, remove, canEdit, readFrameState, projectTextStyles: () => textStyleDefinitions,
    removeButtonSize: entry => changeSessionEntry(entry, false),
  })
  const effectsSession = ui.createEffectsSession({ originalInline: recovery.originalStyleInline,
    frameState: readFrameState, lastSavedId: () => recovery.lastSavedId })
  const fields = get('fields')
  let renderedSelection
  let expandedCorners = new WeakSet()
  let selectionVersion = 0
  let strokeScope = null
  let strokeError = ''
  let scopeHovered = false
  let paddingOutlineMembers = []
  let busy = false
  let numericScrub = null
  let loadingRoute = true
  let comparing = false
  let recoveryScheduled = false
  let recoveryRequested = false
  let activeRouteVersion = 0
  let evidenceVersion = 0
  let journalRevision = null
  let colorCatalog = null
  let spacingCatalog = null
  let fontFamilies = []
  let textStyleCatalog = null
  let textStyleDefinitions = []
  let textStyleUnavailable = false
  let buttonSizeKey = null
  let confirmedButton = null
  let pendingButtonSize = false
  let buttonSizeRequiresReload = false
  let pendingRows = []
  let savedRoute
  let scopedPreviewTargets = false
  let landmarkPreviewTargets = false
  let sectionPreviewTargets = false
  let templatePreviews = false
  let templateSourcePreviews = false
  let templatePaddingPreviews = false
  let groupedGapPreviews = false
  let previewVisibility = false
  let projectWideRevert = false
  let refreshing = false
  let editNavigation = 0
  const editDestinationKey = 'localhost-inspector.pending-destination'
  const editsUI = ui.createPendingEdits({
    host, root, panel, get,
    locate: id => recovery.previewNode(id),
    openEdit: goToEdit,
    removeEdit: id => run(() => removeJournalEdit(id)),
    setPreviewVisibility: (id, hidden) => run(() => toggleSavedPreview(id, hidden)),
    refresh: refreshJournal,
    highlight: id => selection.previewRelated(id ? () => recovery.previewNode(id) : null),
  })
  const sourceApplyUI = ui.createSourceApply?.({
    host, root, get,
    send: message => send(message),
    atRest: () => host.isConnected && !busy && !loadingRoute && !numericScrub && !ui.hasOpenPopup(root) &&
      !root.activeElement?.matches('input, textarea, [contenteditable]:not([contenteditable="false"])') &&
      !root.querySelector('dialog[open]'),
    onDispatched: ids => recovery.stageSourceApply(ids),
    onSettled: () => {
      recovery.stageSourceApply()
      recoveryRequested ||= recovery.hasStyleConflict()
      queueRecovery()
    },
    onApplied: rebaseApplied,
    locate: () => {
      const version = activeRouteVersion
      const path = currentRoute
      return recovery.sourceTargets().map(item => ({ ...item, route: () => isCurrentRoute(path, version) }))
    },
  })

  function syncPending() {
    editsUI.update(pendingRows, savedRoute, previewVisibility)
    sourceApplyUI?.sync(pendingRows)
    if (host.hasAttribute('data-workspace-toolbar')) host.dispatchEvent(new Event('variables-data-changed', { bubbles: true }))
  }

  async function goToEdit(edit) {
    const navigation = ++editNavigation
    status('')
    if (edit.template || edit.route === savedRoute) {
      if (await selectEditTarget(edit.id, navigation)) {
        if (panel.hidden) setOpen(true)
        if (isCanvasExpanded?.()) openEditRoute(route())
        selection.syncOutlines()
        return true
      }
      if (navigation !== editNavigation) return false
    }
    if (edit.route === savedRoute) {
      if (edit.frameState && isCanvasExpanded && rememberEditDestination(edit)) {
        if (!openEditRoute(route(), edit.frameState, edit.id)) return true
        sessionStorage.removeItem(editDestinationKey)
      }
      if (isCanvasExpanded?.()) openEditRoute(route())
      const wrongState = edit.frameState && edit.frameState !== readFrameState()
      status(wrongState ? 'Open the original Canvas view to locate this saved edit.' :
        'Couldn’t locate the element for this edit.', true)
      return false
    }
    const address = new URL(edit.route, location.origin)
    if (address.origin !== location.origin || edit.route.includes('?')) {
      status('Open the page in the app to locate this edit.', true)
      return false
    }
    if (!rememberEditDestination(edit)) {
      status('Open the page in the app to locate this edit.', true)
      return false
    }
    if (openEditRoute(edit.route, edit.frameState, edit.id)) {
      if (edit.frameState) {
        sessionStorage.removeItem(editDestinationKey)
        status('Open the original Canvas view to locate this saved edit.', true)
        return false
      }
      location.assign(address.href)
    }
    return true
  }

  function rememberEditDestination({ id, route, frameState }) {
    try {
      sessionStorage.setItem(editDestinationKey, JSON.stringify({ id, route, frameState }))
      return true
    } catch { return false }
  }

  function readFrameState() {
    host.dispatchEvent(new Event('capture-inspector-edit-state'))
    const state = host.dataset.editFrameState
    delete host.dataset.editFrameState
    return state
  }

  function openEditRoute(path, frameState, editId) {
    const detail = frameState ? JSON.stringify({ path, frameState, editId }) : path
    return host.dispatchEvent(new CustomEvent('open-inspector-edit-route', { cancelable: true, detail }))
  }

  host.addEventListener('inspector-edit-route-unavailable', event => {
    let destination
    try { destination = JSON.parse(sessionStorage.getItem(editDestinationKey)) }
    catch { return }
    if (destination?.id !== event.detail?.id) return
    sessionStorage.removeItem(editDestinationKey)
    status(event.detail.reason === 'hidden-control'
      ? 'This view opens on Desktop. Switch Canvas to Desktop to see the saved edit.'
      : 'Couldn’t reopen the original view. Your edit is still saved.', true)
  })

  async function selectEditTarget(id, navigation) {
    const path = currentRoute
    const version = activeRouteVersion
    const isCurrent = () => navigation === editNavigation && isCurrentRoute(path, version)
    const node = await recovery.locateSavedNode(id, isCurrent)
    if (!node?.isConnected || !isCurrent() || !node.getClientRects().length ||
        getComputedStyle(node).visibility !== 'visible') return false
    node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
    selection.select(node)
    if (!comparing && !pendingRows.find(edit => edit.id === id)?.previewHidden && !recovery.previewNode(id)) {
      const baseline = recovery.changedBaseline(id, node)
      status(baseline ? 'The app now uses ' + baseline.value + ' for ' + baseline.label + '. Your edit is still saved.' :
        'Found the element. The saved preview couldn’t be applied here.', true)
    }
    return true
  }

  async function pickDestination() {
    let destination
    try { destination = JSON.parse(sessionStorage.getItem(editDestinationKey)) }
    catch { return }
    if (destination?.route !== savedRoute) return
    sessionStorage.removeItem(editDestinationKey)
    if (!pendingRows.some(edit => edit.id === destination.id)) return
    if (panel.hidden) setOpen(true)
    editsUI.showEdits()
    const navigation = ++editNavigation
    if (await selectEditTarget(destination.id, navigation)) editsUI.markSelected(destination.id)
    else if (navigation === editNavigation && destination.route === savedRoute) {
      status('Opened the page. Couldn’t locate the element for this edit.', true)
    }
  }

  async function rebaseApplied(appliedIds) {
    const ids = new Set(appliedIds)
    // A write already in progress owns the revision and temporary declaration
    // until it is acknowledged or rolled back. A focused draft can stay open.
    while (host.isConnected) {
      if (loadingRoute || busy || numericScrub) {
        await new Promise(resolve => requestAnimationFrame(resolve))
        continue
      }
      const path = currentRoute
      const version = activeRouteVersion
      const revision = journalRevision
      const snapshot = await send({ type: 'load', route: path })
      if (busy || numericScrub || !isCurrentRoute(path, version) || revision !== journalRevision) continue
      if (!validSnapshot(snapshot)) throw Error('Invalid journal snapshot')
      const edits = snapshot.edits.filter(edit => edit.route === snapshot.route || edit.template)
      const pending = new Set(snapshot.pending?.map(edit => edit.id))
      const retired = new Set([...ids].filter(id => !pending.has(id)))
      const components = recovery.rebaseApplied(retired, edits)
      effectsSession.retire(retired)
      acceptSnapshot(snapshot)
      journalRevision = snapshot.revision
      syncPending()
      renderActions()
      if (!ui.hasOpenPopup(root) && !root.activeElement?.matches('input, textarea, [contenteditable]')) renderFields({ keepPopup: true })
      if (components.length) await rewindComponentEntries(components, path, version).catch(() => {})
      return
    }
  }

  async function refreshJournal() {
    if (refreshing || busy || loadingRoute || sourceApplyUI?.isApplying()) return
    const path = currentRoute
    const version = activeRouteVersion
    const startedRevision = journalRevision
    refreshing = true
    try {
      const snapshot = await send({ type: 'load', route: path })
      if (busy || sourceApplyUI?.isApplying() || !isCurrentRoute(path, version) || journalRevision !== startedRevision || snapshot?.revision === journalRevision) return
      if (!validSnapshot(snapshot)) throw Error('Invalid journal snapshot')
      if (startedRevision !== null && recovery.matchesSnapshot(snapshot.edits.filter(edit => edit.route === snapshot.route || edit.template))) {
        const changes = new Map()
        for (const edit of snapshot.edits) {
          const id = edit.group ?? edit.id
          if (recovery.hasOperation(id) && recovery.isPreviewHidden(id) !== Boolean(edit.previewHidden)) {
            changes.set(id, Boolean(edit.previewHidden))
          }
        }
        const accept = () => {
          if (!isCurrentRoute(path, version)) return
          acceptSnapshot(snapshot)
          journalRevision = snapshot.revision
        }
        if (changes.size) {
          await run(() => applyPreviewVisibility(changes, path, version, accept))
        } else {
          accept()
          syncPending()
        }
        return
      }
      const savedIds = new Set(snapshot.edits.map(edit => edit.id))
      const retired = recovery.componentEntries().filter(entry => entry.target.mount && !savedIds.has(entry.id))
      if (retired.length) await rewindComponentEntries(retired, path, version).catch(() => {})
      if (recovery.hasAttachedButtonSize) {
        pendingRows = Array.isArray(snapshot.pending) ? snapshot.pending : pendingRows
        journalRevision = null
        status('Saved edits changed. Reload the page to refresh the Button preview.', true)
        syncPending()
        renderActions()
        return
      }
      window.phaseAInspectorReady = loadRoute().finally(() => void sourceApplyUI?.checkStatus())
      await window.phaseAInspectorReady
    } catch {
      if (isCurrentRoute(path, version)) status('Could not refresh pending edits from the local helper.', true)
    } finally { refreshing = false }
  }

  async function applyPreviewVisibility(changes, path, version, persist) {
    const local = [...changes.keys()].some(id => recovery.hasOperation(id))
    const buttons = local && !comparing ? recovery.componentEntries() : []
    if (buttons.length) await rewindComponentEntries(buttons, path, version, persist)
    else await persist()
    const current = () => isCurrentRoute(path, version)
    if (!current()) return
    if (local) await recovery.setPreviewHidden(changes, current, comparing)
    if (current()) reportRecovery()
  }

  async function toggleSavedPreview(id, hidden) {
    if (comparing || !previewVisibility) return
    const path = currentRoute
    const version = activeRouteVersion
    await applyPreviewVisibility(new Map([[id, hidden]]), path, version,
      () => write({ type: 'setPreviewVisibility', id, hidden }, path, version))
  }

  async function removeJournalEdit(id) {
    if (comparing) return
    if (recovery.hasUnverifiedDependentPreview(id)) {
      throw Error('A newer live preview changes the same setting. Remove the newer edit first.')
    }
    const path = currentRoute
    const version = activeRouteVersion
    const entries = recovery.componentEntries(id)
    let result
    const persist = async () => { result = await write({ type: 'removeEdit', id }, path, version) }
    if (entries.length) await rewindComponentEntries(entries, path, version, persist)
    else await persist()
    if (!isCurrentRoute(path, version)) return
    await recovery.removeOperation(id, result.rebased ?? [], () => isCurrentRoute(path, version))
    if (isCurrentRoute(path, version)) reportRecovery()
  }

  function canEdit(node, property) {
    return node.isConnected && !overlayFor(node) && (property === 'button-size'
      ? Boolean(ui.buttonSize.currentSize(node, buttonSizeKey)) : ui.effects.properties.includes(property)
        ? ui.effects.supports(node, getComputedStyle(node)) : ui.supported(property, node))
  }
  function canScrub({ target, properties }) {
    return properties.every(property => {
      if (!canEdit(target, property) || !ui.canRestoreStrokeDeclaration(target.style, property)) return false
      if (!ui.canRestoreLayoutDeclaration(target.style, property)) return false
      if (property.startsWith('padding-') && !ui.supportsSpacingVariable(target, property)) return false
      const names = [property]
      if (/^border-.+-radius$/.test(property)) names.push('border-radius')
      if (property === 'row-gap' || property === 'column-gap') names.push('gap')
      return names.every(name => !/\bvar\(/i.test(
        target.style.getPropertyValue(name) || ui.authoredProperty(target, name) || '',
      ))
    })
  }
  function beginNumericScrub(selected, version, plan, available, cleanup) {
    const { target, properties, seed, changes, submit } = plan
    const path = currentRoute
    const revision = journalRevision
    const selectedVersion = selectionVersion
    const frame = readFrameState()
    const identity = ui.describePreviewTarget(target)
    const validTarget = () => available() && host.isConnected && !busy && !comparing && !loadingRoute &&
      revision !== null && journalRevision === revision && isCurrentRoute(path, version) && readFrameState() === frame &&
      selectedVersion === selectionVersion && selection.current === selected && selected.contains(target) &&
      ui.matchesPreviewTarget(target, identity) && properties.every(property => canEdit(target, property)) &&
      (!plan.valid || plan.valid())
    if (numericScrub || !validTarget() || !canScrub(plan)) return null
    const declaration = scrub(target, properties)
    const valid = () => validTarget() && declaration.owns()
    function cancel() {
      if (numericScrub !== session) return
      const takeovers = declaration.effectTakeovers()
      declaration.clear()
      if (takeovers.length) recovery.suspendEffectTakeovers(takeovers, [])
      numericScrub = null
      cleanup()
      selection.syncOutline()
      queueRecovery()
      sourceApplyUI?.wake()
    }
    const session = {
      valid,
      cancel,
      preview(value) {
        if (!valid()) { cancel(); return false }
        try {
          declaration.clear()
          if (value !== seed) declaration.replace(changes(value))
          selection.syncOutline()
          return true
        } catch (error) {
          cancel()
          status(error.message, true)
          return false
        }
      },
      finish(value) {
        const save = valid() && value !== seed
        cancel()
        if (save) void run(() => submit(value), { keepPopup: plan.keepPopup }).then(plan.afterSubmit)
      },
    }
    numericScrub = session
    return session
  }
  function overlayFor(node) {
    const overlay = node?.closest('[role=menu], [role=dialog], [role=alertdialog], [role=listbox], dialog[open], :popover-open')
    // The workspace panel sits outside the app document, its dialog focus trap, and its menu's outside-press handling.
    return isCanvasExpanded && overlay?.matches('[role=dialog], [role=alertdialog], [role=listbox], [role=menu]')
      ? null : overlay
  }
  // Focusing the separate Canvas panel blurs the app frame, and menus close on that blur.
  // Keep a visible menu open while its own item is selected when focus leaves the frame;
  // ordinary clicks inside the app and Escape still dismiss even focus-only menus.
  // Capture listeners on window precede document/root listeners used by React, Radix, and Base UI.
  let appPointerDown = false, pinnedMenu = null
  window.addEventListener('pointerdown', event => {
    appPointerDown = !(event.metaKey || event.ctrlKey || host.contains(event.target))
    if (appPointerDown && pinnedMenu && !pinnedMenu.contains(event.target)) {
      const menu = pinnedMenu
      pinnedMenu = null
      if (menu.isConnected && !menu.contains(document.activeElement)) {
        menu.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null }))
      }
    }
  }, true)
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => { appPointerDown = false }, true)
  function keepSelectedMenuOpen(event) {
    if (appPointerDown || event.relatedTarget || host.ownerDocument === document || !isCanvasExpanded) return
    const menu = selection.current?.isConnected && selection.current.closest('[role=listbox], [role=menu]')
    if (!menu || !menu.getClientRects().length) return
    pinnedMenu = menu
    event.stopImmediatePropagation()
  }
  for (const type of ['blur', 'focusout']) window.addEventListener(type, keepSelectedMenuOpen, true)
  function renderActions() {
    const pageActionsUnavailable = busy || loadingRoute
    const writesUnavailable = pageActionsUnavailable || journalRevision === null
    const parent = get('parent')
    parent.hidden = !selection.parent()
    parent.disabled = busy
    const undo = get('undo')
    const compare = get('clear')
    const reset = get('reset')
    undo.disabled = writesUnavailable || comparing || !recovery.hasSaved && !effectsSession.hasLocalUndo()
    compare.disabled = pageActionsUnavailable || (!comparing && !recovery.hasAttached)
    const hasPendingEdits = pendingRows.length > 0 || recovery.hasSaved || hasOlderComponentOverrides
    reset.disabled = writesUnavailable || !hasPendingEdits || !projectWideRevert
    const pageBusy = pageActionsUnavailable ? 'Wait for the current page to finish updating' : ''
    const saveUnavailable = pageBusy || (journalRevision === null ? 'Reload to reconnect to saved edits' : '')
    const pendingReason = saveUnavailable || (!recovery.hasSaved && !effectsSession.hasLocalUndo() ? 'No saved edits on this page' : '')
    const undoShortcut = undo.getAttribute('aria-keyshortcuts') === 'Meta+Z' ? '⌘Z' : 'Ctrl+Z'
    ui.setTooltip(undo, pendingReason || (comparing ? 'Show previews to undo an edit' : 'Undo last preview (' + undoShortcut + ')'))
    compare.setAttribute('aria-pressed', String(comparing))
    const compareLabel = comparing ? 'Show previews' : 'Show original'
    compare.setAttribute('aria-label', compareLabel)
    ui.setTooltip(compare, pageBusy || (compare.disabled ? 'No live previews on this page to compare' : compareLabel))
    ui.setTooltip(reset, saveUnavailable || (!hasPendingEdits ? 'No saved edits in this app' :
      projectWideRevert ? 'Revert saved edits on all pages' : 'Restart the local helper with the updated Inspector to revert all edits'))
    get('comparison-mode').hidden = !comparing
    editsUI.setDisabled(writesUnavailable || comparing)
  }
  function renderFields({ keepPopup = false } = {}) {
    if (numericScrub?.valid()) return
    numericScrub?.cancel()
    ui.dismissTooltip()
    if (!keepPopup) ui.closeMenu()
    renderActions()
    const node = selection.current
    const hasSelection = Boolean(node?.isConnected)
    const canvasPaint = isCanvasExpanded?.() && ui.syncCanvasBackground(host, colorCatalog)
    const groupCount = selection.group.length
    const canvasSection = !groupCount && !hasSelection && ui.canvasBackgroundSection({
      host, colorCatalog, textStyleCatalog, readCatalog: getCatalog, paint: canvasPaint, refresh: () => renderFields({ keepPopup: true }), status,
    })
    get('guidance').hidden = Boolean(groupCount) || hasSelection || Boolean(canvasSection)
    const name = get('selected-name')
    name.hidden = !hasSelection && !groupCount
    if (groupCount) name.textContent = groupCount + (selection.group.every(item => ui.textTargets(item).length) ? ' text layers' : ' layers')
    get('parent').parentElement.parentElement.toggleAttribute('data-no-selection', !hasSelection && !groupCount)
    if (hasSelection) {
      const label = ui.inspectedLabel(node) ||
        node.getAttribute('data-slot') || ({ div: 'Container', span: 'Text', tr: 'Row', td: 'Cell' }[node.localName] ?? node.localName)
      name.textContent = label.charAt(0).toUpperCase() + label.slice(1)
    }
    if (node !== renderedSelection) {
      scopeHovered = false
      renderedSelection = node
      paddingOutlineMembers = []
    }
    const version = activeRouteVersion
    const roots = hasSelection ? [node] : [...selection.group]
    const stillSelected = () => selection.current === node && isCurrentRoute(currentRoute, version) &&
      (hasSelection || (roots.length === selection.group.length && roots.every((item, i) => item === selection.group[i])))
    const strokeSelection = selectionVersion
    const strokeSelected = () => strokeSelection === selectionVersion && stillSelected()
    const requireLayoutTarget = () => {
      if (!strokeSelected() || !node.isConnected || comparing || loadingRoute || journalRevision === null) {
        throw Error('Selection changed. Try the edit again.')
      }
    }
    const palette = {
      disabled: comparing || loadingRoute || journalRevision === null, run,
      locate: targets => {
        if (!stillSelected() || !targets.every(target => target.isConnected && roots.some(root => root.contains(target)))) return
        if (targets.length === 1) selection.select(targets[0])
        else selection.select(null, targets)
      },
      changePaints: async (paints, value) => {
        const path = currentRoute
        const valid = () => stillSelected() && value && !comparing && !loadingRoute && journalRevision !== null &&
          paints.every(({ node, property }) => canEdit(node, property) && roots.some(root => root.contains(node)))
        if (!valid()) throw Error('Selection changed.')
        if (paints.length === 1) {
          await commitEdit(paints[0].node, paints[0].property, value, undefined, true)
          return
        }
        await ui.commitSelectionPaints(paints, value, {
          valid, apply, discardTemporary, editRecord: (entry, target) => editRecord(entry, target, { editRoute: path }),
          persist: records => write({ type: 'saveSelectionPaint', records }, path, version),
          remember: (record, entry) => { temporary.delete(entry); recovery.remember(record, entry) },
        })
        if (isCurrentRoute(path, version)) reportRecovery()
      },
    }
    if (!hasSelection) {
      const section = groupCount ? ui.selectionColors(roots, palette) : canvasSection
      const target = groupCount ? selection.group : canvasSection ? host.parentElement.dataset.canvasPaintTarget ?? '' : null
      ui.updateInspectorFields(fields, section ? [].concat(section) : [], target)
      return
    }
    if (overlayFor(node)) {
      ui.updateInspectorFields(fields, [ui.element('p', 'li-empty', 'Editing inside an open overlay is unavailable.')], node)
      return
    }
    const verticalPadding = paddingScope(node, 'vertical')
    paddingOutlineMembers = verticalPadding.members
    try {
      ui.renderInspector(fields, {
        palette, component: currentComponent, previewComponentProperty, editText, node, style: getComputedStyle(node), disabled: comparing || loadingRoute || journalRevision === null, run, colorCatalog, spacingCatalog,
        paddingCount: verticalPadding.members.length > 1 ? verticalPadding.members.length : 0,
        paddingTemplate: verticalPadding.template,
        scrubPaddingPair: axis => {
          const scope = axis === 'vertical' ? verticalPadding : paddingScope(node, axis)
          return !scope.template && !scope.members.length && !scope.blocked
        },
        groupedGapPreviews,
        commitScrubGap: changes => commitStyleGroup(node, version, changes, 'saveGap'),
        canScrub,
        beginNumericScrub: (plan, available, cleanup) => beginNumericScrub(node, version, plan, available, cleanup),
        commitScrubEdit: (target, property, requested) => commitEdit(target, property, requested),
        previewRelated: resolve => selection.previewRelated(resolve && (() =>
          selection.current === node ? resolve() : null)),
        selectRelated: target => {
          if (selection.current !== node || !target?.isConnected || target.ownerDocument !== document) return
          selection.select(target)
          panel.focus({ preventScroll: true })
        },
        hasPaddingPreview: recovery.hasVerticalPaddingPreview(node),
        cornersExpanded: expandedCorners.has(node),
        toggleCorners: () => {
          if (!stillSelected() || busy || comparing || loadingRoute || journalRevision === null) return
          if (expandedCorners.has(node)) expandedCorners.delete(node)
          else expandedCorners.add(node)
          renderFields()
        },
        commitAppearance: (property, requested) => {
          if (!stillSelected() || !node.isConnected || comparing || loadingRoute || journalRevision === null ||
              (property !== 'opacity' && !ui.simpleCornerRadius(getComputedStyle(node).getPropertyValue(property)))) {
            throw Error('The selected property cannot be edited.')
          }
          return commitEdit(node, property, requested, undefined, true)
        },
        commitCorners: requested => commitCorners(node, version, requested),
        commitGrid: (property, requested, options) => {
          requireLayoutTarget()
          return commitGrid(node, property, requested, options)
        },
        originalGridInline: property => recovery.originalStyleInline(node, property),
        commitGridPick: edits => {
          requireLayoutTarget()
          for (const [property, , baseline] of edits) requireGridTrack(node, property, baseline)
          const changes = edits.filter(([, requested]) => requested !== null)
          if (changes.length > 1) return commitGridTracks(node, version, changes)
          return ui.commitChanges((property, requested, baseline) => {
            requireLayoutTarget()
            return commitGrid(node, property, requested, baseline)
          }, changes)
        },
        commitGap: (property, requested) => {
          requireLayoutTarget()
          return commitGap(node, version, property, requested)
        },
        detachGap: property => {
          requireLayoutTarget()
          const style = getComputedStyle(node)
          const bound = property === 'gap' ? ui.gapAxes.every(axis => ui.gapBinding(node, axis)) : ui.gapBinding(node, property)
          const value = style.getPropertyValue(property)
          if (!bound || !ui.supportsPhysicalGaps(style) || style.flexWrap === 'nowrap' || !/^\d+(?:\.\d+)?px$/.test(value)) {
            throw Error('The gap variable changed. Select the current gap to detach it.')
          }
          return commitEdit(node, property, value, undefined, true)
        },
        changeFlowDirection: requested => {
          requireLayoutTarget()
          return changeFlowDirection(node, version, requested)
        },
        changeGapMode: (property, automatic) => {
          requireLayoutTarget()
          const style = getComputedStyle(node)
          if (property === 'align-content' && (!ui.supportsPhysicalGaps(style) || style.flexWrap === 'nowrap')) {
            throw Error('The selected container is no longer wrapped.')
          }
          const requested = automatic ? 'space-between' : fixedDistribution(node, property)
          return commitEdit(node, property, requested, undefined, property === 'align-content')
        },
        commitPaddingPair: (axis, requested, options) => commitPaddingPair(node, version, axis, axis === 'vertical' ? verticalPadding : paddingScope(node, axis), requested, options),
        detachLocalPaddingPair: async (axis, value) => {
          // Older helpers and shared/template sides keep their existing per-property scope.
          if (!templatePaddingPreviews || ui.templatePreview.of(node)) return false
          const scope = paddingScope(node, axis)
          if (scope.members.length || scope.blocked) return false
          await commitPaddingPair(node, version, axis, scope, value)
          return true
        },
        pendingColorFor: target => recovery.pendingColorFor(target),
        textStyleCatalog, textStyleUnavailable, fontFamilies, refreshTypography: renderFields,
        pendingTextStyles: recovery.pendingTextStyles(),
        pendingTextStyleFor: target => recovery.pendingTextStyleFor(target),
        createTextStyle: (targets, draft) => commitTextStyle(node, version, targets, null, draft),
        buttonSize: !buttonSizeRequiresReload && confirmedButton === node ? ui.buttonSize.currentSize(node, buttonSizeKey) : null,
        commitButtonSize: async size => {
          pendingButtonSize = true
          try { await commitButtonSize(node, version, size) }
          finally { pendingButtonSize = false }
        },
        commitTextStyle: (targets, name) => commitTextStyle(node, version, targets, name),
        effectsSnapshot: () => effectsSession.read(node, comparing),
        nextEffectId: effectsSession.nextId,
        effectSelected: strokeSelected,
        effectCurrent: snapshot => strokeSelected() && !comparing && !loadingRoute && !busy &&
          journalRevision !== null && effectsSession.current(snapshot),
        commitEffect: (snapshot, id, action) => {
          requireLayoutTarget()
          return commitEffect(node, version, strokeSelected, snapshot, id, action)
        },
        strokeScope: comparing ? null : strokeScope,
        strokeError: comparing ? '' : strokeError,
        strokeSelected,
        presentStrokeScope: scope => {
          if (!strokeSelected() || comparing || busy) return
          strokeScope = scope
          renderFields()
          fields.querySelector('#control-stroke-sides')?.focus({ preventScroll: true })
        },
        commitStroke: async action => {
          const isToggle = ['add', 'remove'].includes(action.type)
          try {
            if (strokeSelected()) strokeError = ''
            return await commitStroke(node, version, strokeSelected, action)
          } catch (error) {
            if (isToggle && strokeSelected()) {
              strokeError = action.type === 'add' ? 'Couldn’t save stroke. Try again.' : 'Couldn’t remove stroke. Try again.'
            }
            throw error
          }
        },
        commitTextGroup: changes => {
          // Template-scoped text previews keep their per-target path; see commitTextGroup.
          if (templatePreviews && changes.some(([, , target]) => ui.templatePreview.of(target))) return null
          return commitTextGroup(node, version, changes)
        },
        commit: async (property, requested, target = node, tokenOptions) => {
          if (selection.current !== node || !node.isConnected || !isCurrentRoute(currentRoute, version) || loadingRoute || journalRevision === null ||
              (target !== node && (!node.contains(target) || !ui.textTargets(node).includes(target)))) {
            throw Error('Selection changed. Earlier saved changes remain available to Undo.')
          }
          await commitEdit(target, property, requested, tokenOptions)
        },
      })
      if (!fields.querySelector('button.li-padding-scope')) {
        scopeHovered = false
        selection.showRelated(false)
      }
      ui.setFieldsSaving(fields, busy)
    } catch (error) {
      console.error('Localhost Inspector controls failed to render:', error)
      const message = 'Inspector controls could not load. Reload the extension and try again.'
      ui.updateInspectorFields(fields, [ui.element('p', 'li-empty', message)], node)
      status(message, true)
    }
  }
  async function applyRestored(node, edit, isCurrent) {
    if (edit.stroke && !ui.supportsStroke(node, getComputedStyle(node))) return null
    if (edit.target.mount) {
      if (!isCurrent()) return null
      await changeSessionEntry(edit, true)
      const live = ui.componentEdits.liveNode(edit.target)
      return live ? { ...edit, node: live, liveTarget: edit.target, path: currentRoute } : null
    }
    if (edit.property === 'button-size') {
      const path = currentRoute
      if (!isCurrent()) return null
      pendingButtonSize = true
      try {
        if (!await ui.buttonSize.setSize(node, edit.target.key, edit.before, edit.requested, path)) return null
        return { node, ...edit, liveTarget: ui.describePreviewTarget(node), path }
      } finally { pendingButtonSize = false }
    }
    if (ui.effects.properties.includes(edit.property)) {
      const source = () => ui.effects.source(node, edit.property, recovery.originalStyleInline(node, edit.property))
      const authored = source()
      if (!authored.signature) return null
      const matchesFingerprint = edit.effectsSource === await ui.templateSourceFingerprint(authored.signature)
      const matchesPromoted = edit.effectAppliedBaseline !== undefined &&
        ui.effects.matches(ui.effects.parse(edit.property, edit.effectAppliedBaseline), authored.rows)
      if ((!matchesFingerprint && !matchesPromoted) || !isCurrent() || authored.signature !== source().signature) return null
    }
    const entry = await apply(node, edit.property, edit.requested, isCurrent, edit)
    entry.liveTarget = ui.describePreviewTarget(node)
    entry.effectAppliedBaseline = edit.effectAppliedBaseline
    return temporary.delete(entry) ? entry : null
  }
  const route = () => {
    const { pathname, search, hash } = location
    const routeFragment = /^#!?\//.test(hash) ? hash : ''
    return pathname + search + routeFragment
  }
  const isCurrentRoute = (path, version) => path === route() && version === activeRouteVersion
  function status(message, error = false) {
    const notice = get('status')
    notice.textContent = message
    notice.toggleAttribute('data-error', error)
    const pendingNotice = get('pending-status')
    pendingNotice.textContent = error ? message : ''
    pendingNotice.toggleAttribute('data-error', error)
  }
  const send = (message) => window.phaseABridge(message)
  // A saved app change makes the next canvas Cmd+Z undo app edits rather than sketches.
  // Guardrail: see docs/decisions/sketch-storage-and-undo.md
  const touchAppUndo = () => host.dispatchEvent(new Event('inspector-app-edit'))
  async function write(message, path, version) {
    if (journalRevision === null || !isCurrentRoute(path, version)) throw Error('Reload the page and try again.')
    try {
      const expectedRevision = journalRevision
      const result = await send({ ...message, expectedRevision }).catch(async error => {
        if (error.code !== 'STALE_JOURNAL' || !(message.record?.id || message.records?.length) ||
            !sourceApplyUI?.isApplying() || !isCurrentRoute(path, version)) throw error
        const job = await send({ type: 'applyStatus' })
        const ids = new Set(job?.appliedIds)
        if (!ids.size) throw error
        const snapshot = await send({ type: 'load', route: path })
        const remaining = pendingRows.filter(edit => !ids.has(edit.id))
        // A source retirement is safe to cross for a new append. Other journal
        // changes must still fail the normal revision check.
        if (!isCurrentRoute(path, version) || snapshot?.revision !== expectedRevision + 1 ||
            JSON.stringify(snapshot.pending) !== JSON.stringify(remaining)) throw error
        return send({ ...message, expectedRevision: snapshot.revision })
      })
      if (!Number.isSafeInteger(result?.revision)) throw Error('Reload the page with the updated local helper.')
      touchAppUndo()
      if (isCurrentRoute(path, version)) {
        journalRevision = result.revision
        if (Array.isArray(result.pending)) pendingRows = result.pending
      }
      return result
    } catch (error) {
      if (error.code === 'WRITE_REJECTED') throw error
      // A stale write or a lost acknowledgment requires a fresh snapshot.
      if (isCurrentRoute(path, version)) journalRevision = null
      else if (currentRoute === path) window.phaseAInspectorReady = loadRoute()
      if (error.code === 'STALE_JOURNAL') throw error
      throw Error('Could not confirm the change. Reload the page before editing again.', { cause: error })
    }
  }
  async function run(action, { background = false, keepPopup = false, rethrow = false } = {}) {
    if (busy || loadingRoute || currentRoute !== route()) {
      if (rethrow) throw Error('The inspector is busy.')
      return
    }
    numericScrub?.cancel()
    const startedRoute = route()
    const version = activeRouteVersion
    const focusedAction = root.activeElement?.closest('.li-panel-actions button')
    evidenceVersion++
    busy = true
    if (!background) status('')
    panel.setAttribute('aria-busy', 'true')
    renderActions()
    ui.setFieldsSaving(fields, true)
    try {
      // Let a pending React 19 source lookup for the selection finish so saved edits can carry it.
      if (!background) await ui.remoteSource?.settle(selection.current, send)
      return await action()
    } catch (error) {
      if (isCurrentRoute(startedRoute, version)) status(error.message, true)
      if (rethrow) throw error
    } finally {
      // Edits, saves and Undo can trigger Fast Refresh; later lookups must read fresh bundles.
      ui.remoteSource?.invalidate()
      busy = false
      sourceApplyUI?.wake()
      panel.setAttribute('aria-busy', 'false')
      if (currentComponent && selection.current?.isConnected) {
        const remote = currentComponent.remote === true
        const refresh = inspectSelectedComponent(selection.current, currentRoute, { keep: remote }).catch(() => {})
        // React 19 call sites re-locate against fresh bundles; let that hydrate without holding the panel.
        if (!remote) await refresh
      }
      renderFields({ keepPopup })
      selection.syncOutline()
      recoveryRequested ||= recovery.hasStyleConflict()
      queueRecovery()
      const owner = panel.ownerDocument
      const actionView = focusedAction?.closest('#pending-view') ?? panel
      if (focusedAction && !actionView.hidden && !root.activeElement && owner.activeElement === owner.body) {
        const focusTarget = focusedAction.disabled || focusedAction.hidden ? actionView : focusedAction
        focusTarget.focus({ preventScroll: true })
      }
    }
  }
  fields.addEventListener('click', event => {
    const button = event.target.closest?.('button')
    if (!busy || !button || ui.effectClickCanQueue(button)) return
    event.preventDefault()
    event.stopPropagation()
  }, true)
  const scopeButton = target => target?.closest?.('button.li-padding-scope')
  for (const [event, active] of [['pointerover', true], ['pointerout', false]]) {
    fields.addEventListener(event, e => {
      if (e.pointerType === 'touch' || !scopeButton(e.target) || scopeButton(e.relatedTarget)) return
      scopeHovered = active
      selection.showRelated(active || Boolean(scopeButton(root.activeElement)))
    })
  }
  for (const event of ['focusin', 'focusout']) {
    fields.addEventListener(event, e => {
      if (!scopeButton(e.target)) return
      selection.showRelated(event === 'focusin' || scopeHovered)
    })
  }
  fields.addEventListener('keydown', event => {
    if (event.key === 'Escape' && scopeButton(event.target)) {
      event.stopPropagation()
      scopeHovered = false
      panel.focus({ preventScroll: true })
      selection.showRelated(false)
    }
  })
  const entry = get('entry')
  const closeInspector = get('close-inspector')
  host.addEventListener('inspector-tab-change', () => {
    ui.closeMenu()
    sourceApplyUI?.wake()
  })
  host.addEventListener('inspector-visibility', () => { if (panel.hidden) numericScrub?.cancel() })
  function toggleInspector(moveFocus = true) {
    const open = panel.hidden
    ui.dismissTooltip()
    ui.closeMenu()
    setOpen(open)
    selection.syncOutlines()
    if (moveFocus) (open ? closeInspector : entry).focus({ preventScroll: true })
  }
  entry.onclick = toggleInspector
  closeInspector.onclick = toggleInspector
  if (host.hasAttribute('data-workspace-toolbar')) {
    const dockObserver = new MutationObserver(records => {
      if (!host.isConnected || host.parentElement !== dock) {
        dockObserver.disconnect()
        // The Design System sheet can return a previously mounted panel to this dock.
        host.addEventListener('observe-workspace-dock', resumeDock, { once: true })
        if (dock.isConnected) dock.firstElementChild?.dispatchEvent(new Event('observe-workspace-dock'))
        return
      }
      if (records.some(record => record.type === 'attributes')) renderFields()
    })
    function observeDock() {
      dockObserver.observe(dock, {
        childList: true, attributes: true,
        attributeFilter: ['data-canvas-page', 'data-canvas-paint-target', 'data-surface-geometry'],
      })
    }
    function resumeDock() { observeDock(); renderFields() }
    observeDock()
    window.addEventListener('pagehide', () => {
      dockObserver.disconnect()
      host.removeEventListener('observe-workspace-dock', resumeDock)
    })
    window.addEventListener('pageshow', event => { if (event.persisted) observeDock() })
    host.addEventListener('request-variables-catalog', async event => {
      if (loadingRoute) return
      const catalog = await getCatalog(event.detail === 'refresh')
      const available = catalog ?? { textStyleCatalog, colorCatalog, spacingCatalog }
      const detail = JSON.stringify({
        ...available,
        canCreateTextStyle: textStyleCatalog?.canCreateDefinition === true && journalRevision !== null,
        pendingTextStyles: recovery.pendingTextStyles(),
        textStyleDefinitions,
      })
      host.dispatchEvent(new CustomEvent('variables-catalog', { detail, bubbles: true }))
    })
    const closeVariablesForm = ui.connectWorkspaceTextStyle({
      host, root,
      canCreate: () => textStyleCatalog?.canCreateDefinition === true && journalRevision !== null && !loadingRoute,
      save: ({ label, description, values }) => run(async () => {
        const path = currentRoute
        const version = activeRouteVersion
        if (!textStyleCatalog?.canCreateDefinition) throw Error('The text style source is unavailable for creation.')
        const definition = {
          name: '--text-' + label.toLowerCase().replace(/ +/g, '-'),
          label, description, values, source: textStyleCatalog.source,
        }
        const result = await write({ type: 'saveTextStyleDefinition', definition }, path, version)
        if (!result.definition) throw Error('Could not confirm the saved text style.')
        if (isCurrentRoute(path, version)) {
          textStyleDefinitions = [...textStyleDefinitions, result.definition]
          syncPending()
        }
      }, { background: true, keepPopup: true, rethrow: true }),
    })
    document.addEventListener('preview-inspector-text', event => selection.previewText(ui.readNodeList(event)))
    document.addEventListener('select-inspector-text', event => {
      const nodes = ui.readNodeList(event)
      if (!host.isConnected || busy || !nodes.length) return
      event.preventDefault()
      editsUI.showDesign()
      setOpen(true)
      selection.selectText(nodes)
    })
    document.addEventListener('select-inspector-variable-use', event => {
      const node = event.composedPath()[0]
      const selectable = ui.isHtmlElement(node, document) || (ui.isSvgElement(node, document) && node.localName === 'svg')
      if (!host.isConnected || !selectable || !node.isConnected || busy) return
      event.preventDefault()
      editsUI.showDesign()
      setOpen(true, event.detail?.floating && usePopover())
      selection.select(node)
    })
    function setWorkspaceOpen(open, floating = false) {
      ui.dismissTooltip()
      ui.closeMenu()
      setOpen(open, floating)
      selection.syncOutlines()
    }
    host.addEventListener('open-workspace-inspector', event => {
      if (event.detail?.feedback) editsUI.showFeedback()
      else if (event.detail?.design) editsUI.showDesign()
      setWorkspaceOpen(true, event.detail?.floating && usePopover())
    })
    // Cmd+Z on the canvas after an app edit. A closed panel still undoes; an unavailable Undo stays a no-op.
    host.addEventListener('request-inspector-undo', () => {
      const undo = get('undo')
      if (!root.querySelector('dialog[open]') && !undo.hidden && !undo.disabled) undo.click()
    })
    host.addEventListener('hide-workspace-inspector', () => { closeVariablesForm(); setWorkspaceOpen(false) })
    host.addEventListener('clear-workspace-selection', event => {
      if (root.querySelector('dialog[open]')) event.preventDefault()
      else if (selection.current || selection.group.length) selection.select(null)
    })
  }
  get('parent').onclick = () => {
    const parent = selection.parent()
    if (!parent) return
    selection.select(parent)
    if (!selection.parent()) {
      const focusTarget = host.hasAttribute('data-workspace-toolbar') ? panel : closeInspector
      focusTarget.focus({ preventScroll: true })
    }
  }
  ui.bindInspectorShortcuts({ host, root, panel, selection, undo: get('undo'), parent: get('parent') })
  window.addEventListener('pagehide', () => { ui.dismissTooltip(); ui.closeMenu(); revertDialog.dismiss() })
  async function commitEdit(node, property, requested, tokenOptions, selectionOnly = false, gridLayout = false) {
    if (comparing || !canEdit(node, property)) {
      if (tokenOptions || gridLayout) throw Error('The selected property cannot be edited.')
      return
    }
    const editRoute = currentRoute
    const version = activeRouteVersion
    const isCurrent = () => isCurrentRoute(editRoute, version)
    const target = ui.describePreviewTarget(node)
    const marker = !selectionOnly && templatePreviews && !tokenOptions?.pendingColor ? ui.templatePreview.of(node) : undefined
    const source = marker ? recovery.templateSource(node, property) : undefined
    const template = source !== null && (source === undefined || templateSourcePreviews) ? marker : undefined
    const sourceContext = ui.describeSourceContext(node)
    const selected = selection.current
    const selectedVersion = selectionVersion
    const evidence = ++evidenceVersion
    const targetCurrent = () => isCurrent() && (!gridLayout || selectedVersion === selectionVersion && selection.current === selected)
    const entry = await apply(node, property, requested, targetCurrent, { ...tokenOptions, gridLayout })
    entry.liveTarget = target
    const sameTarget = () => targetCurrent() && ui.matchesPreviewTarget(node, target) && (!gridLayout ||
      (ui.gridLayoutSupports(node, property) && (!ui.gridTrackProperties.includes(property) || ui.gridTrackCurrent(entry)))) && (!template ||
      (ui.templatePreview.of(node) === template && recovery.templateSource(node, property, entry) === source))
    if (!isCurrent() || !sameTarget() || !ui.ownsPreviewDeclaration(entry)) {
      discardTemporary(entry)
      throw Error('Selection changed. Earlier saved changes remain available to Undo.')
    }
    let edit, captureEnabled
    try {
      const templateSourceFingerprint = template ? await ui.templateSourceFingerprint(source) : undefined
      edit = await editRecord(entry, target, { editRoute, sourceContext, tokenOptions, template, templateSourceFingerprint })
      if (selectionOnly) edit.intent = 'selected occurrence only'
      if (!isCurrent() || !sameTarget() || !ui.ownsPreviewDeclaration(entry)) throw Error('Selection changed. Try the edit again.')
      const result = await write({ type: 'save', record: edit }, editRoute, version)
      captureEnabled = result.visualEvidence === true
    } catch (error) {
      discardTemporary(entry)
      throw error
    }
    if (!isCurrent()) {
      discardTemporary(entry)
      if (currentRoute === editRoute) window.phaseAInspectorReady = loadRoute()
      return
    }
    if (sameTarget() && ui.ownsPreviewDeclaration(entry)) {
      temporary.delete(entry)
      recovery.remember(edit, entry)
      if (captureEnabled) {
        ui.captureEditEvidence?.(node, panel, edit, () => evidence === evidenceVersion && isCurrent() &&
          selection.current === selected && sameTarget() && ui.ownsPreviewDeclaration(entry))
      }
    } else {
      const owned = ui.ownsPreviewDeclaration(entry)
      const trackChanged = ui.gridTrackProperties.includes(property) && !ui.gridTrackCurrent(entry)
      if (gridLayout && node.isConnected && (!owned || trackChanged)) recovery.rememberInterruptedGrid(edit, entry, owned)
      else recovery.remember(edit)
      discardTemporary(entry)
      recoveryRequested = true
    }
    if (template) await restore(editRoute, version)
    reportRecovery()
    if (marker && !template && sameTarget()) status('Preview applies to the selected element. Shared CSS scope could not be verified.')
  }

  async function commitCorners(node, version, requested) {
    const properties = ui.corners.map(({ property }) => property)
    if (properties.some(property => !ui.simpleCornerRadius(getComputedStyle(node).getPropertyValue(property)))) {
      throw Error('The selected corner radii cannot be edited.')
    }
    return commitStyleGroup(node, version, properties.map(property => [property, requested]), 'saveCornerRadii')
  }

  function requireGridTrack(node, property, { gridBefore, gridPriority, gridSource }) {
    const current = ui.gridTrackState(node, property)
    if (!current.count || current.canonical !== gridBefore || current.priority !== gridPriority ||
        ui.gridTrackSource(node, property, recovery.originalStyleInline(node, property)) !== gridSource) {
      throw Error('The grid template changed. Review the current grid tracks and try again.')
    }
  }

  function commitGrid(node, property, requested, options = {}) {
    const { spacingToken, detachGap } = options
    if (!ui.gridLayoutSupports(node, property)) throw Error('The selected container no longer supports this Grid edit.')
    if (ui.gridTrackProperties.includes(property)) {
      requireGridTrack(node, property, options)
    } else if (property === 'gap') {
      const style = getComputedStyle(node)
      if (!detachGap || !ui.gapAxes.every(axis => ui.gridGapState(node, axis, style).shared && ui.validGapPixels(style.getPropertyValue(axis))) ||
          requested !== style.gap) throw Error('The shared gap variable changed. Select the current gap to detach it.')
    } else if (ui.gapAxes.includes(property)) {
      const { editable, variable, value } = ui.gridGapState(node, property)
      if (!editable || (detachGap ? !variable || !ui.validGapPixels(value) || requested !== value :
        !spacingToken && (variable || !ui.validGapPixels(requested)))) throw Error('This grid gap cannot be edited safely.')
    }
    return commitEdit(node, property, requested, spacingToken ? { spacingToken } : undefined, true, true)
  }

  async function commitGap(node, version, property, requested) {
    const style = getComputedStyle(node)
    if (!ui.supportsPhysicalGaps(style)) {
      if (property === 'gap') return commitEdit(node, property, requested)
      throw Error('The selected container no longer supports physical gaps.')
    }
    const wrapped = style.flexWrap !== 'nowrap'
    if ((property !== 'gap') !== wrapped) throw Error('The gap controls changed. Try the edit again.')
    const distribution = wrapped && (property === 'row-gap') !== style.flexDirection.startsWith('column')
      ? style.alignContent : style.justifyContent
    if (ui.autoSpacing(distribution)) throw Error('Choose Fixed before editing this gap.')
    if (wrapped) {
      if (ui.gapBinding(node, property)) throw Error('Detach the source variable before editing this gap.')
      return commitEdit(node, property, requested, undefined, true)
    }
    if (style.rowGap === style.columnGap && ui.canRestoreLayoutDeclaration(node.style, 'gap') &&
        !recovery.hasPhysicalGapPreview(node)) {
      return commitEdit(node, 'gap', requested)
    }
    if (ui.gapAxes.some(axis => ui.gapBinding(node, axis))) {
      throw Error('Detach the source variable before editing this gap.')
    }
    return commitStyleGroup(node, version, ui.gapAxes.map(axis => [axis, requested]), 'saveFlexLayout')
  }

  function fixedDistribution(node, property) {
    return property === 'justify-content' ? 'start' : recovery.previousFixedDistribution(node, property) ?? 'normal'
  }

  async function changeFlowDirection(node, version, requested) {
    const style = getComputedStyle(node)
    if (style.flexDirection === requested) return
    const changes = [['flex-direction', requested]]
    if (ui.supportsPhysicalGaps(style) && style.flexWrap !== 'nowrap' &&
        style.flexDirection.startsWith('column') !== requested.startsWith('column')) {
      const main = style.justifyContent
      const cross = style.alignContent
      if (main !== cross && (ui.autoSpacing(main) || ui.autoSpacing(cross))) {
        if (ui.autoSpacing(cross)) changes.push(['justify-content', cross])
        else changes.push(['justify-content', 'start'])
        if (ui.autoSpacing(main)) changes.push(['align-content', main])
        else changes.push(['align-content', fixedDistribution(node, 'align-content')])
      }
    }
    if (changes.length === 1) return commitEdit(node, 'flex-direction', requested)
    return commitStyleGroup(node, version, changes, 'saveFlexLayout')
  }

  // Both axes of one Grid quick pick save as one operation, so a single Undo restores the original size.
  async function commitGridTracks(node, version, changes) {
    const editRoute = currentRoute
    const selected = selection.current
    const selectedVersion = selectionVersion
    const isCurrent = () => isCurrentRoute(editRoute, version)
    // Like a single Grid edit, a quick pick stays tied to the selection that opened its picker.
    const targetCurrent = () => isCurrent() && selectedVersion === selectionVersion && selection.current === selected
    if (selected !== node || !targetCurrent() || comparing || loadingRoute || journalRevision === null ||
        changes.some(([property]) => !canEdit(node, property) || !ui.gridLayoutSupports(node, property))) {
      throw Error('The selected container no longer supports this Grid edit.')
    }
    const target = ui.describePreviewTarget(node)
    const sourceContext = ui.describeSourceContext(node)
    const entries = []
    const sameTarget = () => targetCurrent() && ui.matchesPreviewTarget(node, target) && entries.every(entry =>
      ui.ownsPreviewDeclaration(entry) && ui.gridLayoutSupports(node, entry.property) && ui.gridTrackCurrent(entry))
    const rollback = () => { for (const entry of entries.toReversed()) discardTemporary(entry) }
    const evidence = ++evidenceVersion
    let records, captureEnabled
    try {
      for (const [property, requested, baseline] of changes) {
        if (!sameTarget()) throw Error('Selection changed. Try the edit again.')
        requireGridTrack(node, property, baseline)
        const entry = await apply(node, property, requested, targetCurrent, { gridLayout: true })
        entry.liveTarget = target
        entries.push(entry)
      }
      const frameState = readFrameState()
      records = await Promise.all(entries.map(async entry => ({
        ...await editRecord(entry, target, { editRoute, sourceContext, capturedState: frameState }),
        intent: 'selected occurrence only',
      })))
      if (!sameTarget()) throw Error('The grid template changed. Try the edit again.')
      captureEnabled = (await write({ type: 'saveGridTracks', records }, editRoute, version)).visualEvidence === true
    } catch (error) {
      rollback()
      throw error
    }
    if (!isCurrent()) {
      rollback()
      if (currentRoute === editRoute) window.phaseAInspectorReady = loadRoute()
      return
    }
    const grouped = records.map(record => ({ ...record, group: records[0].id }))
    if (sameTarget()) {
      for (const entry of entries) temporary.delete(entry)
      grouped.forEach((record, index) => recovery.remember(record, entries[index]))
      if (captureEnabled) ui.captureEditEvidence?.(node, panel, records[0], () => evidence === evidenceVersion && sameTarget())
    } else {
      grouped.forEach((record, index) => {
        const entry = entries[index]
        const owned = ui.ownsPreviewDeclaration(entry)
        if (node.isConnected && (!owned || !ui.gridTrackCurrent(entry))) recovery.rememberInterruptedGrid(record, entry, owned)
        else recovery.remember(record)
      })
      rollback()
      recoveryRequested = true
    }
    reportRecovery()
  }

  // One Typography value for several text layers of the selection saves as one operation:
  // every target is previewed first, a failure rolls all of them back, and one Undo restores them.
  // Template-scoped targets return null from the caller and keep the per-target path.
  async function commitTextGroup(selected, version, changes) {
    const editRoute = currentRoute
    const isCurrent = () => isCurrentRoute(editRoute, version)
    const textTargets = ui.textTargets(selected)
    if (!isCurrent() || selection.current !== selected || !selected.isConnected || comparing || loadingRoute || journalRevision === null ||
        changes.some(([property, requested, node]) => !textTargets.includes(node) || !canEdit(node, property) || !CSS.supports(property, requested))) {
      throw Error('Selection changed. Try the edit again.')
    }
    const updates = changes.map(([property, requested, node]) => ({
      node, property, requested, target: ui.describePreviewTarget(node), sourceContext: ui.describeSourceContext(node),
    }))
    const entries = []
    const sameTargets = () => isCurrent() && updates.every(({ node, target }) => ui.matchesPreviewTarget(node, target))
    const valid = () => sameTargets() && entries.every(ui.ownsPreviewDeclaration)
    const rollback = () => { for (const entry of entries.toReversed()) discardTemporary(entry) }
    const evidence = ++evidenceVersion
    let records, captureEnabled
    try {
      for (const { node, property, requested, target } of updates) {
        if (!sameTargets()) throw Error('Selection changed. Try the edit again.')
        const entry = await apply(node, property, requested, sameTargets)
        entry.liveTarget = target
        entries.push(entry)
      }
      const frameState = readFrameState()
      records = await Promise.all(entries.map((entry, index) =>
        editRecord(entry, updates[index].target, { editRoute, sourceContext: updates[index].sourceContext, capturedState: frameState })))
      if (!valid()) throw Error('The text target changed. Try the edit again.')
      captureEnabled = (await write({ type: 'saveTypography', records }, editRoute, version)).visualEvidence === true
    } catch (error) {
      rollback()
      throw error
    }
    const attached = valid()
    if (!attached) rollback()
    if (!isCurrent()) {
      if (currentRoute === editRoute) window.phaseAInspectorReady = loadRoute()
      return
    }
    records.forEach((record, index) => {
      if (attached) temporary.delete(entries[index])
      recovery.remember({ ...record, group: records[0].id }, attached ? entries[index] : undefined)
    })
    if (attached && captureEnabled) {
      ui.captureEditEvidence?.(selected, panel, records[0], () => evidence === evidenceVersion && valid())
    }
    recoveryRequested ||= !attached
    reportRecovery()
  }

  async function commitStyleGroup(node, version, changes, type, effectContext) {
    const effects = Boolean(effectContext)
    const layout = type === 'saveFlexLayout' || type === 'saveGap'
    const label = effects ? 'effect' : type === 'saveGap' ? 'gap' : type === 'saveFlexLayout' ? 'flex layout' : 'corner radii'
    const editRoute = currentRoute
    // Selecting another element after the edit starts must not detach a saved preview from its own
    // target: only the route, the target identity and the owned declarations decide that. Effects
    // stay tied to their open settings and therefore to the selection.
    const isCurrent = () => isCurrentRoute(editRoute, version) && (!effects || effectContext.stillSelected())
    if (!isCurrent() || selection.current !== node || comparing || loadingRoute || journalRevision === null || changes.some(([property, value]) =>
      !canEdit(node, property) || !CSS.supports(property, value) || (layout && !ui.canRestoreLayoutDeclaration(node.style, property)))) {
      throw Error('The selected ' + label + ' cannot be edited and restored safely.')
    }
    const target = ui.describePreviewTarget(node)
    const entries = []
    const frameState = readFrameState()
    const sameTarget = () => isCurrent() && ui.matchesPreviewTarget(node, target) && (!effects || readFrameState() === frameState)
    const valid = () => {
      const style = getComputedStyle(node)
      return sameTarget() && (!layout || ui.supportsPhysicalGaps(style)) &&
        entries.every(entry => ui.ownsPreviewDeclaration(entry) && (effects
          ? ui.effects.matches(ui.effects.parse(entry.property, entry.observed), ui.effects.parse(entry.property, ui.effects.currentValue(node, entry.property, style))) &&
            ui.effects.source(node, entry.property, entry.effectOriginalInline).signature === entry.effectsSource
          : style.getPropertyValue(entry.property) === entry.observed))
    }
    const rollback = () => { for (const entry of entries.toReversed()) discardTemporary(entry) }
    const sourceContext = effects ? ui.describeSourceContext(node) : undefined
    const evidence = ++evidenceVersion
    let records, captureEnabled
    try {
      for (const [property, requested] of changes) {
        if (!sameTarget()) throw Error('Selection changed. Try the edit again.')
        if (effects && ui.effects.read(node, property, recovery.originalStyleInline(node, property)).key !==
            effectContext.snapshot.state[property].key) throw Error('The effect changed. Try the edit again.')
        const entry = await apply(node, property, requested, sameTarget)
        entry.liveTarget = target
        entries.push(entry)
      }
      records = await Promise.all(entries.map(async (entry, index) => ({
        ...await editRecord(entry, target, { editRoute, sourceContext, capturedState: frameState ?? null }),
        ...(effects ? { effectInteraction: effectContext.id, effectSourceValue: changes[index][2] } :
          { intent: 'selected occurrence only' }),
      })))
      if (!valid() || readFrameState() !== frameState) throw Error('The ' + label + ' target changed. Try the edit again.')
      captureEnabled = (await write({ type, records }, editRoute, version)).visualEvidence === true
    } catch (error) {
      const takeovers = effects ? entries.filter(entry => !ui.ownsPreviewDeclaration(entry)) : []
      rollback()
      if (takeovers.length && isCurrentRoute(editRoute, version)) recovery.suspendEffectTakeovers(takeovers, [])
      throw error
    }
    const attached = valid() && readFrameState() === frameState
    const takeovers = effects ? entries.filter(entry => !ui.ownsPreviewDeclaration(entry)) : []
    if (!attached) rollback()
    if (!isCurrentRoute(editRoute, version)) {
      if (currentRoute === editRoute) window.phaseAInspectorReady = loadRoute()
      return
    }
    if (attached) for (const entry of entries) temporary.delete(entry)
    records.forEach((record, index) => {
      recovery.remember({ ...record, group: records[0].id, ...(layout ? { layout: true } : {}) }, attached ? entries[index] : undefined)
    })
    if (takeovers.length) recovery.suspendEffectTakeovers(takeovers, records.map(record => record.id))
    if (attached && captureEnabled) {
      ui.captureEditEvidence?.(node, panel, records[0], () => evidence === evidenceVersion && valid())
    }
    recoveryRequested ||= !attached
    reportRecovery()
    return attached ? records[0].id : null
  }

  async function commitEffect(node, version, stillSelected, snapshot, id, action) {
    if (!effectsSession.current(snapshot)) throw Error('The effect changed. Reopen its settings and try again.')
    const rows = ui.effects.change(snapshot, id, action)
    if (rows === snapshot.rows) return false
    const changes = ui.effects.commitChanges(snapshot, rows)
    const group = changes.length ? await commitStyleGroup(node, version, changes, 'saveEffects', { stillSelected, snapshot, id }) : null
    if ((group || !changes.length) && stillSelected()) {
      effectsSession.remember(snapshot, rows, group, changes, id)
      return true
    }
    return false
  }

  async function commitStroke(node, version, stillSelected, action) {
    const path = currentRoute
    const frame = readFrameState()
    const target = ui.describePreviewTarget(node)
    const sameTarget = () => stillSelected() && !comparing && !loadingRoute && journalRevision !== null &&
      ui.matchesPreviewTarget(node, target)
    const style = getComputedStyle(node)
    if (!sameTarget() || overlayFor(node) || !ui.supportsStroke(node, style)) throw Error('Selection changed. Try the edit again.')
    const changes = ui.strokeChanges(node, style, action)
    if (!changes.every(([property, value]) =>
      (canEdit(node, property) || (action.type === 'add' && property === 'border-color')) &&
      CSS.supports(property, value) && ui.canRestoreStrokeDeclaration(node.style, property))) {
      throw Error('This border cannot be edited and restored safely.')
    }
    const entries = []
    const settled = () => sameTarget() && readFrameState() === frame && !overlayFor(node) &&
      ui.supportsStroke(node, style) && entries.every(entry => ui.ownsPreviewDeclaration(entry) &&
        style.getPropertyValue(entry.property) === entry.observed)
    const discard = () => { for (const entry of [...entries].reverse()) discardTemporary(entry) }
    const sourceContext = ui.describeSourceContext(node)
    const evidence = ++evidenceVersion
    let records, captureEnabled
    try {
      for (const [property, value] of changes) {
        if (!sameTarget()) throw Error('Selection changed. Try the edit again.')
        const entry = await apply(node, property, value, sameTarget)
        entry.liveTarget = target
        entries.push(entry)
      }
      if (entries.length) {
        records = await Promise.all(entries.map(entry => editRecord(entry, target, {
          editRoute: path, sourceContext, capturedState: frame ?? null,
        })))
        if (!settled()) throw Error('The stroke changed while editing. Try the edit again.')
        captureEnabled = (await write({ type: 'saveStroke', records }, path, version)).visualEvidence === true
      }
    } catch (error) {
      discard()
      throw error
    }
    const attached = settled()
    if (!attached) discard()
    if (!isCurrentRoute(path, version)) {
      if (currentRoute === path) window.phaseAInspectorReady = loadRoute()
      return false
    }
    if (records) {
      if (attached) for (const entry of entries) temporary.delete(entry)
      records.forEach((record, index) => recovery.remember(
        { ...record, group: records[0].id, stroke: true }, attached ? entries[index] : undefined,
      ))
      recoveryRequested ||= !attached
      if (attached && captureEnabled) ui.captureEditEvidence?.(
        node, panel, records[0], () => evidence === evidenceVersion && settled(),
      )
      reportRecovery()
    }
    if (attached) {
      if (action.type === 'weight') strokeScope = action.mode
      else if (['preset', 'remove', 'add'].includes(action.type)) strokeScope = action.scope ?? null
    }
    return attached
  }

  const paddingProperties = axis => axis === 'vertical' ? ui.sharedPadding.properties : ['padding-left', 'padding-right']

  function paddingScope(node, axis, pending) {
    const template = templatePaddingPreviews ? ui.templatePreview.of(node) : undefined
    const properties = paddingProperties(axis)
    const supports = peer => properties.every(property => canEdit(peer, property) && ui.supportsSpacingVariable(peer, property))
    if (template) {
      const candidates = ui.templatePreview.nodes({ template, target: { tag: node.localName, slot: node.getAttribute('data-slot') } })
      const style = getComputedStyle(node)
      const baseline = properties.map(property => pending?.get(node)?.get(property)?.before ?? style.getPropertyValue(property))
      const sourceOf = (peer, property) => recovery.templateSource(peer, property, pending?.get(peer)?.get(property))
      const sources = properties.map(property => sourceOf(node, property))
      let blocked = sources.includes(null) || (!templateSourcePreviews && sources.some(source => typeof source === 'string'))
      const members = blocked ? [] : candidates.filter(peer => {
        const owners = peer === node ? sources : properties.map(property => sourceOf(peer, property))
        const matches = sources.filter((source, index) => source === owners[index]).length
        // A record sharing just one side would receive a different source
        // change from the two-side preview.
        if (owners.includes(null) || matches === 1) {
          blocked = true
          return false
        }
        if (!matches) return false
        const peerStyle = getComputedStyle(peer)
        if (!supports(peer) || !properties.every((property, index) =>
          (pending?.get(peer)?.get(property)?.before ?? peerStyle.getPropertyValue(property)) === baseline[index])) {
          blocked = true
          return false
        }
        return true
      })
      return { template, candidates, members: blocked ? [] : members, sources, blocked: blocked || !members.includes(node) }
    }
    const members = axis === 'vertical' ? ui.sharedPadding.members(node) : []
    return { members: members.every(supports) ? members : [] }
  }

  async function commitPaddingPair(selected, version, axis, scope, requested, options) {
    const editRoute = currentRoute
    // As in commitStyleGroup, a later selection change leaves this padding preview attached.
    const isCurrent = () => isCurrentRoute(editRoute, version)
    if (!isCurrent() || selection.current !== selected || comparing || !selected.isConnected || journalRevision === null) {
      throw Error('Selection changed. Try the edit again.')
    }
    const { template, members: sharedMembers } = scope
    const shared = !template && axis === 'vertical' && sharedMembers.length > 0
    const members = template || shared ? sharedMembers : [selected]
    const properties = paddingProperties(axis)
    const sharedPadding = shared ? selected.getAttribute(ui.sharedPadding.attribute) : undefined
    const sameSet = (left, right) => {
      if (left.length !== right.length) return false
      const current = new Set(left)
      return right.every(node => current.has(node))
    }
    const pending = new Map()
    function sameMembers() {
      if (template) {
        const current = paddingScope(selected, axis, pending)
        return current.template === template && !current.blocked &&
          sameSet(current.candidates, scope.candidates) && sameSet(current.members, members) &&
          scope.sources.every((source, index) => source === current.sources[index])
      }
      if (axis !== 'vertical') return true
      const current = paddingScope(selected, axis)
      return !current.template && sameSet(current.members, sharedMembers) &&
        (!shared || selected.getAttribute(ui.sharedPadding.attribute) === sharedPadding)
    }
    if (scope.blocked) throw Error('These padding sides do not share one verified scope. Edit the sides separately.')
    if (!sameMembers()) throw Error('The shared rows changed. Try the edit again.')
    if (options?.spacingToken && members.every(node => properties.every(property =>
      node.style.getPropertyValue(property) === requested && ui.spacingVariableMatches(node, property, options.spacingToken.name),
    ))) return
    const entries = []
    const targets = new Map([selected, ...members.filter(peer => peer !== selected)].map(node => [node, {
      target: ui.describePreviewTarget(node),
      sourceContext: !template || node === selected ? ui.describeSourceContext(node) : undefined,
    }]))
    const evidence = ++evidenceVersion
    let records, captureEnabled
    try {
      for (const [node, { target }] of targets) {
        const sides = new Map()
        if (template) pending.set(node, sides)
        for (const property of properties) {
          if (!canEdit(node, property)) throw Error('The selected padding cannot be edited.')
          const entry = await apply(node, property, requested, isCurrent, options)
          entry.liveTarget = target
          entries.push(entry)
          if (template) sides.set(property, entry)
          if (template && entry.before !== entries[properties.indexOf(property)].before) {
            throw Error('The shared padding changed. Try the edit again.')
          }
        }
      }
      const journalEntries = template ? entries.slice(0, properties.length) : entries
      records = await Promise.all(journalEntries.map(async entry => ({
        ...await editRecord(entry, entry.liveTarget, {
          editRoute, sourceContext: targets.get(entry.node).sourceContext, tokenOptions: options, template,
          templateSourceFingerprint: template
            ? await ui.templateSourceFingerprint(scope.sources[properties.indexOf(entry.property)]) : undefined,
        }),
        sharedPadding,
      })))
      if (!isCurrent() || !sameMembers() || !entries.every(entry => ui.ownsPreviewDeclaration(entry) &&
          ui.matchesPreviewTarget(entry.node, entry.liveTarget)) ||
          (shared && !ui.sharedPadding.matchesGroup(records))) throw Error('The padding target changed. Try the edit again.')
      const type = shared ? 'saveSharedPadding' : 'savePairedPadding'
      captureEnabled = (await write({ type, records }, editRoute, version)).visualEvidence === true
    } catch (error) {
      for (const entry of entries.reverse()) discardTemporary(entry)
      throw error
    }
    const attached = isCurrent() && sameMembers() && entries.every(entry => ui.ownsPreviewDeclaration(entry) &&
      ui.matchesPreviewTarget(entry.node, entry.liveTarget)) && (!shared || ui.sharedPadding.matchesGroup(records))
    if (!attached) for (const entry of [...entries].reverse()) discardTemporary(entry)
    if (!isCurrentRoute(editRoute, version)) {
      if (currentRoute === editRoute) window.phaseAInspectorReady = loadRoute()
      return
    }
    if (attached) for (const entry of entries) temporary.delete(entry)
    records.forEach((record, index) => {
      const peers = template && attached ? entries.slice(2).filter(entry => entry.property === record.property) : []
      recovery.remember({ ...record, group: records[0].id }, attached ? entries[index] : undefined, peers)
    })
    if (attached && captureEnabled) {
      ui.captureEditEvidence?.(selected, panel, records[0], () => evidence === evidenceVersion &&
        isCurrent() && selection.current === selected && entries.every(ui.ownsPreviewDeclaration))
    }
    recoveryRequested ||= !attached
    reportRecovery()
  }
  async function editRecord(entry, target, { editRoute, sourceContext, tokenOptions, template, templateSourceFingerprint,
    capturedState = template ? undefined : readFrameState() }) {
    const frameState = capturedState && /^[a-f0-9]{64}$/.test(capturedState) ? capturedState : undefined
    if (target.anchor?.kind === 'section' && !sectionPreviewTargets) target = ui.describePreviewTarget(entry.node, false)
    const journalTarget = target.anchor && (!scopedPreviewTargets ||
      (target.anchor.kind === 'landmark' && !landmarkPreviewTargets))
      ? { tag: target.tag, id: target.id, slot: target.slot, key: target.key,
          ...(target.sourceLocation ? { sourceLocation: target.sourceLocation } : {}),
          ...(target.sourceColumnBase !== undefined ? { sourceColumnBase: target.sourceColumnBase } : {}),
          ...(target.expectedTag ? { expectedTag: target.expectedTag } : {}),
          ...(target.sourceLocator ? { sourceLocator: target.sourceLocator } : {}) }
      : target
    const effect = entry.effectsSource && await ui.templateSourceFingerprint(entry.effectsSource)
    const journalValue = value => effect ? ui.effects.serialize(entry.property, ui.effects.parse(entry.property, value)) :
      ui.appearanceJournalValue(entry.property, value)
    return {
      id: crypto.randomUUID(), route: editRoute, target: await ui.previewTargetForJournal(journalTarget), property: entry.property, before: journalValue(entry.before),
      requested: journalValue(entry.requested), observed: journalValue(entry.observed), ...tokenOptions,
      ...(entry.gridLayout ? { gridLayout: true } : {}),
      ...(effect ? { effectsSource: effect } : {}),
      restore: template || (capturedState !== 'unverified' && ui.findPreviewTarget(journalTarget, entry.node) === entry.node) ? 'unique' : 'ambiguous',
      viewport: { width: innerWidth, height: innerHeight }, frameState, ...(template ? { template } : {}),
      ...(templateSourceFingerprint ? { templateSourceFingerprint } : {}),
      intent: 'feature-template', sourceContext,
    }
  }

  async function commitButtonSize(node, version, requested) {
    const path = currentRoute
    const key = buttonSizeKey
    const isCurrent = () => isCurrentRoute(path, version)
    const before = ui.buttonSize.currentSize(node, key)
    if (buttonSizeRequiresReload || !before || confirmedButton !== node || !isCurrent() || selection.current !== node || comparing || !canEdit(node, 'button-size')) {
      throw Error('The registered Button is no longer available.')
    }
    if (requested === before) return
    if (!await ui.buttonSize.setSize(node, key, before, requested, path)) {
      throw Error('The registered Button did not confirm its new Size.')
    }
    const target = { tag: 'button', id: null, slot: 'button', key }
    const edit = { id: crypto.randomUUID(), route: path, target, property: 'button-size', before, requested, restore: 'session' }
    try {
      if (!isCurrent() || selection.current !== node) throw Error('Selection changed. Choose the Button Size again.')
      await write({ type: 'saveButtonSize', record: edit }, path, version)
    } catch (error) {
      if (isCurrent() && !await ui.buttonSize.setSize(node, key, requested, before, path).catch(() => false)) {
        buttonSizeRequiresReload = true
        throw Error('The edit could not be saved or restored. Reload the page before editing again.', { cause: error })
      }
      throw error
    }
    if (isCurrent()) recovery.remember(edit, { ...edit, node, liveTarget: target, path })
    else if (currentRoute === path) window.phaseAInspectorReady = loadRoute()
    reportRecovery()
  }

  async function changeSessionEntry(entry, forward) {
    if (entry.target.mount) {
      if (!ui.componentEdits.liveNode(entry.target)) return true // Unmount discards the instance override.
      const before = forward ? entry.beforeState : entry.afterState
      const after = forward ? entry.afterState : entry.beforeState
      const actual = await ui.componentEdits.change(entry.target, route(), before, after)
      if (!ui.componentEdits.equal(actual, after)) throw Error('The component baseline changed. Select it again.')
      return true
    }
    return ui.buttonSize.setSize(entry.node, entry.target.key, forward ? entry.before : entry.requested,
      forward ? entry.requested : entry.before, entry.path)
  }

  // Run only for attached component previews. CSS-only actions stay synchronous.
  async function rewindComponentEntries(entries, path, version, persist = () => {}) {
    const restored = []
    try {
      for (const entry of entries) {
        if (!isCurrentRoute(path, version)) throw Error('The page changed. Try again on the current page.')
        if (!await changeSessionEntry(entry, false)) throw Error('The component could not restore its original value.')
        restored.push(entry)
      }
      await persist()
    } catch (error) {
      if (isCurrentRoute(path, version)) {
        for (const entry of restored.reverse()) {
          await changeSessionEntry(entry, true).catch(() => false)
        }
      }
      throw error
    }
  }

  function pendingTextStyleForDraft(selected, targets, { label, description = '', values }) {
    if (!textStyleCatalog?.canCreate) throw Error('The text style source is unavailable for creation.')
    if (targets.length !== 1 || selected !== targets[0] ||
        ui.textStyleName(selected, textStyleCatalog) || recovery.pendingTextStyleFor(selected)) {
      throw Error('Select one text layer with no applied style.')
    }
    if (typeof label !== 'string' || !/^[a-z][a-z0-9 -]{0,69}$/i.test(label) || label !== label.trim()) {
      throw Object.assign(Error('Use a name starting with a letter. Use letters, numbers, spaces or hyphens.'), { field: 'name' })
    }
    if (typeof description !== 'string' || description.length > 240 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(description)) {
      throw Object.assign(Error('Keep the description to 240 characters.'), { field: 'description' })
    }
    const current = ui.captureTextStyle(selected)
    if (!current || ui.textStyleProperties.some(property => current[property] !== values?.[property])) {
      throw Error('The selected typography changed. Reopen Create style to capture it again.')
    }
    const name = '--text-' + label.toLowerCase().replace(/ +/g, '-')
    const computed = getComputedStyle(selected)
    if (textStyleCatalog.names.includes(name) || ui.textStyleProperties.some(property =>
      computed.getPropertyValue(name + '-' + property).trim(),
    )) throw Object.assign(Error('That style name is already in use.'), { field: 'name' })
    return { name, label, description, values: current, source: textStyleCatalog.source }
  }

  async function commitTextStyle(selected, version, targets, name, draft) {
    const editRoute = currentRoute
    const isCurrent = () => isCurrentRoute(editRoute, version)
    const currentTargets = ui.textTargets(selected)
    if (!isCurrent() || comparing || journalRevision === null || selection.current !== selected ||
        !targets.length || targets.length !== currentTargets.length || targets.some((node, index) => node !== currentTargets[index])) {
      throw Error('Selection changed. Choose the text style again.')
    }
    if (targets.length * ui.textStyleProperties.length > 50) throw Error('Select up to 10 text elements.')
    const registered = textStyleCatalog?.names.includes(name)
    const pendingTextStyle = draft ? pendingTextStyleForDraft(selected, targets, draft)
      : name !== null && !registered && targets.length === 1 && targets[0] === selected
        ? recovery.pendingTextStyles().find(style => style.name === name && style.source === textStyleCatalog?.source)
        : null
    if (name !== null && !registered && !pendingTextStyle) throw Error('This text style is unavailable.')
    const tokenOptions = registered ? { textStyleToken: { source: textStyleCatalog.source, name } } : undefined
    const updates = targets.flatMap(node => {
      if (!pendingTextStyle && (name === null ? !ui.textStyleName(node, textStyleCatalog) &&
          !recovery.pendingTextStyleFor(node) : !ui.textStyleValues(node, name))) {
        throw Error('This text style is unavailable for the selected text.')
      }
      const computed = getComputedStyle(node)
      const target = ui.describePreviewTarget(node)
      const sourceContext = ui.describeSourceContext(node)
      return ui.textStyleProperties.flatMap(property => {
        const requested = pendingTextStyle ? ui.textStyleReference(pendingTextStyle.name, property, pendingTextStyle.values[property])
          : name === null ? computed.getPropertyValue(property) : ui.textStyleReference(name, property)
        return node.style.getPropertyValue(property) === requested && node.style.getPropertyPriority(property) === ''
          ? [] : [{ node, property, requested, target, sourceContext }]
      })
    })
    if (!updates.length) return
    const entries = []
    const evidence = ++evidenceVersion
    let records, captureEnabled
    try {
      for (const { node, property, requested, target } of updates) {
        if (!isCurrent() || !canEdit(node, property)) throw Error('The selected text cannot be edited.')
        const entry = await apply(node, property, requested, isCurrent, pendingTextStyle ? { pendingTextStyle } : tokenOptions)
        entry.liveTarget = target
        entries.push(entry)
      }
      if (!isCurrent() || updates.some(({ node, target }) => !ui.matchesPreviewTarget(node, target))) {
        throw Error('Selection changed. Choose the text style again.')
      }
      records = await Promise.all(entries.map((entry, index) => {
        const { target, sourceContext } = updates[index]
        const options = pendingTextStyle && index === 0
          ? draft ? { pendingTextStyle } : { pendingTextStyleName: pendingTextStyle.name }
          : tokenOptions
        return editRecord(entry, target, { editRoute, sourceContext, tokenOptions: options })
      }))
      if (pendingTextStyle && (!isCurrent() || selection.current !== selected ||
          entries.some(entry => !ui.ownsPreviewDeclaration(entry)))) {
        throw Error('Selection changed. Choose the text style again.')
      }
      captureEnabled = (await write({ type: 'saveTextStyle', records }, editRoute, version)).visualEvidence === true
    } catch (error) {
      for (const entry of entries.reverse()) discardTemporary(entry)
      if (pendingTextStyle && error.message === 'That style name is already in use.') error.field = 'name'
      throw error
    }
    const current = isCurrent()
    const attached = current && updates.every(({ node, target }) => ui.matchesPreviewTarget(node, target)) &&
      (!pendingTextStyle || entries.every(entry => ui.ownsPreviewDeclaration(entry) &&
        ui.textStyleMatches(getComputedStyle(entry.node).getPropertyValue(entry.property), pendingTextStyle.values[entry.property])))
    if (!attached) {
      for (const entry of [...entries].reverse()) discardTemporary(entry)
    }
    if (!current) {
      if (currentRoute === editRoute) window.phaseAInspectorReady = loadRoute()
      return
    }
    records.forEach((record, index) => {
      const entry = entries[index]
      if (attached) temporary.delete(entry)
      recovery.remember({ ...record, group: records[0].id }, attached ? entry : undefined)
    })
    if (attached && captureEnabled) {
      ui.captureEditEvidence?.(selected, panel, records[0], () => evidence === evidenceVersion &&
        isCurrent() && selection.current === selected && entries.every(ui.ownsPreviewDeclaration))
    }
    recoveryRequested ||= !attached
    reportRecovery()
    return pendingTextStyle
  }

  get('undo').onclick = () => run(async () => {
    if (!comparing && effectsSession.undoLocal()) {
      touchAppUndo()
      return
    }
    const id = recovery.lastSavedId
    if (!id || comparing) return
    const requestedRoute = currentRoute
    const version = activeRouteVersion
    const entries = recovery.componentEntries(id)
    const finishEffectUndo = effectsSession.prepareUndo(id)
    const persist = () => write({ type: 'undo', id }, requestedRoute, version)
    if (entries.length) await rewindComponentEntries(entries, requestedRoute, version, persist)
    else await persist()
    if (isCurrentRoute(requestedRoute, version)) {
      recovery.forget(id)
      finishEffectUndo()
      strokeScope = null
      strokeError = ''
      reportRecovery()
    } else if (currentRoute === requestedRoute) {
      window.phaseAInspectorReady = loadRoute().finally(() => void sourceApplyUI?.checkStatus())
    }
  })
  get('clear').onclick = () => run(async () => {
    ui.closeMenu()
    if (!comparing) {
      const path = currentRoute
      const version = activeRouteVersion
      const entries = recovery.componentEntries()
      if (entries.length) await rewindComponentEntries(entries, path, version)
      if (!isCurrentRoute(path, version)) return
      comparing = true
      recovery.showOriginal()
      syncPending()
    } else {
      comparing = false
      const requestedRoute = currentRoute
      const version = activeRouteVersion
      const priorRevision = journalRevision
      try {
        const revision = await loadSavedEdits(requestedRoute, version)
        if (revision === null || !isCurrentRoute(requestedRoute, version)) return
        await restore(requestedRoute, version, revision === priorRevision)
        if (isCurrentRoute(requestedRoute, version)) journalRevision = revision
      } catch (error) {
        if (isCurrentRoute(requestedRoute, version)) comparing = true
        throw error
      }
    }
  })
  const reset = get('reset')
  reset.onclick = async () => {
    const requestedRoute = route()
    const version = activeRouteVersion
    if (reset.disabled || !await revertDialog.confirm()) return
    if (!isCurrentRoute(requestedRoute, version) || reset.disabled) return
    get(panel.hidden ? 'pending-order' : 'edits-tab').focus({ preventScroll: true })
    await run(async () => {
      const entries = recovery.componentEntries().filter(entry => !entry.target.mount)
      const persist = async () => {
        const reset = []
        try {
          // A shared component can stay mounted when its original route closes.
          // Read the journal across routes only for this project-wide action.
          const snapshot = await send({ type: 'load', route: requestedRoute, forComponentReset: true })
          if (snapshot?.revision !== journalRevision) throw Error('Saved edits changed. Try Revert all again.')
          for (const entry of [...(snapshot.componentEdits ?? snapshot.edits.filter(edit => edit.target.mount))].reverse()) {
            if (entry.previewHidden || !ui.componentEdits.liveNode(entry.target)) continue
            const actual = await ui.componentEdits.read(entry.target, requestedRoute)
            if (!ui.componentEdits.equal(actual, entry.afterState)) continue
            const original = await ui.componentEdits.change(entry.target, requestedRoute, actual, entry.beforeState)
            reset.push({ target: entry.target, original, state: actual })
          }
          for (const { target, state } of ui.componentEdits.activeOverrides()) {
            const original = await ui.componentEdits.change(target, requestedRoute, state, { overridden: false })
            reset.push({ target, original, state })
          }
          await write({ type: 'resetAll' }, requestedRoute, version)
          hasOlderComponentOverrides = false
        } catch (error) {
          for (const { target, original, state } of reset.reverse()) {
            await ui.componentEdits.change(target, requestedRoute, original, state)
          }
          throw error
        }
      }
      if (entries.length) await rewindComponentEntries(entries, requestedRoute, version, persist)
      else await persist()
      comparing = false
      if (isCurrentRoute(requestedRoute, version)) {
        effectsSession.clear()
        recovery.clear()
        syncPending()
      } else {
        window.phaseAInspectorReady = loadRoute().finally(() => void sourceApplyUI?.checkStatus())
        await window.phaseAInspectorReady
      }
    })
  }
  function updateRestorationState() {
    if (!dock) return
    const unavailable = journalRevision === null || buttonSizeRequiresReload || comparing ||
      recovery.hasConflicts || recovery.hasUnattached || recovery.hasSessionPreview || get('status').hasAttribute('data-error')
    host.dataset.previewRestoration = loadingRoute ? 'pending' : unavailable ? 'unavailable' : 'ready'
  }
  function reportRecovery() {
    updateRestorationState()
    syncPending()
    const notice = get('status')
    if (notice.hasAttribute('data-error')) return
    const message = buttonSizeRequiresReload ? 'Reload the page to clear the previous Button Size preview.' :
      comparing ? '' : recovery.hasConflicts
      ? 'The app changed a previewed style. Your edit is still saved.'
      : recovery.hasUnattached ? 'Some saved previews could not be restored.' :
        recovery.hasSessionPreview ? 'Some previews last only while this page stays open.' : ''
    if (notice.textContent !== message) status(message)
  }
  async function restore(requestedRoute, version, fromOriginal = false) {
    await recovery.restore(() => isCurrentRoute(requestedRoute, version) && !comparing, fromOriginal)
    if (isCurrentRoute(requestedRoute, version)) reportRecovery()
  }
  function validSnapshot(snapshot) {
    return Number.isSafeInteger(snapshot?.revision) && Array.isArray(snapshot.edits) && typeof snapshot.route === 'string'
  }
  function acceptSnapshot(snapshot) {
    textStyleDefinitions = Array.isArray(snapshot.textStyleDefinitions) ? snapshot.textStyleDefinitions : []
    buttonSizeKey = typeof snapshot.buttonSizeKey === 'string' ? snapshot.buttonSizeKey : null
    savedRoute = snapshot.route
    scopedPreviewTargets = snapshot.scopedPreviewTargets === true
    landmarkPreviewTargets = snapshot.landmarkPreviewTargets === true
    sectionPreviewTargets = snapshot.sectionPreviewTargets === true
    templatePreviews = snapshot.templatePreviews === true
    templateSourcePreviews = snapshot.templateSourcePreviews === true
    templatePaddingPreviews = snapshot.templatePaddingPreviews === true
    groupedGapPreviews = snapshot.groupedGapPreviews === true
    previewVisibility = snapshot.previewVisibility === true
    projectWideRevert = snapshot.projectWideRevert === true
    if (Array.isArray(snapshot.pending)) pendingRows = snapshot.pending
  }
  async function loadSavedEdits(requestedRoute, version) {
    const snapshot = await send({ type: 'load', route: requestedRoute })
    if (!isCurrentRoute(requestedRoute, version)) return null
    if (!validSnapshot(snapshot)) throw Error('Restart the local helper with the updated Inspector.')
    acceptSnapshot(snapshot)
    hasOlderComponentOverrides = ui.componentEdits.activeOverrides().some(({ target }) => {
      const firstEdit = snapshot.edits.find(edit => edit.target.mount === target.mount && edit.target.field === target.field)
      return !firstEdit || firstEdit.beforeState.overridden
    })
    recovery.load(snapshot.edits.filter(edit => edit.route === snapshot.route || edit.template), snapshot.route, requestedRoute)
    return snapshot.revision
  }
  let currentRoute = route()
  async function loadRoute() {
    numericScrub?.cancel()
    expandedCorners = new WeakSet()
    const requestedRoute = currentRoute
    const version = ++activeRouteVersion
    loadingRoute = true
    if (dock) host.dataset.previewRestoration = 'pending'
    journalRevision = null
    scopedPreviewTargets = false
    landmarkPreviewTargets = false
    sectionPreviewTargets = false
    templatePreviews = false
    templateSourcePreviews = false
    templatePaddingPreviews = false
    groupedGapPreviews = false
    previewVisibility = false
    projectWideRevert = false
    colorCatalog = null
    spacingCatalog = null
    fontFamilies = []
    textStyleCatalog = null
    textStyleDefinitions = []
    textStyleUnavailable = false
    buttonSizeKey = null
    confirmedButton = null
    status('')
    for (const entry of Array.from(temporary).reverse()) discardTemporary(entry)
    effectsSession.clear()
    recovery.clear({ keepMountedGridState: true })
    renderActions()
    try {
      const [revision, catalog, spacing, textStyles, families] = await Promise.all([
        loadSavedEdits(requestedRoute, version),
        send({ type: 'colorCatalog' }).catch(() => null),
        send({ type: 'spacingCatalog' }).catch(() => null),
        send({ type: 'textStyleCatalog' }).then(catalog => ({ catalog }), () => ({ catalog: null, unavailable: true })),
        send({ type: 'fontFamilyCatalog' }).catch(() => []),
      ])
      if (revision === null || !isCurrentRoute(requestedRoute, version)) return
      fontFamilies = Array.isArray(families) ? families : []
      colorCatalog = catalog
      spacingCatalog = spacing
      textStyleCatalog = textStyles.catalog
      textStyleUnavailable = Boolean(textStyles.unavailable)
      await restore(requestedRoute, version)
      if (isCurrentRoute(requestedRoute, version)) journalRevision = revision
    } catch (error) {
      if (isCurrentRoute(requestedRoute, version)) status(error.message, true)
    } finally {
      if (isCurrentRoute(requestedRoute, version)) {
        loadingRoute = false
        updateRestorationState()
        syncPending()
        await pickDestination()
        if (isCurrentRoute(requestedRoute, version)) {
          renderSelection()
          queueRecovery()
        }
      }
    }
  }
  function queueRecovery() {
    if (recoveryScheduled || !recoveryRequested || numericScrub || busy || loadingRoute || comparing) return
    recoveryScheduled = true
    requestAnimationFrame(() => {
      recoveryScheduled = false
      if (numericScrub || busy || loadingRoute || comparing || route() !== currentRoute) return
      recoveryRequested = false
      if (!recovery.needsRestore) return
      const requestedRoute = currentRoute
      const version = activeRouteVersion
      void run(() => restore(requestedRoute, version), { background: true })
    })
  }
  function onRouteChange() {
    if (currentRoute === route()) return
    buttonSizeRequiresReload ||= pendingButtonSize || recovery.hasAttachedButtonSize
    currentRoute = route()
    revertDialog.dismiss()
    comparing = false
    recoveryRequested = false
    window.phaseAInspectorReady = loadRoute().finally(() => void sourceApplyUI?.checkStatus())
    selection.select(null)
  }
  const observedAttributes = new Set(['id', 'data-slot', 'data-inspector-target', 'role', 'style', 'class', 'data-theme', 'hidden',
    'fill', 'stroke', 'fill-opacity', 'stroke-opacity', 'opacity', 'visibility', 'data-localhost-inspector-layer-hidden', 'aria-hidden', 'aria-labelledby', 'aria-label', 'aria-selected', 'open', 'data-state',
    ui.sharedPadding.attribute, ui.templatePreview.attribute])
  new MutationObserver(mutations => {
    const records = mutations.filter(record => record.type !== 'attributes' ||
      observedAttributes.has(record.attributeName) || ui.isPreviewContextAttribute(record.attributeName))
    if (!records.length) return
    onRouteChange()
    selection.refresh()
    if (numericScrub && !numericScrub.valid()) numericScrub.cancel()
    const selected = selection.current
    if (!busy && !loadingRoute && selected?.parentElement) {
      const template = templatePaddingPreviews && ui.templatePreview.of(selected)
      const marker = ui.templatePreview.attribute
      const matchesTemplate = node => ui.templatePreview.of(node) === template
      const templateChanged = template && records.some(record => {
        if (record.type === 'attributes') return matchesTemplate(record.target) || paddingOutlineMembers.includes(record.target)
        if (record.type !== 'childList') return false
        const selector = '[' + marker + '="' + CSS.escape(template) + '"]'
        return [...record.addedNodes, ...record.removedNodes].some(node =>
          node instanceof Element && (node.matches(selector) || node.querySelector(selector)))
      })
      const legacyChanged = (selected.hasAttribute(ui.sharedPadding.attribute) || fields.querySelector('button.li-padding-scope')) &&
        records.some(record => (record.type === 'childList' ||
          [ui.sharedPadding.attribute, marker, 'data-inspector-target', 'hidden'].includes(record.attributeName)) &&
          (record.target === selected || record.target === selected.parentElement ||
            record.target.parentElement === selected.parentElement))
      const selectionPaintChanged = records.some(record => selected.contains(record.target) ||
        (record.type === 'attributes' && record.target.contains(selected)))
      const effectStylesChanged = fields.querySelector('.li-effects-section') && records.some(record =>
        record.target.parentElement?.closest('style') || record.target instanceof Element && record.target.closest('style, head') ||
        [...record.addedNodes, ...record.removedNodes].some(node => node instanceof Element && node.matches('style, link[rel=stylesheet]')))
      if (templateChanged || legacyChanged || selectionPaintChanged || effectStylesChanged) {
        renderFields({ keepPopup: ui.effectPopupCurrent(root) !== false })
      }
    }
    const styleChanges = records.filter(record => ['style', 'class', 'data-theme'].includes(record.attributeName))
    const node = selection.current
    if (node && records.some(record => record.target === node &&
      (record.type === 'childList' || ['class', 'data-slot', 'data-inspector-component'].includes(record.attributeName)))) {
      void inspectSelectedComponent(node, currentRoute).catch(() => {})
    }
    if (isCanvasExpanded?.() && colorCatalog && styleChanges.some(record =>
      record.target === document.documentElement || record.target === document.body)) {
      if (fields.querySelector('.li-canvas-section')) renderFields({ keepPopup: true })
      else ui.syncCanvasBackground(host, colorCatalog)
    }
    if ((colorCatalog || spacingCatalog || textStyleCatalog) && !busy && !loadingRoute && node &&
      styleChanges.some(record => record.target.contains(node) || node.contains(record.target))) {
      const targets = [node, ...ui.textTargets(node)]
      if (fields.querySelector('.li-spacing-variable-pill') || targets.some(target => ['background-color', 'color', 'border-color', 'gap', 'font-family'].some(
        property => target.style.getPropertyValue(property).startsWith('var('),
      ))) renderFields({ keepPopup: true })
    }
    if (!recovery.hasRecords) return
    recoveryRequested ||= styleChanges.length !== records.length || recovery.hasTargetClassChange(styleChanges) ||
      ((recovery.hasScopedEdits || recovery.hasTemplateEdits) && styleChanges.some(record => record.attributeName === 'class')) ||
      (!busy && !loadingRoute && !comparing && recovery.hasStyleConflict(styleChanges))
    queueRecovery()
  }).observe(document.documentElement, {
    childList: true, subtree: true, characterData: true, attributes: true,
  })
  function refreshResponsiveSpacing() {
    const node = selection.current
    if (!node || busy || loadingRoute) return
    const pills = fields.querySelectorAll('.li-spacing-variable-pill')
    if (!pills.length) return
    const style = getComputedStyle(node)
    if (Array.from(pills).some(pill => pill.dataset.spacingProperties.split(' ').some(property =>
      style.getPropertyValue(property) !== pill.textContent + 'px',
    ))) renderFields({ keepPopup: true })
  }
  function refreshResponsiveLayout() {
    if ((recovery.hasGridEdits || recovery.hasEffectsEdits) && !comparing) {
      recoveryRequested = true
      queueRecovery()
    }
    const node = selection.current
    if (!busy && !loadingRoute && node && (fields.querySelector('.li-grid-layout') || ui.isGrid(getComputedStyle(node)))) renderFields()
    else if (!busy && !loadingRoute && node && fields.querySelector('.li-effects-section')) {
      renderFields({ keepPopup: ui.effectPopupCurrent(root) !== false })
    } else refreshResponsiveSpacing()
  }
  let effectInteractionFrame
  function checkEffectInteraction(event) {
    if (event.composedPath().includes(host) || comparing || effectInteractionFrame ||
        (!selection.current && !recovery.hasEffectsEdits)) return
    effectInteractionFrame = requestAnimationFrame(() => {
      effectInteractionFrame = undefined
      if (loadingRoute || comparing) return
      if (recovery.hasEffectsEdits && recovery.hasEffectStateChange()) {
        recoveryRequested = true
        queueRecovery()
      }
      if (busy || numericScrub) return
      const node = selection.current
      if (!node) return
      const previous = effectsSession.cached(node)
      if (effectsSession.read(node) !== previous) renderFields({ keepPopup: ui.effectPopupCurrent(root) !== false })
    })
  }
  for (const event of ['focusin', 'focusout', 'pointerover', 'pointerout', 'keydown', 'pointerdown']) {
    document.addEventListener(event, checkEffectInteraction, true)
  }
  for (const event of ['transitionend', 'transitioncancel']) {
    document.addEventListener(event, change => {
      if (ui.effects.properties.includes(change.propertyName)) checkEffectInteraction(change)
    }, true)
  }
  window.addEventListener('focus', () => void refreshJournal())
  // The workspace asks after another view of this app (a live Design System card) may have saved.
  document.addEventListener('refresh-inspector-journal', () => void refreshJournal())
  host.addEventListener('inspector-source-changed', () => {
    const node = selection.current
    if (!node?.isConnected || !currentComponent?.directSource) return
    directSourceDirty = true
    const remote = currentComponent.remote === true
    const previousProps = JSON.stringify(liveComponentProps(node))
    void (async () => {
      const deadline = performance.now() + 400
      while (selection.current === node && node.isConnected && performance.now() < deadline) {
        const currentProps = JSON.stringify(liveComponentProps(node))
        if (currentProps !== previousProps) break
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      // A source change can rebuild bundles: React 19 lookups must read them afresh.
      if (remote) ui.remoteSource?.invalidate()
      if (selection.current === node && node.isConnected) await inspectSelectedComponent(node, currentRoute, { keep: remote })
    })()
  })
  window.addEventListener('resize', refreshResponsiveLayout)
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    refreshResponsiveLayout()
    if (!isCanvasExpanded?.() || !colorCatalog) return
    if (fields.querySelector('.li-canvas-section')) renderFields({ keepPopup: true })
    else ui.syncCanvasBackground(host, colorCatalog)
  })
  window.addEventListener('popstate', onRouteChange)
  window.addEventListener('hashchange', onRouteChange)
  window.navigation?.addEventListener('currententrychange', onRouteChange)
  window.phaseAInspectorReady = loadRoute().finally(() => void sourceApplyUI?.checkStatus())
  // Selection can display the live node while saved edits and tokens load.
  // Mutation controls continue to follow loadRoute's existing readiness gate.
  if (dock) document.dispatchEvent(new Event('workspace-inspector-listening'))
})()
