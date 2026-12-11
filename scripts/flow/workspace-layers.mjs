// biome-ignore-all lint/style/noExcessiveLinesPerFile: Both Layers hosts share this tree model and its selection, hover and disclosure state.
import { createVirtualList } from './virtual-list.mjs'
import { createLayerHover, revealLayerLabel } from './workspace-layer-hover.mjs'
import { addLayerRow, updateLayerSelection, visibilityButton } from './workspace-layer-row.mjs'
import { createLayerFlows } from './workspace-layer-flows.mjs'
import { layerDetails } from './workspace-layer-details.mjs'

// Inspector surfaces are siblings of the inspected app and never become layers.
const ignored = 'script,style,template,noscript,#localhost-inspector,#localhost-inspector-outlines,#localhost-inspector-dock,#localhost-inspector-spacing-preview,#localhost-inspector-xray,#localhost-inspector-text-editor'

// getRoot (optional) roots the tree at one element of the document, such as a live component card.
// Without it, the tree starts at the document body.
export function createWorkspaceLayers({ getDocument, getRoot, selectNode, componentFor, getOutline, onOpenOutline, onHoverSketch, onFlowPopover, warmNavigation }) {
  const ui = window.LocalhostInspector
  let mount
  let source
  let sourceUrl
  let selected
  let selectedGroup = new Set()
  let revealNode
  let selectingRow = false
  let virtualList
  let revealHover
  let menuKey
  let menuEvents
  function rememberMenuTarget(event) {
    menuKey = event.target.closest('[data-key][data-flow]')?.dataset.key
    setTimeout(() => { menuKey = null }, 0)
  }
  let currentTree
  let ancestryExpanded = new WeakSet()
  let previewBranches = []
  const flowNavigation = createLayerFlows({ ui, onFlowPopover, onOpenOutline, warmNavigation,
    revealBranches(keys, commit) {
      const folded = keys.filter(key => outlineDisclosure.get(key) === false)
      if (commit) for (const key of folded) outlineDisclosure.set(key, true)
      const next = commit ? [] : folded
      if (next.length !== previewBranches.length || next.some((key, i) => key !== previewBranches[i])) {
        previewBranches = next
        if (mount) paint()
      }
      if (virtualList && menuKey) {
        const row = visibleRows.find(row => row.node === menuKey)
        if (row && !row.item?.isConnected) virtualList.reveal(row.index)
      }
    },
  })
  const revealLabel = (label, center) => revealLayerLabel(mount, label, center)
  const hover = createLayerHover({ getMount: () => mount, getOutline, paint, revealLabel })
  const hiddenAttribute = 'data-localhost-inspector-layer-hidden'
  const visibilitySheets = new WeakMap()
  function toggleVisibility(node) {
    const doc = node.ownerDocument
    if (!visibilitySheets.has(doc)) {
      const sheet = new doc.defaultView.CSSStyleSheet()
      sheet.replaceSync('[' + hiddenAttribute + '] { display: none !important; }')
      doc.adoptedStyleSheets = [...doc.adoptedStyleSheets, sheet]
      visibilitySheets.set(doc, sheet)
    }
    node.toggleAttribute(hiddenAttribute)
    focused = node
    paint()
  }
  let visibleRows = []
  let focused
  let disclosure = new WeakMap()
  const outlineDisclosure = new Map()
  let previousActive
  let previousRequest
  let previousSelection
  let previousSketch
  let defaultExpanded
  const collapse = ui.action('Collapse layers', 'collapsePages', () => {
    const outline = getOutline?.()
    const hasFlows = outline?.flows?.length > 1
    defaultExpanded = !visibleRows.some(row => row.expanded)
    disclosure = new WeakMap()
    outlineDisclosure.clear()
    if (!defaultExpanded) {
      hover.clear()
      revealNode = null
      function fold(items) {
        for (const item of items) {
          outlineDisclosure.set(item.key, false)
          if (item.children?.length) fold(item.children)
        }
      }
      if (hasFlows) {
        for (const flow of outline.flows) {
          outlineDisclosure.set('flow:' + flow.key, false)
          fold(flow.items)
        }
      } else fold(outline?.items || [])
      fold(outline?.sketchItems || [])
    }
    paint()
  })
  collapse.classList.add('li-audit-collapse')
  let observer
  let pending

  function renderedChildren(parent) {
    if (parent.localName === 'svg') return []
    const result = []
    const doc = parent.ownerDocument
    const view = doc.defaultView
    for (const child of parent.children) {
      if (!(ui.isHtmlElement(child, doc) || (ui.isSvgElement(child, doc) && child.localName === 'svg')) || child.matches(ignored)) continue
      if (child.hasAttribute(hiddenAttribute)) {
        result.push(child)
        continue
      }
      const style = view.getComputedStyle(child)
      if (style.display === 'none') continue
      if (style.display === 'contents' || style.visibility === 'hidden' || style.visibility === 'collapse') {
        result.push(...renderedChildren(child))
      } else if (child.getClientRects().length) {
        result.push(child)
      }
    }
    return result
  }

  function watch(doc) {
    observer?.disconnect()
    source?.defaultView?.removeEventListener('resize', schedule)
    if (doc !== source || (doc && doc.URL !== sourceUrl)) {
      hover.clear()
      defaultExpanded = undefined
      source = doc
      sourceUrl = doc?.URL
      selectedGroup.clear()
      revealNode = null
      selected = null
      focused = null
      disclosure = new WeakMap()
      ancestryExpanded = new WeakSet()
    }
    if (!doc?.body || !mount) return
    observer = new doc.defaultView.MutationObserver(records => {
      if (records.some(record => {
        const element = record.target.nodeType === 1 ? record.target : record.target.parentElement
        if (element?.closest(ignored)) return false
        if (record.type !== 'childList') return true
        return [...record.addedNodes, ...record.removedNodes].some(node => !node.matches?.(ignored))
      })) schedule()
    })
    observer.observe(doc.body, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['aria-label', 'aria-labelledby', 'role', 'alt', 'placeholder', 'data-slot', 'data-inspector-source', 'data-inspector-instance', 'class', 'style', 'hidden', 'open'] })
    doc.defaultView.addEventListener('resize', schedule)
  }

  function visible() { return mount?.isConnected && mount.checkVisibility({ visibilityProperty: true }) }

  // Floating inspection can send a selection while the Layers iframe is hidden.
  // Paint that retained selection when docking first gives the panel a viewport.
  const whenVisible = new IntersectionObserver(() => {
    if (visible()) {
      whenVisible.disconnect()
      paint()
    }
  })

  function schedule() {
    if (!visible() || pending) return
    pending = requestAnimationFrame(() => {
      pending = null
      if (mount?.isConnected) render(mount)
    })
  }

  // A rooted tree shows only a connected root of the watched document; it never falls back to the body.
  function rootNodes() {
    if (!getRoot) return source?.body ? renderedChildren(source.body) : []
    const root = getRoot()
    return root?.isConnected && root.ownerDocument === source ? [root] : []
  }

  function setSelected(node, group = [], repeat = false) {
    const doc = getDocument()
    if (doc !== source || doc?.URL !== sourceUrl) watch(doc)
    if (node && (!node.isConnected || node.ownerDocument !== doc)) return
    if (selected === node && !selectedGroup.size && !group.length && !repeat) return
    const temporaryBranches = hover.hasTemporaryBranches
    if (node || group.length) hover.clear()
    const sameSelection = selected === node
    selectedGroup = new Set(group)
    selected = node
    const targets = node ? [node] : group
    revealNode = selectingRow ? null : targets[0]
    for (const target of targets) {
      // A rooted tree also opens its root row, which is the last ancestor it shows.
      const boundary = getRoot ? getRoot()?.parentElement : doc.body
      for (let parent = target.parentElement; parent && parent !== boundary; parent = parent.parentElement) {
        disclosure.set(parent, true)
      }
    }
    if (!visible()) return
    const current = getOutline?.()
    const visibleTarget = node && visibleRows.find(row => row.node === node)
    if (!virtualList && !temporaryBranches && visibleTarget && sameSelection && !group.length &&
        current?.activeKey === previousActive && current?.selectedKey === previousSelection) {
      for (const row of visibleRows) updateLayerSelection(row, row.node === node)
      if (revealNode) revealLabel(visibleTarget.text, true)
      revealNode = null
      return
    }
    paint()
  }

  let renameEditor
  let repaintAfterRename = false
  function renameSketch(row) {
    if (renameEditor?.isConnected) return
    const field = ui.element('input', 'workspace-layer-name-editor')
    field.type = 'text'
    field.value = row.text.textContent
    field.maxLength = 120
    field.setAttribute('aria-label', 'Layer name')
    renameEditor = field
    repaintAfterRename = false
    row.text.replaceWith(field)
    let cancelled = false
    let editedWithKeyboard = false
    field.addEventListener('keydown', event => {
      if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return
      event.preventDefault()
      event.stopPropagation()
      cancelled = event.key === 'Escape'
      editedWithKeyboard = true
      field.blur()
    })
    field.addEventListener('blur', () => {
      renameEditor = null
      field.replaceWith(row.text)
      if (!cancelled && field.value.trim()) void onOpenOutline(row.node, { name: field.value })
      if (editedWithKeyboard) row.item.focus({ preventScroll: true })
      if (repaintAfterRename && mount) paint()
    }, { once: true })
    void onOpenOutline(row.node, {})
    field.focus({ preventScroll: true })
    field.select()
  }

  function paint() {
    if (!visible()) {
      if (mount) whenVisible.observe(mount)
      return
    }
    whenVisible.disconnect()
    if (renameEditor?.isConnected) {
      repaintAfterRename = true
      return
    }
    virtualList?.destroy()
    virtualList = null
    hover.resetRows()
    const tree = ui.element('div', 'workspace-layers-tree')
    tree.setAttribute('role', 'tree')
    tree.setAttribute('aria-label', 'Layers')
    const previousFocus = mount.getRootNode().activeElement
    const restoreFocus = currentTree?.contains(previousFocus)
    const restoreEye = previousFocus?.classList.contains('workspace-layer-eye')
    const restorePointerFocus = previousFocus?.hasAttribute('data-pointer-focus')
    const rows = []
    visibleRows = rows
    let rowToReveal

    function focus(record) {
      if (!record) return
      if (virtualList && !record.item?.isConnected) virtualList.reveal(record.index)
      focused = record.node
      const previous = tree.querySelector('[role=treeitem][tabindex="0"]')
      if (previous !== record.item) {
        if (previous) previous.tabIndex = -1
        record.item.tabIndex = 0
      }
      record.item.focus()
    }

    const outline = getOutline?.()
    const activeKey = outline?.activeKey
    const selectedKey = outline?.selectedKey
    const selectedSketch = outline?.primarySketch
    const sketchChanged = selectedSketch !== previousSketch
    previousSketch = selectedSketch
    const request = outline?.disclosureRequest
    if (request && request.version !== previousRequest) {
      hover.clear()
      outlineDisclosure.set(request.key, request.expanded)
    }
    previousRequest = request?.version
    const selectionChanged = selectedKey !== previousSelection
    const activeChanged = activeKey !== previousActive
    previousActive = activeKey
    previousSelection = selectedKey
    const liveSelection = selected?.isConnected || [...selectedGroup].some(node => node.isConnected)

    // Build the logical tree first. Allocate controls only for rows we mount.
    function describe(options) {
      options.index = rows.length
      options.inSelection = Boolean(options.direct || options.parent?.inSelection)
      rows.push(options)
      return options
    }
    const roots = rootNodes()
    const deepPath = activeKey && !hover.hasTemporaryBranches ? selectedPath(roots) : []
    function findFrame(items) {
      for (const item of items ?? []) {
        if (item.key === activeKey && item.kind === 'frame') return item
        const child = findFrame(item.children)
        if (child) return child
      }
    }
    const activeFrame = deepPath.length - 1 > 5 && findFrame(outline?.items)

    function selectedPath(roots) {
      const path = []
      if (!selected?.isConnected || selectedGroup.size) return path
      let siblings = roots
      while (siblings.length) {
        const ancestor = siblings.find(node => node === selected || node.contains(selected))
        if (!ancestor) return []
        path.push(ancestor)
        if (ancestor === selected) return path
        siblings = renderedChildren(ancestor)
      }
      return []
    }

    function append(nodes, level, parent, rootLevel = level, compactBranch = null) {
      for (const node of nodes) {
        const children = renderedChildren(node)
        const branch = children.length > 0
        const expanded = branch && (compactBranch ? compactBranch.length > 1 :
          hover.expand(node, disclosure.get(node) ?? defaultExpanded ?? level === rootLevel))
        const details = layerDetails(node, branch)
        const component = componentFor(node)
        const label = component || details.label
        const hidden = node.hasAttribute(hiddenAttribute)
        const makeEye = () => visibilityButton(ui, (hidden ? 'Show ' : 'Hide ') + label, hidden, () => toggleVisibility(node))
        const record = describe({ node, level, parent, branch, expanded, label, hidden, makeEye, component,
          icon: component ? 'instance' : details.icon,
          title: component && details.label !== component ? component + ' · ' + details.label : label,
          direct: node === selected || selectedGroup.has(node),
          onToggle() {
            if (compactBranch) {
              ancestryExpanded.add(selected)
              paint()
              return
            }
            disclosure.set(node, !record.expanded)
            paint()
          },
          onSelect() {
            if (!node.isConnected || node.ownerDocument !== getDocument()) return
            selectingRow = true
            try { if (selectNode(node) !== false) setSelected(node) }
            finally { selectingRow = false }
          },
        })
        if (node === revealNode) rowToReveal = record
        if (expanded) append(compactBranch ? compactBranch.slice(1, 2) : children, level + 1, record, rootLevel,
          compactBranch?.slice(1))
      }
    }

    const pathKeys = new Set([...(outline?.pathKeys ?? []), ...previewBranches])
    function appendOutline(items, level, parent) {
      // A wide tree still offers every sibling. Reveal the selected range by
      // default and build other ranges only when the user expands them.
      if (outline?.large && items.length > 128) {
        let pageSize = 64
        while (Math.ceil(items.length / pageSize) > 128) pageSize *= 64
        for (let start = 0; start < items.length; start += pageSize) {
          const range = items.slice(start, start + pageSize)
          const first = range[0], last = range.at(-1)
          const key = 'range:' + JSON.stringify([first.key, last.key])
          const onPath = range.some(item => pathKeys.has(item.key))
          if (onPath && (activeChanged || selectionChanged)) outlineDisclosure.delete(key)
          const expanded = outlineDisclosure.get(key) ?? (onPath && defaultExpanded !== false)
          const toggle = () => { outlineDisclosure.set(key, !expanded); paint() }
          const record = describe({ node: key, level, parent,
            label: first === last ? first.label : first.label + ' – ' + last.label,
            icon: 'section', branch: true, expanded, outlineKind: 'group', onSelect: toggle, onToggle: toggle })
          if (expanded) appendOutline(range, level + 1, record)
        }
        return
      }
      for (const item of items) {
        const section = item.kind === 'section'
        const children = item.children || []
        const active = item.key === activeKey
        const containsActive = children.some(child => child.key === activeKey)
        const containsSelected = children.some(child => child.key === selectedKey)
        const direct = item.key === selectedKey && (section || !liveSelection)
        const branch = !section || children.length > 0
        const openForSelection = (active || containsActive) && (activeChanged || revealNode)
          || selectionChanged && (direct || containsSelected)
        if (openForSelection && item.key !== request?.key) outlineDisclosure.delete(item.key)
        const defaultOpen = !outline?.large || active || pathKeys.has(item.key)
        const expanded = branch && hover.expand(item.key, (section || active) && (previewBranches.includes(item.key) || (outlineDisclosure.get(item.key) ?? defaultOpen)))
        const record = describe({ node: item.key, level, parent, label: item.label, icon: item.kind,
          direct, branch, expanded: Boolean(expanded), outlineKind: item.kind,
          onSelect() { onOpenOutline(item.key, Boolean(expanded)) },
          onToggle() {
            if (!section && !active) {
              onOpenOutline(item.key, true)
              return
            }
            outlineDisclosure.set(item.key, !expanded)
            paint()
          },
        })
        if (selectionChanged && direct) rowToReveal = record
        if (!expanded) continue
        if (section) appendOutline(children, level + 1, record)
        else if ((active || (hover.document === source && item.key === (outline.sourceKey || outline.hoverKey))) && source?.body) {
          const children = roots
          const path = item === activeFrame ? deepPath : []
          if (!path.length) {
            append(children, level + 1, record)
            continue
          }
          const target = selected
          const expandedPath = ancestryExpanded.has(target)
          const toggle = ui.element('button', 'workspace-layer-ancestry-toggle', expandedPath ? '−' : '…')
          toggle.type = 'button'
          toggle.setAttribute('aria-label', expandedPath ? 'Collapse skipped ancestors' : 'Expand skipped ancestors')
          toggle.setAttribute('aria-expanded', String(expandedPath))
          toggle.style.setProperty('--layer-depth', String(level))
          toggle.onclick = () => {
            if (expandedPath) ancestryExpanded.delete(target)
            else ancestryExpanded.add(target)
            paint()
            currentTree.querySelector('.workspace-layer-ancestry-toggle')?.focus({ preventScroll: true })
          }
          record.ancestryToggle = toggle
          if (expandedPath) append(children, level + 1, record)
          else {
            tree.setAttribute('data-compressed-ancestry', '')
            const tail = path.slice(-3)
            append(tail.slice(0, 1), level + 2, record, level + 2, tail)
            for (const row of rows.slice(-3)) row.ariaLevel = level + 1 + path.indexOf(row.node)
          }
        }
      }
    }

    if (outline?.flows?.length > 1) {
      tree.dataset.flowSections = ''
      for (const flow of outline.flows) {
        const key = 'flow:' + flow.key
        const direct = key === selectedKey
        if (flow.key === outline.flowKey && (revealNode || selectionChanged && selectedKey && !direct || activeChanged && activeKey)) {
          outlineDisclosure.delete(key)
        }
        const expanded = previewBranches.includes(key) || (outlineDisclosure.get(key) ?? true)
        const section = describe({ node: key, level: 1,
          label: flow.label, icon: 'section', branch: true, expanded, outlineKind: 'flow', direct,
          onSelect() { onOpenOutline(key, expanded) },
          onToggle() { outlineDisclosure.set(key, !expanded); paint() } })
        if (expanded) appendOutline(flow.items, 2, section)
      }
    } else if (outline) appendOutline(outline.items, 1, null)
    else if (source?.body) append(rootNodes(), 1, null)
    const sketchPath = new Set()
    function revealSketch(items) {
      for (const item of items ?? []) {
        if (item.key !== selectedSketch && !revealSketch(item.children)) continue
        sketchPath.add(item.key)
        return true
      }
      return false
    }
    if (sketchChanged && selectedSketch) revealSketch(outline?.sketchItems)
    function appendSketches(items, level, parent) {
      for (const item of items ?? []) {
        const branch = item.children.length > 0
        if (sketchPath.has(item.key)) outlineDisclosure.delete(item.key)
        const expanded = branch && (outlineDisclosure.get(item.key) ?? true)
        const direct = outline.sketchSelection?.has(item.key)
        const icon = { frame: 'frame', section: 'section', stack: 'section' }[item.kind] ?? item.kind + 'Layer'
        const row = describe({ node: item.key, level, parent, label: item.label, icon, direct, branch,
          expanded, outlineKind: item.kind,
          onSelect: event => onOpenOutline(item.key, { extend: event?.shiftKey }),
          onRename: item.rename ? () => renameSketch(row) : undefined,
          onToggle() { outlineDisclosure.set(item.key, !expanded); paint() },
        })
        row.sketchId = item.key.slice(7)
        if (sketchChanged && item.key === selectedSketch) rowToReveal = row
        if (expanded) appendSketches(item.children, level + 1, row)
      }
    }
    appendSketches(outline?.sketchItems, 1, null)
    collapse.disabled = !rows.some(row => row.branch)
    const collapseLabel = rows.some(row => row.expanded) ? 'Collapse layers' : 'Expand layers'
    collapse.setAttribute('aria-label', collapseLabel)
    ui.setTooltip(collapse, collapseLabel)
    const nextFocus = rows.find(row => row.node === focused) ??
      rows.find(row => row.node === selected) ?? rows[0]
    if (!nextFocus) {
      flowNavigation.connect(mount, [], null)
      currentTree = null
      mount.replaceChildren(ui.element('p', 'workspace-layer-empty', 'No rendered layers'))
      return
    }
    const windowed = rows.length > 80
    const rendered = []
    let flowsConnected = false
    function materialize(row) {
      const container = windowed ? document.createDocumentFragment() : row.parent?.group ?? tree
      const record = addLayerRow({ ui, rows: rendered, focus, onFocus(node) { focused = node } },
        { ...row, container, eye: row.makeEye?.() })
      Object.assign(row, record)
      if (row.ariaLevel) row.item.setAttribute('aria-level', row.ariaLevel)
      if (row.ancestryToggle) (windowed ? row.item.firstElementChild : row.group).append(row.ancestryToggle)
      if (row.sketchId) {
        row.item.firstElementChild.onpointerenter = () => onHoverSketch?.(row.sketchId)
        row.item.firstElementChild.onpointerleave = () => onHoverSketch?.()
      }
      if (row === nextFocus) row.item.tabIndex = 0
      if (windowed) row.item.style.height = '32px'
      return row.item
    }
    const savedScroll = mount.scrollTop
    if (currentTree?.parentNode === mount) currentTree.replaceWith(tree)
    else mount.replaceChildren(tree)
    currentTree = tree
    function connectFlows() {
      if (flowsConnected && !(outline?.flows?.length > 1)) return
      flowsConnected = true
      flowNavigation.connect(mount, outline?.flows ?? [], outline?.flowKey, tree, selectedKey)
      if (windowed && !menuEvents && outline?.flows?.length > 1) {
        const menu = mount.getRootNode().querySelector('.workspace-layer-flow-menu')
        menuEvents = new AbortController()
        for (const name of ['pointerover', 'focusin', 'click']) {
          menu?.addEventListener(name, rememberMenuTarget, { capture: true, signal: menuEvents.signal })
        }
      }
    }
    if (windowed) {
      // addLayerRow handles activation and disclosure. Navigate the logical
      // order here, including neighbors outside the currently mounted window.
      tree.addEventListener('keydown', event => {
        if (!event.target.matches('[role=treeitem]') || event.altKey || event.ctrlKey || event.metaKey) return
        const row = rows.find(candidate => candidate.node === focused)
        if (!row) return
        let next
        switch (event.key) {
          case 'ArrowLeft': if (row.expanded) return; next = row.parent; break
          case 'ArrowRight': if (!row.expanded) return; next = rows[row.index + 1]; break
          case 'ArrowDown': next = rows[row.index + 1]; break
          case 'ArrowUp': next = rows[row.index - 1]; break
          case 'Home': next = rows[0]; break
          case 'End': next = rows.at(-1); break
          default: return
        }
        event.preventDefault()
        event.stopPropagation()
        if (next) {
          virtualList.reveal(next.index)
          focus(next)
        }
      }, true)
      let previousWindow = []
      virtualList = createVirtualList({ container: mount, content: tree, rowHeight: 32, overscan: 7, renderRow: materialize,
        onWindowChange(from, to) {
          for (const row of previousWindow) {
            if (row.index >= from && row.index < to) continue
            for (const key of ['item', 'text', 'group', 'caret', 'eye']) delete row[key]
          }
          previousWindow = rows.slice(from, to)
          rendered.length = 0
          rendered.push(...previousWindow)
          hover.setRows(previousWindow)
          if (!previousWindow.some(row => row.item.tabIndex === 0) && previousWindow.length) previousWindow[0].item.tabIndex = 0
          connectFlows()
        },
      })
      tree.style.height = rows.length * 32 + 'px'
      mount.scrollTop = savedScroll
      virtualList.setItems(rows)
      if (restoreFocus) virtualList.reveal(nextFocus.index)
      const target = revealHover ?? outline?.hoverKey
      if (target) virtualList.reveal(rows.findIndex(row => row.node === target))
    } else {
      rows.forEach(materialize)
      mount.scrollTop = savedScroll
      hover.setRows(rows)
      connectFlows()
    }
    if (restoreFocus && restorePointerFocus && nextFocus.item) nextFocus.item.dataset.pointerFocus = ''
    if (rowToReveal) {
      virtualList?.reveal(rowToReveal.index)
      revealLabel(rowToReveal.text, Boolean(revealNode))
      revealNode = null
    }
    if (restoreFocus) ((restoreEye && nextFocus.eye) || nextFocus.item)?.focus({ preventScroll: true })
  }

  function render(container, header) {
    if (container !== mount) renameEditor?.blur()
    if (header && collapse.parentNode !== header) header.append(collapse, flowNavigation.headerButton)
    const doc = getDocument()
    const resume = container && !mount
    if (container !== mount) {
      whenVisible.disconnect()
      menuEvents?.abort()
      menuEvents = null
    }
    if (!container) {
      virtualList?.destroy()
      virtualList = null
      currentTree?.remove()
      currentTree = null
      hover.clear()
      hover.resetRows()
      visibleRows = []
      flowNavigation.connect(null, [], null)
    }
    mount = container
    if (!mount || resume || doc !== source || doc?.URL !== sourceUrl) watch(doc)
    if (mount) paint()
  }

  function setHovered(node) {
    if (node?.ownerDocument && (!node.isConnected || node.ownerDocument !== getDocument())) return
    if (!visible()) return
    revealHover = node
    try { hover.update(node) } finally { revealHover = null }
  }

  return { render, setSelected, setHovered, syncOutlineHover() { if (visible()) hover.syncOutlineHover() },
    resumeFlowMenu: flowNavigation.resume, suspendFlowMenu: flowNavigation.suspend }
}
