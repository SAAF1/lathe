// Evaluated in the app page. Keep references to the original nodes so a rerender
// cannot redirect a screenshot to a different instance at the same DOM position.
export function inspectPhotoRoots() {
  function identity(node) {
    const pair = attr => {
      try {
        const parts = JSON.parse(node.getAttribute(attr))
        return Array.isArray(parts) && typeof parts[0] === 'string' && parts[0] && typeof parts[1] === 'string' && parts[1]
          ? { source: parts[0], name: parts[1] } : null
      } catch { return null }
    }
    if (node.hasAttribute('data-inspector-instance')) return pair('data-inspector-source')
    if (node.hasAttribute('data-inspector-component')) return pair('data-inspector-component-definition')
    const slot = node.getAttribute('data-slot')
    const key = Object.keys(node).find(key => key.startsWith('__reactFiber$'))
    let fiber = key && node[key]
    if (fiber?._debugOwner && fiber.alternate) {
      let root = fiber
      while (root.return) root = root.return
      if (root !== root.stateNode?.current) fiber = fiber.alternate
    }
    const owner = fiber?._debugOwner
    // A component's creation site is its caller. The HOST element's JSX source
    // names the defining file. Require its owner's single, direct host root.
    if (owner && fiber.stateNode === node && fiber.return === owner && !fiber.sibling &&
        owner.child === fiber && fiber._debugSource?.fileName) {
      const type = owner.type
      const name = type?.displayName || type?.render?.displayName || type?.render?.name || type?.name
      if (name) return { file: fiber._debugSource.fileName, name, slot }
    }
    if (slot) return { slot }
    // MUI composes base classes before the outermost component's root class (e.g. MuiButtonBase-root MuiButton-root).
    let muiClass = null
    for (const token of node.classList) {
      if (/^Mui[A-Z][\w]*-root$/.test(token)) muiClass = token
    }
    return muiClass ? { muiClass } : null
  }

  const painted = color => color && color !== 'transparent' && !/^rgba\(.*?,\s*0\)$/.test(color)
  const hasPaint = style => painted(style.backgroundColor) || style.backgroundImage !== 'none' ||
    ['Top', 'Left', 'Bottom', 'Right'].some(side => parseFloat(style['border' + side + 'Width']) &&
      painted(style['border' + side + 'Color']))
  function hasVisualDescendant(node) {
    let checked = 0
    for (const child of node.querySelectorAll('*')) {
      if (++checked > 16) break
      if (!child.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
      const box = child.getBoundingClientRect()
      if (box.width < 2 || box.height < 2) continue
      if (child.matches('img') && child.complete && child.naturalWidth > 0) return true
      if (child.matches('svg') && child.children.length > 0) return true
      if (child.matches('canvas,video,input,textarea,select,fieldset,progress,meter')) return true
      if (hasPaint(getComputedStyle(child))) return true
    }
    return false
  }
  function eligible(node) {
    if (!node.isConnected || node.closest('[hidden],[inert],[aria-hidden="true"],dialog:not([open])') ||
        !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
    const rect = node.getBoundingClientRect()
    if (rect.width < 2 || rect.height < 2 || rect.width > Math.min(innerWidth, 768) ||
        rect.height > Math.min(innerHeight, 512) || node.getClientRects().length !== 1) return false
    const style = getComputedStyle(node)
    if (node.matches('div,span,section') && !node.innerText?.trim() &&
        !node.querySelector('img,svg,canvas,video,input,button,select,textarea')) return false
    if (hasPaint(style)) return true
    if (node.matches('img')) return node.complete && node.naturalWidth > 0
    if (node.matches('svg')) return node.children.length > 0
    if (painted(style.color) && [...node.childNodes].some(child => child.nodeType === 3 && child.textContent.trim())) return true
    return hasVisualDescendant(node)
  }
  const candidates = []
  for (const node of document.body.querySelectorAll('*')) {
    const evidence = identity(node)
    if (evidence && eligible(node)) candidates.push({ node, evidence })
  }
  async function box(index) {
    const { node, evidence } = candidates[index]
    if (!eligible(node) || JSON.stringify(identity(node)) !== JSON.stringify(evidence)) return null
    // Chromium checks clipping and visual occlusion, including overlays that
    // pass pointer events through and are invisible to elementFromPoint.
    const visible = await new Promise(done => {
      const observer = new IntersectionObserver(([entry]) => {
        clearTimeout(timeout)
        observer.disconnect()
        done(entry.isVisible && entry.intersectionRatio === 1)
      }, { trackVisibility: true, delay: 100, threshold: 1 })
      const timeout = setTimeout(() => { observer.disconnect(); done(false) }, 750)
      observer.observe(node)
    })
    if (!visible || !node.isConnected || JSON.stringify(identity(node)) !== JSON.stringify(evidence)) return null
    const { x, y, width, height, right, bottom } = node.getBoundingClientRect()
    if (x < 0 || y < 0 || right > innerWidth || bottom > innerHeight) return null
    return { x, y, width, height }
  }
  return { candidates, box }
}
