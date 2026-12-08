// The Design System Layers tree in the left sidebar: boards → sub-sections → frames, with the
// workspace Layers keyboard model. Activating a row reveals that frame on the sheet; keyboard
// focus stays in the tree.
import { addLayerRow, toggleLayerBranch, updateLayerSelection } from './workspace-layer-row.mjs'

const ui = window.LocalhostInspector
const icons = { board: 'section', section: 'frame', family: 'instance', icons: 'instance', item: 'instance' }

export function createDesignSystemLayers({ onReveal }) {
  const element = ui.element('div', 'ds-layers')
  element.hidden = true
  const scroller = ui.element('div', 'ds-layers-scroll')
  element.append(ui.element('h2', 'ds-layers-title', 'Layers'), scroller)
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

  return {
    element,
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
