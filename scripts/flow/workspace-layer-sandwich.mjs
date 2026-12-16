// A drilled-in flow list: earlier flows, the open flow's layers and later flows sit in three native
// scrollers inside one Layers tree. The tree and scrollers persist across repaints so app mutations
// never reset a position; only their rows change. No sticky positioning and no wheel forwarding.
// Guardrail: see docs/decisions/sidebar-sticky-sandwich.md
export function createLayerSandwich(ui) {
  const tree = ui.element('div', 'workspace-layers-tree')
  tree.setAttribute('role', 'tree')
  tree.setAttribute('aria-label', 'Layers')
  tree.dataset.sandwich = ''
  const areas = {}
  for (const name of ['top', 'middle', 'bottom']) {
    const scroller = ui.element('div', 'workspace-layer-scroller')
    scroller.dataset.area = name
    // A scroller is never a Tab stop: the tree keeps exactly one tabbable row.
    scroller.tabIndex = -1
    const content = ui.element('div', 'workspace-layer-area')
    scroller.append(content)
    tree.append(scroller)
    areas[name] = { scroller, content }
  }
  // Detaching the panel resets native scroll positions, so remember them and restore on paint.
  const middleScroll = new Map()
  const outer = { top: null, bottom: 0 }
  let shownFlow = null
  areas.top.scroller.addEventListener('scroll', () => {
    const s = areas.top.scroller
    if (!s.isConnected) return
    outer.top = s.scrollTop >= s.scrollHeight - s.clientHeight - 1 ? null : s.scrollTop
  }, { passive: true })
  areas.bottom.scroller.addEventListener('scroll', () => {
    if (areas.bottom.scroller.isConnected) outer.bottom = areas.bottom.scroller.scrollTop
  }, { passive: true })
  areas.middle.scroller.addEventListener('scroll', () => {
    if (shownFlow !== null && areas.middle.scroller.isConnected) middleScroll.set(shownFlow, areas.middle.scroller.scrollTop)
  }, { passive: true })

  function restore() {
    const { top, middle, bottom } = areas
    top.scroller.scrollTop = outer.top ?? top.scroller.scrollHeight
    bottom.scroller.scrollTop = outer.bottom
    middle.scroller.scrollTop = middleScroll.get(shownFlow) ?? 0
  }

  return {
    tree,
    middle: areas.middle,
    // Replace rows in place. `middle` is a fragment, or a row count for a virtual middle list.
    fill(flowKey, { top, middle, bottom, rowHeight }) {
      if (flowKey !== shownFlow) {
        // Each new open flow rests with earlier flows at their end and later flows at their start.
        outer.top = null
        outer.bottom = 0
        shownFlow = flowKey
      }
      areas.top.content.replaceChildren(top)
      areas.bottom.content.replaceChildren(bottom)
      const content = areas.middle.content
      content.removeAttribute('style')
      if (typeof middle === 'number') {
        content.replaceChildren()
        content.style.height = middle * rowHeight + 'px'
      } else content.replaceChildren(middle)
      restore()
    },
    // Leaving the drilled-in view keeps each flow's middle position for its next visit.
    leave() { shownFlow = null },
  }
}
