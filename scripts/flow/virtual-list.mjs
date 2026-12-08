// Half-open interval of rows intersecting the viewport plus its overscan.
export function rowWindow(count, rowHeight, overscan, top, height) {
  const first = Math.min(count, Math.max(0, Math.floor(top / rowHeight) - overscan))
  return [first, Math.max(first, Math.min(count, Math.ceil((top + height) / rowHeight) + overscan))]
}

// The content element holds scroll extent. Rows in the overlap keep their DOM,
// focus and event handlers. The caller owns row data and its logical order.
export function createVirtualList({ container, content, rowHeight, overscan = 8, renderRow, onWindowChange }) {
  const body = content ?? container.ownerDocument.createElement('div')
  if (!content) container.append(body)
  body.style.position = 'relative'
  let items = [], mounted = new Map(), start = -1, end = -1

  function update() {
    const [from, to] = rowWindow(items.length, rowHeight, overscan, container.scrollTop, container.clientHeight)
    if (from === start && to === end) return
    start = from
    end = to
    for (const [index, node] of mounted) {
      if (index < from || index >= to) {
        node.remove()
        mounted.delete(index)
      }
    }
    let before = null
    for (let i = to - 1; i >= from; i--) {
      let node = mounted.get(i)
      if (!node) {
        node = renderRow(items[i], i)
        Object.assign(node.style, { position: 'absolute', top: i * rowHeight + 'px', minWidth: '100%', boxSizing: 'border-box' })
        body.insertBefore(node, before)
        mounted.set(i, node)
      }
      before = node
    }
    onWindowChange?.(from, to)
  }

  const resize = new ResizeObserver(update)
  resize.observe(container)
  container.addEventListener('scroll', update, { passive: true })
  return {
    setItems(next) {
      items = next
      mounted = new Map()
      body.replaceChildren()
      body.style.height = items.length * rowHeight + 'px'
      start = end = -1
      update()
    },
    reveal(index) {
      if (index < 0 || index >= items.length) return
      const top = index * rowHeight
      if (top < container.scrollTop) container.scrollTop = top
      else if (top + rowHeight > container.scrollTop + container.clientHeight) {
        container.scrollTop = top + rowHeight - container.clientHeight
      }
      update()
      return mounted.get(index)
    },
    destroy() {
      container.removeEventListener('scroll', update)
      resize.disconnect()
      mounted.clear()
      if (!content) body.remove()
    },
  }
}
