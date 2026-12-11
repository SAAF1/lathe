// The Design System Layers tree in the left sidebar: boards → sub-sections → frames, with the
// workspace Layers keyboard model. Activating a row reveals that frame on the sheet; keyboard
// focus stays in the tree. While a photo card is live, the pane shows that component's real DOM
// layers instead, rooted at the component, until Back or the live card closes.
import { addLayerRow, toggleLayerBranch, updateLayerSelection } from './workspace-layer-row.mjs'
import { createWorkspaceLayers } from './workspace-layers.mjs'

const ui = window.LocalhostInspector
const icons = { board: 'section', section: 'frame', family: 'instance', icons: 'instance', item: 'instance' }

export function createDesignSystemLayers({ onReveal }) {
  const element = ui.element('div', 'ds-layers')
  element.hidden = true
  const scroller = ui.element('div', 'ds-layers-scroll')
  const back = ui.element('button', 'ds-layers-back', '← Back to Design System')
  back.type = 'button'
  back.hidden = true
  const componentMount = ui.element('div', 'ds-layers-scroll ds-component-layers')
  componentMount.setAttribute('role', 'region')
  componentMount.hidden = true
  element.append(ui.element('h2', 'ds-layers-title', 'Layers'), back, scroller, componentMount)
  let component = null
  // Boards start open and sub-sections closed; both choices last across renders.
  const toggled = new Set()
  let nodes = [], signature = null, active = null, focused = null

  const isOpen = node => (node.kind === 'board') !== toggled.has(node.id)

  function paint() {
    const hadFocus = scroller.contains(element.getRootNode().activeElement)
    const tree = ui.element('div', 'workspace-layers-tree')
    tree.setAttribute('role', 'tree')
    tree.setAttribute('aria-label', 'Design system layers')
    const rows = []
    function focus(record) {
      if (!record) return
      const previous = tree.querySelector('[role=treeitem][tabindex="0"]')
      if (previous && previous !== record.item) previous.tabIndex = -1
      record.item.tabIndex = 0
      record.item.focus()
    }
    const context = { ui, rows, focus, onFocus(id) { focused = id } }
    function select(id) {
      active = id
      for (const row of rows) updateLayerSelection(row, row.node === id)
      onReveal(id)
    }
    function add(node, container, level, parent) {
      const branch = Boolean(node.children?.length)
      const record = addLayerRow(context, { node: node.id, container, level, parent, label: node.label, icon: icons[node.kind],
        component: !['board', 'section'].includes(node.kind), direct: node.id === active, branch, expanded: branch && isOpen(node),
        onSelect: () => select(node.id),
        onToggle() {
          if (toggled.has(node.id)) toggled.delete(node.id)
          else toggled.add(node.id)
          toggleLayerBranch(ui, rows, record, () => { for (const child of node.children) add(child, record.group, level + 1, record) })
        } })
      if (record.expanded) for (const child of node.children) add(child, record.group, level + 1, record)
    }
    for (const node of nodes) add(node, tree, 1, null)
    if (!nodes.length) tree.append(ui.element('p', 'workspace-layer-empty', 'Nothing matches these filters.'))
    const current = rows.find(row => row.node === focused) ?? rows.find(row => row.node === active) ?? rows[0]
    if (current) current.item.tabIndex = 0
    scroller.replaceChildren(tree)
    if (hadFocus && current) current.item.focus({ preventScroll: true })
  }

  function clearComponentLayers() {
    if (!component) return
    component.doc?.removeEventListener('workspace-inspector-selection', component.onSelection, true)
    component.doc?.removeEventListener('workspace-inspector-hover', component.onHover, true)
    component.layers.render(null)
    component = null
    componentMount.replaceChildren()
    componentMount.hidden = back.hidden = true
    scroller.hidden = false
  }

  // The live component's own Layers, synced with its Inspector selection and hover like File view.
  function showComponentLayers({ label, getDocument, getRoot, selectNode, componentFor, onBack }) {
    clearComponentLayers()
    const doc = getDocument()
    const layers = createWorkspaceLayers({ getDocument, getRoot, selectNode, componentFor: componentFor ?? (() => null) })
    const onSelection = event => {
      const selected = event.composedPath()[0]
      layers.setSelected(selected === doc ? null : selected, ui.readNodeList(event), true)
    }
    const onHover = event => {
      const target = event.composedPath()[0]
      layers.setHovered(target === doc ? null : target)
    }
    doc?.addEventListener('workspace-inspector-selection', onSelection, true)
    doc?.addEventListener('workspace-inspector-hover', onHover, true)
    component = { doc, layers, onSelection, onHover }
    componentMount.setAttribute('aria-label', label + ' layers')
    back.onclick = () => (onBack ?? clearComponentLayers)()
    scroller.hidden = true
    componentMount.hidden = back.hidden = false
    layers.render(componentMount)
  }

  return {
    element,
    showComponentLayers,
    clearComponentLayers,
    get showingComponent() { return Boolean(component) },
    // Repaints only when boards, sub-sections or frames change; verdicts leave the tree alone.
    render(next) {
      const key = JSON.stringify(next)
      if (key === signature) return
      signature = key
      nodes = next
      paint()
    },
  }
}
