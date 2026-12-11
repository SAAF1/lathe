// Evaluated in the app page (Playwright serializes it standalone) or imported by the sheet and run
// against a same-origin iframe. Keep references to the original nodes so a rerender cannot redirect
// a screenshot to a different instance at the same DOM position.
export function inspectPhotoRoots(doc = document, win = window) {
  const hostTags = new Set([4, 5, 6, 26, 27])
  const compositeTags = new Set([0, 1, 2, 11, 14, 15])
  const internalWrapper = /^(?:Styled\(|Emotion|WithEmotionCache|ForwardRef|Memo\(|Primitive\.)|^(?:Context|Provider|Consumer|Anonymous)$|^Mui[A-Z][\w]*Root$/
  const paperSelector = '.MuiPopover-paper, .MuiDrawer-paper, .MuiDialog-paper'
  const rolePanelSelector = '[role="dialog"], [role="menu"]'

  function committedFiber(node) {
    const key = Object.keys(node).find(k => k.startsWith('__reactFiber$'))
    let fiber = key && node[key]
    if (!fiber) return null
    if (fiber.alternate) {
      let root = fiber
      while (root.return) root = root.return
      if (root !== root.stateNode?.current) fiber = fiber.alternate
    }
    return fiber
  }

  function hasHostDescendant(start) {
    const stack = [start]
    let steps = 0
    while (stack.length) {
      if (++steps > 40) return true
      const cur = stack.pop()
      if (!cur) continue
      if (hostTags.has(cur.tag)) return true
      if (cur.child) stack.push(cur.child)
      if (cur !== start && cur.sibling) stack.push(cur.sibling)
    }
    return false
  }

  function fiberComponentName(fiber) {
    const type = fiber?.type
    const name = type?.displayName || type?.render?.displayName || type?.render?.name ||
      type?.type?.displayName || type?.type?.name || type?.name || null
    return typeof name === 'string' && /^[A-Z][\w$]*$/.test(name) && !internalWrapper.test(name) ? name : null
  }

  function identities(node) {
    const pair = attr => {
      try {
        const parts = JSON.parse(node.getAttribute(attr))
        return Array.isArray(parts) && typeof parts[0] === 'string' && parts[0] && typeof parts[1] === 'string' && parts[1]
          ? { source: parts[0], name: parts[1] } : null
      } catch { return null }
    }
    if (node.hasAttribute('data-inspector-instance')) {
      const found = pair('data-inspector-source')
      return found ? [found] : []
    }
    if (node.hasAttribute('data-inspector-component')) {
      const found = pair('data-inspector-component-definition')
      return found ? [found] : []
    }
    const slot = node.getAttribute('data-slot')
    const fiber = committedFiber(node)
    const owner = fiber?._debugOwner
    const out = []
    // A component's creation site is its caller. The HOST element's JSX source
    // names the defining file. Require its owner's single, direct host root.
    if (owner && fiber.stateNode === node && fiber.return === owner && !fiber.sibling &&
        owner.child === fiber && fiber._debugSource?.fileName) {
      const type = owner.type
      const name = type?.displayName || type?.render?.displayName || type?.render?.name || type?.name
      if (name) out.push({ file: fiber._debugSource.fileName, name, slot })
    }
    // An explicit data-slot vetoes heuristic class/fiber fallbacks so unregistered or shared slots never misattribute.
    if (slot) return out.length ? out : [{ slot }]
    // MUI composes base classes before the outermost component's root class (e.g. MuiButtonBase-root MuiButton-root),
    // except modal portals which append MuiModal-root after MuiDrawer-root / MuiPopover-root / MuiDialog-root.
    const muiClasses = new Set()
    let muiClass = null
    for (const token of node.classList) {
      if (!/^Mui[A-Z][\w]*-root$/.test(token)) continue
      muiClasses.add(token)
      if (token === 'MuiModal-root' && muiClass) continue
      muiClass = token
    }
    if (muiClass) out.push({ muiClass })
    // Walk composite fibers above this DOM node while it remains the sole rendered DOM host (ignoring
    // zero-DOM siblings like Emotion's <Insertion>), stopping at the nearest parent DOM host or portal.
    if (fiber && fiber.stateNode === node) {
      let owners = null
      if (fiber._debugOwner) {
        owners = new Set()
        for (let o = fiber._debugOwner, i = 0; o && i < 24; o = o._debugOwner, i++) owners.add(o)
      }
      const seen = new Set()
      let cur = fiber
      for (let hops = 0; cur.return && hops < 24; hops++) {
        const parent = cur.return
        if (hostTags.has(parent.tag)) break
        if (parent.child !== cur || cur.sibling) {
          let multiHost = false
          for (let sib = parent.child; sib; sib = sib.sibling) {
            if (sib !== cur && hasHostDescendant(sib)) { multiHost = true; break }
          }
          if (multiHost) break
        }
        if (compositeTags.has(parent.tag)) {
          // When React's owner chain is available, skip pass-through wrappers (providers, guards) that did not create this DOM.
          if (owners && !owners.has(parent) && !(parent.alternate && owners.has(parent.alternate))) { cur = parent; continue }
          const name = fiberComponentName(parent)
          if (name && !seen.has(name)) {
            const stripped = name.replace(/\$?\d+$/, '')
            const superseded = (muiClasses.has('Mui' + name + '-root') && 'Mui' + name + '-root' !== muiClass) ||
              (muiClasses.has('Mui' + stripped + '-root') && 'Mui' + stripped + '-root' !== muiClass)
            if (!superseded) { seen.add(name); out.push({ fiberName: name }) }
          }
        }
        cur = parent
      }
    }
    return out
  }

  function visualTarget(node) {
    const rect = node.getBoundingClientRect()
    const isFullPortal = rect.width >= win.innerWidth - 4 && rect.height >= win.innerHeight - 4 &&
      (node.getAttribute('role') === 'presentation' ||
        [...node.classList].some(cls => /^Mui(?:Modal|Popover|Drawer|Dialog)-root$/.test(cls)))
    if (!isFullPortal) return { target: node, isPortalPanel: false }
    const visible = sel => [...node.querySelectorAll(sel)]
      .filter(el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    const papers = visible(paperSelector)
    if (papers.length === 1) return { target: papers[0], isPortalPanel: true }
    const panels = visible(rolePanelSelector)
    return panels.length === 1 ? { target: panels[0], isPortalPanel: true } : { target: node, isPortalPanel: false }
  }

  const painted = color => color && color !== 'transparent' && !/^rgba\(.*?,\s*0\)$/.test(color)
  const hasPaint = style => painted(style.backgroundColor) || style.backgroundImage !== 'none' ||
    ['Top', 'Left', 'Bottom', 'Right'].some(side => parseFloat(style['border' + side + 'Width']) &&
      painted(style['border' + side + 'Color']))
  const hasDirectText = (el, style) => painted(style.color) &&
    [...el.childNodes].some(child => child.nodeType === 3 && child.textContent.trim())

  function hasVisualDescendant(node) {
    let checked = 0
    for (const child of node.querySelectorAll('*')) {
      if (++checked > 24) break
      if (!child.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
      const box = child.getBoundingClientRect()
      if (box.width < 2 || box.height < 2) continue
      if (child.matches('img') && child.complete && child.naturalWidth > 0) return true
      if (child.matches('svg') && child.children.length > 0) return true
      if (child.matches('canvas,video,input,textarea,select,fieldset,progress,meter')) return true
      const style = win.getComputedStyle(child)
      if (hasPaint(style) || hasDirectText(child, style)) return true
    }
    return false
  }

  function eligible(node, isPortalPanel = false) {
    const hiddenAnchor = node.matches('svg') ? node.parentElement : node
    if (!node.isConnected || hiddenAnchor?.closest('[hidden],[inert],[aria-hidden="true"],dialog:not([open])') ||
        !node.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
    const rect = node.getBoundingClientRect()
    const tallNarrowPanel = isPortalPanel && rect.width <= 520 && rect.height <= win.innerHeight
    if (rect.width < 2 || rect.height < 2 || rect.width > Math.min(win.innerWidth, 1280) ||
        (!tallNarrowPanel && rect.height > Math.min(win.innerHeight, 512)) || node.getClientRects().length !== 1) return false
    const style = win.getComputedStyle(node)
    if (node.matches('div,span,section') && !node.innerText?.trim() &&
        !node.querySelector('img,svg,canvas,video,input,button,select,textarea')) return false
    if (hasPaint(style)) return true
    if (node.matches('img')) return node.complete && node.naturalWidth > 0
    if (node.matches('svg')) return node.children.length > 0
    if (hasDirectText(node, style)) return true
    return hasVisualDescendant(node)
  }

  // A privacy-safe fingerprint of visible text: never raw text or machine paths.
  function textHash(text) {
    let hash = 0x811c9dc5
    for (const char of String(text ?? '').replace(/\s+/g, ' ').trim()) {
      hash ^= char.codePointAt(0)
      hash = Math.imul(hash, 0x01000193) >>> 0
    }
    return hash.toString(16).padStart(8, '0')
  }

  // The same evidence without its debug file path, so capture and a live page count the same set.
  function locatorKey(evidence) {
    const { file, source, name, slot, muiClass, fiberName } = evidence
    if (source && name) return 'inspector:' + JSON.stringify({ source, name })
    if (file && name) return 'debugSource:' + JSON.stringify({ name, slot: slot ?? null })
    if (slot) return 'slot:' + JSON.stringify({ slot })
    if (muiClass) return 'muiClass:' + JSON.stringify({ muiClass })
    return 'fiberName:' + JSON.stringify({ fiberName })
  }

  const candidates = []
  for (const node of doc.body.querySelectorAll('*')) {
    const found = identities(node)
    if (!found.length) continue
    const { target, isPortalPanel } = visualTarget(node)
    if (!eligible(target, isPortalPanel)) continue
    const rect = target.getBoundingClientRect()
    const hasText = Boolean(target.innerText?.trim())
    const area = Math.round(rect.width * Math.min(rect.height, 512))
    for (const evidence of found) candidates.push({ node, target, isPortalPanel, evidence, hasText, area })
  }
  const totals = new Map()
  for (const candidate of candidates) {
    const key = locatorKey(candidate.evidence)
    const index = totals.get(key) ?? 0
    totals.set(key, index + 1)
    candidate.locator = { matchKind: key.slice(0, key.indexOf(':')), key, index,
      textHash: textHash(candidate.target.innerText ?? candidate.target.textContent) }
  }
  for (const candidate of candidates) candidate.locator.total = totals.get(candidate.locator.key)

  async function box(index) {
    const { node, target, isPortalPanel, evidence } = candidates[index]
    const key = JSON.stringify(evidence)
    if (!eligible(target, isPortalPanel) || !identities(node).some(entry => JSON.stringify(entry) === key)) return null
    const rectNow = target.getBoundingClientRect()
    const tallPanel = isPortalPanel && rectNow.height > 512
    // Chromium checks clipping and visual occlusion, including overlays that
    // pass pointer events through and are invisible to elementFromPoint.
    const visible = await new Promise(done => {
      const observer = new win.IntersectionObserver(([entry]) => {
        clearTimeout(timeout)
        observer.disconnect()
        const topSliceVisible = entry.intersectionRect.top <= entry.boundingClientRect.top + 1 &&
          entry.intersectionRect.height >= Math.min(entry.boundingClientRect.height, 512) - 1
        done(entry.isVisible && (tallPanel ? topSliceVisible : entry.intersectionRatio === 1))
      }, { trackVisibility: true, delay: 100, threshold: tallPanel ? 0.5 : 1 })
      const timeout = setTimeout(() => { observer.disconnect(); done(false) }, 750)
      observer.observe(target)
    })
    if (!visible || !target.isConnected || !identities(node).some(entry => JSON.stringify(entry) === key)) return null
    const { x, y, width, height, right, bottom } = target.getBoundingClientRect()
    const clippedHeight = tallPanel ? Math.min(height, 512) : height
    if (x < 0 || y < 0 || right > win.innerWidth || (tallPanel ? y + clippedHeight > win.innerHeight : bottom > win.innerHeight)) return null
    return { x, y, width, height: clippedHeight }
  }
  return { candidates, box }
}
