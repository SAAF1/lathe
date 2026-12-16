import { flowRoute } from './page-state.mjs'
import { createVariantPanels } from './variant-panels.mjs'
import { createWorkspaceLayers } from './workspace-layers.mjs'
import { componentHintForNode, isLayoutOrUtility } from './layer-component-hint.mjs'
import { createCoverageFooter } from './workspace-coverage.mjs'
import { isolateColor } from './color-preview.mjs'
import { previewSpacing } from './spacing-preview.mjs'
import './inventory-ui.mjs'
import { createDesignSystemSheet } from './design-system-sheet.mjs'
import { createScreenXRay, xrayHostId } from './screen-xray.mjs'
import { createPaneSplit } from './sidebar-split.mjs'

const ui = window.LocalhostInspector

export function connectSidebar({ data, dock, getFrame, selectedRoute, livePage, navigate, warmNavigation, reviewNavigation,
  isReviewOpen, onCloseReview, onCloseDesignSystem, onOpenFeedback, focusResult, showConnectionHelp, getOutline, onOpenOutline, onHoverSketch }) {
  const host = document.querySelector('#workspace-sidebar')
  const root = host.attachShadow({ mode: 'open' })
  const styles = ui.element('style')
  styles.textContent = ui.tokens + ui.styles + ui.panelStyles
  const layout = ui.element('link')
  layout.rel = 'stylesheet'
  layout.href = './sidebar.css'
  const rail = ui.element('nav', 'rail')
  rail.setAttribute('aria-label', 'Workspace')
  const file = ui.action('File', 'workspaceFile')
  const variables = ui.action('Variables', 'variables')
  rail.append(file, variables)
  const pane = ui.element('div', 'pane')
  const header = ui.element('header', 'project')
  const name = ui.element('strong', '', data.projectName || location.host)
  const inspectorToggle = document.querySelector('#inspector-toggle')
  const toolbar = inspectorToggle.parentElement
  const nextControl = inspectorToggle.nextElementSibling
  header.append(name)
  const reviewPane = ui.element('div', 'workspace-variants')
  reviewPane.append(ui.element('h2', '', 'Variants'), reviewNavigation)
  const variantSplit = createPaneSplit(ui, { pane, top: reviewPane, label: 'Resize Variants and Layers', storageKey: 'inspectorVariantsHeight' })
  const split = variantSplit.element
  let textStyleFormRequest = 0
  const recipeProperties = ['fontFamily', 'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing']
  function openTextStyleForm(entry, anchor, onBack, onCreated, onDismiss) {
    const inspector = dock.firstElementChild
    if (!inspector || dock.inert) return null
    const id = ++textStyleFormRequest
    const values = Object.fromEntries(ui.textStyleProperties.map((property, index) => [property, entry.value[recipeProperties[index]]]))
    const bounds = anchor.closest('.li-type-row').getBoundingClientRect()
    function result(event) {
      if (typeof event.detail !== 'string') return
      let response
      try { response = JSON.parse(event.detail) } catch { return }
      if (response?.id !== id) return
      inspector.removeEventListener('variables-text-style-form-result', result)
      if (response.action === 'back') onBack?.()
      else {
        if (response.action === 'created') onCreated?.()
        else onDismiss?.()
        if (anchor.isConnected) anchor.focus({ preventScroll: true })
      }
    }
    inspector.addEventListener('variables-text-style-form-result', result)
    const detail = JSON.stringify({ id, values, left: bounds.right + 8, top: bounds.top })
    const opened = !inspector.dispatchEvent(new CustomEvent('open-variables-text-style-form', { detail, cancelable: true }))
    if (opened) return () => {
      inspector.removeEventListener('variables-text-style-form-result', result)
      inspector.dispatchEvent(new Event('close-variables-text-style-form'))
      onDismiss?.()
    }
    inspector.removeEventListener('variables-text-style-form-result', result)
    return null
  }

  let restoreColor
  function colorPreview(entry) {
    restoreColor?.()
    restoreColor = null
    if (!entry) return
    const doc = getFrame().contentDocument
    if (liveScan && liveScan.page.id === livePage()?.id && doc?.body) {
      restoreColor = isolateColor(doc, liveScan.entries, entry.id, ui.colorChannels(entry.value))
    }
  }
  // X-Ray draws only the lens chosen in the File dropdown, from the latest live scan.
  const xray = createScreenXRay({ getDocument: () => getFrame().contentDocument, verdictService: Boolean(data.designSystem),
    currentEntries: () => open && destination === 'File' && liveScan?.page.id === livePage()?.id ? liveScan.entries : null })
  let sourceComponentNames = new Map()
  let slotComponentNames = new Map()
  let sheetComponentNames = new Set()
  let catalogComponentNames = new Set()
  let inventoryComponentNames = new Set()
  const rebuildInventoryNames = () => {
    inventoryComponentNames = new Set([...catalogComponentNames, ...sheetComponentNames])
  }
  let sheetInventoryLoaded = false
  function ensureSheetComponentNames() {
    if (sheetInventoryLoaded || !data.designSystem) return
    sheetInventoryLoaded = true
    fetch('./api/design-system').then(response => {
      if (!response.ok) { sheetInventoryLoaded = false; return null }
      return response.json()
    }).then(payload => {
      if (!payload) return
      const sheet = payload?.value ?? payload
      const names = new Set()
      for (const section of sheet?.sections ?? []) {
        for (const item of section.items ?? []) {
          if (item.type === 'component' && !isLayoutOrUtility(item.name)) names.add(item.name)
        }
      }
      if (!names.size) { sheetInventoryLoaded = false; return }
      sheetComponentNames = names
      rebuildInventoryNames()
      if (open && !variantPanels.active) panel.refreshLayers()
    }).catch(() => { sheetInventoryLoaded = false })
  }
  const layers = createWorkspaceLayers({
    componentFor: node => ui.registeredComponentName(node) ||
      (node.hasAttribute('data-inspector-instance')
        ? sourceComponentNames.get(node.getAttribute('data-inspector-source'))
        : slotComponentNames.get(node.getAttribute('data-slot'))) ||
      componentHintForNode(node, inventoryComponentNames),
    getDocument: () => getFrame().contentDocument,
    selectNode: focusResult,
    getOutline,
    warmNavigation,
    onOpenOutline: openLayerOutline,
    onHoverSketch,
  })
  let selectionDocument
  function syncLayerHover(event) {
    if (event.currentTarget !== getFrame().contentDocument) return
    const target = event.composedPath()[0]
    layers.setHovered(target === selectionDocument ? null : target)
  }
  function syncLayerSelection(event) {
    if (event.currentTarget !== getFrame().contentDocument) return
    const selected = event.composedPath()[0]
    const group = ui.readNodeList(event)
    layers.setSelected(selected === selectionDocument ? null : selected, group, true)
    panel.setTextSelection(group.length ? group : selected === selectionDocument ? [] : [selected])
  }
  function watchLayerSelection() {
    const doc = getFrame().contentDocument
    if (doc === selectionDocument) return
    selectionDocument?.removeEventListener('workspace-inspector-hover', syncLayerHover, true)
    selectionDocument?.removeEventListener('workspace-inspector-selection', syncLayerSelection, true)
    selectionDocument = doc
    selectionDocument?.addEventListener('workspace-inspector-hover', syncLayerHover, true)
    selectionDocument?.addEventListener('workspace-inspector-selection', syncLayerSelection, true)
  }
  watchLayerSelection()
  let destination = 'File'
  const pageScope = () => selectedRoute() ?? livePage()?.id
  const panel = ui.createVariablesPanel({
    renderLayers: layers.render,
    onInventoryOpen: () => { ensureCapturedAudit(); schedule(true) },
    onOpenProject: openVariables,
    currentPageId: () => selectedRoute() ?? livePage()?.id,
    onColorPreview: colorPreview,
    onXRay: lens => { xray.setLens(lens); if (lens) schedule(true) },
    onTextTargets(hits, select = false) {
      const doc = getFrame().contentDocument
      const nodes = [...new Set(hits.map(hit => hit.node))]
      if (nodes.some(node => !node?.isConnected || node.ownerDocument !== doc)) {
        if (select) invalidate()
        else if (doc) ui.dispatchNodeList(doc, 'preview-inspector-text', [])
        return false
      }
      return doc && ui.dispatchNodeList(doc, select ? 'select-inspector-text' : 'preview-inspector-text', nodes)
    },
    onCreateTextStyle: openTextStyleForm,
    onSpacingPreview: hits => previewSpacing(getFrame().contentDocument, hits),
    onPage: async pageId => {
      if (livePage()?.id !== pageId && !await goToPage(pageId)) throw Error('Screen unavailable')
    },
    onReveal: async (occurrence, entry, isCurrent) => {
      const ticket = ++navigation
      const currentRequest = () => isCurrent() && ticket === navigation
      const pageId = occurrence.pageId
      const remembered = frames.get(pageId)
      const current = livePage()
      if (current?.id !== pageId || (remembered && current.frameId !== remembered)) {
        const opened = await goToPage(pageId)
        if (!currentRequest()) return
        if (!opened) return 'This screen could not be opened.'
      }
      const page = livePage()
      const doc = getFrame().contentDocument
      if (!currentRequest()) return
      if (!page || page.id !== pageId || !doc?.body) return 'This screen could not be opened.'
      const scan = ui.scanVariablesPage(doc, page, catalogs)
      const latest = scan.entries.find(item => item.id === entry.id)
      const node = latest && ui.findVariableOccurrence(latest, occurrence)?.node
      if (!node?.isConnected) {
        dirty = true
        captureLive()
        return 'This use changed. Choose a current result.'
      }
      suppressScope++
      try { return focusResult(node) }
      finally { activeScope = pageScope(); suppressScope-- }
    },
  })
  const coverageFooter = createCoverageFooter(ui, data)
  // With a connected app, the Variables destination becomes the Design System Sheet.
  const designSystem = data.designSystem
    ? createDesignSystemSheet({ viewport: document.querySelector('#viewport'), dock, onClose: onCloseDesignSystem,
      frames: data.frames ?? [], appViewport: data.viewport, livePhotoInspect: Boolean(data.livePhotoInspect),
      replayPolicy: { syntheticData: data.syntheticData === true, sandboxActive: data.sandboxActive === true },
      onOpenFrame(id) {
        show('File')
        if (document.body.hasAttribute('data-expanded')) onOpenOutline('frame:' + id)
        else navigate(id)
      } })
    : null
  pane.append(header, reviewPane, split, panel.element)
  // Variables mode keeps the same divider: Design system sources above, their Layers tree below.
  const sourcesSplit = designSystem && createPaneSplit(ui, { pane, top: designSystem.sourceList,
    label: 'Resize Design system and Layers', storageKey: 'inspectorDesignSystemSourcesHeight', defaultHeight: 240 })
  if (designSystem) pane.append(designSystem.sourceList, sourcesSplit.element, designSystem.layersPanel)
  if (coverageFooter) pane.append(coverageFooter)
  const grip = ui.element('div', 'grip')
  grip.tabIndex = 0
  grip.setAttribute('role', 'separator')
  grip.setAttribute('aria-label', 'Resize workspace sidebar')
  grip.setAttribute('aria-orientation', 'vertical')
  const layerStyles = layout.cloneNode()
  layerStyles.href = './workspace-layers.css'
  root.append(styles, layout, layerStyles, rail, pane, grip)
  ui.bindTooltips(root)

  let open = false
  let navigation = 0
  let catalogs = {}
  let catalogKey = ''
  const scans = new Map()
  const frames = new Map()
  const mapped = new Set(data.frames.map(frame => frame.route))
  let captured
  let observedDoc
  let observer
  let timer
  let idle
  let scheduledDoc
  let scheduledRoute
  let backgroundScan
  let activeScope
  let liveScan
  let liveURL
  let dirty = true
  let inventoryChanged = false
  let suppressScope = 0

  async function goToPage(id) {
    const frameId = frames.get(id) ?? data.frames.find(item => item.route === id && !item.steps.length)?.id
    if (!frameId) return false
    suppressScope++
    try {
      return await navigate(frameId)
    } finally { activeScope = pageScope(); suppressScope-- }
  }

  function publish() {
    inventoryChanged = false
    panel.update(ui.variablesInventory([...scans.values()], catalogs.componentCatalog?.revision, catalogs.tokenPolicyRevision), {
      fontDocument: getFrame().contentDocument,
      canCreateTextStyle: catalogs.canCreateTextStyle === true,
    })
    const checked = [...mapped].filter(route => scans.has(route) &&
      (!catalogs.tokenPolicyRevision || scans.get(route).tokenPolicyRevision === catalogs.tokenPolicyRevision)).length
    const componentsChecked = [...mapped].filter(route => scans.get(route)?.componentCoverage === 'configurable-definitions' &&
      (!catalogs.componentCatalog || (scans.get(route).verifiedComponentRoots && scans.get(route).componentRevision === catalogs.componentCatalog.revision))).length
    const coverage = count => count < mapped.size ? count + ' of ' + mapped.size + ' mapped pages inspected.' : ''
    const skipped = catalogs.componentCatalog?.skippedFiles?.length ?? 0
    const componentMessage = [coverage(componentsChecked), skipped ? skipped + ' source files could not be indexed.' : ''].filter(Boolean).join(' ')
    panel.setCoverage(coverage(checked), componentMessage)
  }

  function observeRoot(root) {
    observer.observe(root, { attributes: true, subtree: true, childList: true, characterData: true })
  }

  function observe(doc) {
    if (doc === observedDoc) return
    observer?.disconnect()
    observedDoc?.removeEventListener('input', invalidate, true)
    observedDoc?.removeEventListener('change', invalidate, true)
    observedDoc?.defaultView?.removeEventListener('resize', invalidate)
    observedDoc?.fonts?.removeEventListener('loadingdone', invalidate)
    observedDoc = doc
    dirty = true
    doc.defaultView.addEventListener('resize', invalidate)
    doc.fonts?.addEventListener('loadingdone', invalidate)
    observer = new doc.defaultView.MutationObserver(records => {
      if (records.some(record => {
        if (record.target.closest?.('#localhost-inspector-outlines')) return false
        return record.type !== 'childList' || [...record.addedNodes, ...record.removedNodes]
          .some(node => node.id !== 'localhost-inspector-spacing-preview' && node.id !== xrayHostId)
      })) invalidate()
    })
    doc.addEventListener('input', invalidate, true)
    doc.addEventListener('change', invalidate, true)
  }

  function captureLive() {
    if (!open) return
    const page = livePage()
    const doc = getFrame().contentDocument
    if (!doc?.body || !page) return
    observe(doc)
    if (!dirty && liveURL === doc.URL && liveScan?.page.frameId === page.frameId) return
    dirty = false
    liveURL = doc.URL
    const scope = pageScope()
    const scopeChanged = !suppressScope && scope !== activeScope
    activeScope = scope
    // A cached page needs lookup evidence, not references to its detached DOM.
    if (liveScan && liveScan.page.id !== page.id) {
      for (const entry of liveScan.entries) for (const use of entry.occurrences) delete use.node
    }
    colorPreview(null)
    observer.disconnect()
    observeRoot(doc.documentElement)
    liveScan = ui.scanVariablesPage(doc, page, catalogs, observeRoot)
    scans.set(page.id, liveScan)
    if (page.frameId) frames.set(page.id, page.frameId)
    else frames.delete(page.id)
    if (!data.projectName) name.textContent = doc.title || location.host
    publish()
    if (scopeChanged && destination === 'File') panel.setScope(scope)
    xray.refresh()
  }

  function invalidate() {
    dirty = true
    schedule()
  }

  function cancelScan() {
    clearTimeout(timer)
    if (idle != null) window.cancelIdleCallback(idle)
    idle = timer = null
  }

  function schedule(demand = false) {
    if (!open) return
    const doc = getFrame().contentDocument
    if (!doc?.body || doc.URL === 'about:blank') return
    const route = flowRoute(doc.location)
    // Keep the first survey of each visited route and changes inside the open
    // app on the original schedule. A replacement for an already-surveyed
    // route can wait until the user stops switching screens.
    const background = panel.showingLayers && scans.has(route) && doc !== observedDoc
    if (!demand && (timer || idle != null) && doc === scheduledDoc && route === scheduledRoute && background === backgroundScan) return
    cancelScan()
    scheduledDoc = doc
    scheduledRoute = route
    backgroundScan = background
    // Let fast navigation settle before measuring an entire app for a hidden
    // inventory. Opening an inventory supersedes the pending background scan.
    timer = setTimeout(() => {
      timer = null
      if (background && window.requestIdleCallback) {
        idle = window.requestIdleCallback(() => {
          idle = null
          captureLive()
        }, { timeout: 750 })
      } else captureLive()
    }, demand ? 0 : background ? 500 : 100)
  }

  function readCatalog(refresh = false) {
    dock.firstElementChild?.dispatchEvent(new CustomEvent('request-variables-catalog', { detail: refresh ? 'refresh' : null }))
  }
  dock.addEventListener('variables-catalog', event => {
    if (event.target !== dock.firstElementChild || typeof event.detail !== 'string' || catalogKey === event.detail) return
    catalogs = JSON.parse(event.detail)
    const defs = catalogs.componentCatalog?.definitions ?? []
    const names = new Map(defs.map(def => [JSON.stringify([def.source, def.name]), def.name]))
    const slots = new Map()
    const catNames = new Set()
    for (const def of defs) {
      if (!isLayoutOrUtility(def.name)) catNames.add(def.name)
      for (const marker of def.markers ?? []) slots.set(marker, def.name)
    }
    const namesChanged = names.size !== sourceComponentNames.size || [...names.keys()].some(key => !sourceComponentNames.has(key)) ||
      slots.size !== slotComponentNames.size || catNames.size !== catalogComponentNames.size
    sourceComponentNames = names
    slotComponentNames = slots
    catalogComponentNames = catNames
    rebuildInventoryNames()
    if (open && namesChanged && !variantPanels.active) panel.refreshLayers()
    catalogKey = event.detail
    invalidate()
  }, true)
  dock.addEventListener('variables-data-changed', () => {
    if (open) readCatalog()
  }, true)

  function ensureCapturedAudit() {
    if (captured) return
    captured = fetch('./audit.json').then(response => response.ok ? response.json() : null).then(audit => {
      for (const scan of audit?.scans ?? []) {
        if (!scans.has(scan.page.id)) { scans.set(scan.page.id, scan); inventoryChanged = true }
      }
      if (open && inventoryChanged) publish()
    }).catch(() => {}) // Legacy maps collect pages as the designer opens them.
  }

  function show(view, entry) {
    destination = view
    reviewPane.hidden = split.hidden = view !== 'File'
    const sheet = Boolean(designSystem) && view === 'Variables'
    panel.element.hidden = !open || sheet
    if (designSystem) {
      designSystem.sourceList.hidden = sourcesSplit.element.hidden = designSystem.layersPanel.hidden = !open || !sheet
      if (coverageFooter) coverageFooter.hidden = sheet
      if (sheet) designSystem.open()
      else designSystem.close()
    }
    file.setAttribute('aria-pressed', String(view === 'File'))
    variables.setAttribute('aria-pressed', String(view === 'Variables'))
    if (open && view === 'File') variantSplit.apply()
    if (open && sheet) sourcesSplit.apply()
    if (open) {
      activeScope = pageScope()
      if (inventoryChanged) publish()
      panel.setWorkspace(view === 'File', activeScope, entry)
      if (view === 'Variables' || !panel.showingLayers) ensureCapturedAudit()
      if (view === 'File' && panel.showingLayers) ensureSheetComponentNames()
      panel.refreshLayers()
      readCatalog(true)
      schedule(!panel.showingLayers)
      xray.refresh()
    } else {
      xray.refresh()
      layers.render(null)
      panel.clearPreview()
      panel.closePopup?.()
      cancelScan()
    }
  }
  const variantPanels = createVariantPanels(pane, dock, syncDock, { getOutline, onOpenOutline: openLayerOutline, onOpenFeedback })
  async function openLayerOutline(key, expanded, flowMenu) {
    const source = variantPanels.active
    await onOpenOutline(key, expanded)
    const destination = variantPanels.active
    if (!flowMenu || source === destination) return
    if (destination) {
      if (!source) layers.suspendFlowMenu()
      variantPanels.resumeFlowMenu(flowMenu)
    } else layers.resumeFlowMenu(flowMenu)
  }
  function openVariables(entry) {
    onCloseReview()
    show('Variables', entry)
  }
  file.onclick = () => { variantPanels.leave(); show('File') }
  variables.onclick = () => { variantPanels.leave(); openVariables() }
  show('File')

  const preferenceKey = data.canvasId ? 'inspectorWorkspaceOpen:' + data.canvasId : 'inspectorWorkspaceOpen'
  function remember(value) {
    try { (data.canvasId ? localStorage : sessionStorage).setItem(preferenceKey, String(value)) } catch {}
  }
  function syncDock() {
    const visible = Boolean(dock.firstElementChild) && dock.hasAttribute('data-inspector-open')
    if (open === visible) return
    open = visible
    if (open) header.append(inspectorToggle)
    else toolbar.insertBefore(inspectorToggle, nextControl)
    host.hidden = !open
    document.body.toggleAttribute('data-sidebar-open', open)
    show(destination)
    if (!variantPanels.active && dock.firstElementChild && !dock.inert) remember(open)
  }
  inspectorToggle.addEventListener('click', () => {
    const closing = dock.hasAttribute('data-inspector-open')
    if (variantPanels.active && closing) variantPanels.leave()
    if (!dock.firstElementChild) {
      restoreOpen = true
      remember(true)
      showConnectionHelp(true)
      return
    }
    remember(!closing)
    dock.firstElementChild?.dispatchEvent(new Event(closing ? 'hide-workspace-inspector' : 'open-workspace-inspector'))
    if (closing && dock.inert) dock.removeAttribute('data-inspector-open')
    syncDock()
    if (closing) inspectorToggle.focus({ preventScroll: true })
  })
  let restoreOpen = false
  try { restoreOpen = (data.canvasId ? localStorage : sessionStorage).getItem(preferenceKey) === 'true' } catch {}
  function onDockChanged() {
    if (restoreOpen && dock.firstElementChild) {
      restoreOpen = false
      showConnectionHelp(false)
      dock.firstElementChild.dispatchEvent(new Event('open-workspace-inspector'))
    }
    syncDock()
  }
  new MutationObserver(onDockChanged).observe(dock, { childList: true, attributes: true,
    attributeFilter: ['data-inspector-open'] })
  onDockChanged()
  function width(value) {
    const max = Math.min(480, Math.max(172, innerWidth - 320))
    const next = Math.min(max, Math.max(172, value))
    document.documentElement.style.setProperty('--workspace-sidebar-width', next + 'px')
    grip.setAttribute('aria-valuemin', '172')
    grip.setAttribute('aria-valuemax', String(max))
    grip.setAttribute('aria-valuenow', String(next))
  }
  width(280)
  grip.onpointerdown = event => {
    grip.setPointerCapture(event.pointerId)
    event.preventDefault()
  }
  grip.onpointermove = event => {
    if (grip.hasPointerCapture(event.pointerId)) width(event.clientX)
  }
  grip.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
    event.preventDefault()
    width(host.offsetWidth + (event.key === 'ArrowRight' ? 8 : -8))
  }
  window.addEventListener('resize', () => width(Number(grip.getAttribute('aria-valuenow'))))

  let outlineRefreshQueued = false
  return {
    hoverSketch: key => layers.setHovered(key ?? null),
    inspectVariant: variantPanels.update,
    leaveVariant: variantPanels.leave,
    setOutlineHover() {
      if (variantPanels.active) variantPanels.setOutlineHover()
      else if (open) layers.syncOutlineHover()
    },
    refreshOutline() {
      if (!open || outlineRefreshQueued) return
      outlineRefreshQueued = true
      queueMicrotask(() => {
        outlineRefreshQueued = false
        if (variantPanels.active) variantPanels.refreshOutline()
        else if (open) panel.refreshLayers()
      })
    },
    changed() {
      watchLayerSelection()
      if (xray.drawn) xray.refresh()
      if (!data.projectName) name.textContent = getFrame().contentDocument?.title || location.host
      if (open) queueMicrotask(() => {
        if (!open) return
        const scope = pageScope()
        if (destination === 'File' && !suppressScope && scope !== activeScope) panel.setScope(scope)
        activeScope = scope
        schedule()
      })
    },
  }
}
