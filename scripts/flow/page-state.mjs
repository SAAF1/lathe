// biome-ignore-all lint/style/noExcessiveLinesPerFile: observePage is serialized into the page as one self-contained function, so its helpers cannot move to another module.
export function flowRoute(address) {
  return (address.pathname.replace(/\/$/, '') || '/') + address.search +
    (/^#!?\//.test(address.hash) ? address.hash : '')
}

// A redirect to another page often echoes the requested route in a query value
// (/login?next=%2Fadmin). Only those echoes are dropped, so every bounce lands on
// one route while ordinary query parameters stay.
export function withoutRedirectEcho(landed, requested) {
  const from = new URL(requested, landed)
  const path = address => address.pathname.replace(/\/$/, '') || '/'
  if (path(from) === path(landed)) return landed
  const echoes = new Set([requested, landed.origin + requested])
  const kept = [...landed.searchParams].filter(([, value]) => !echoes.has(value))
  if (kept.length === landed.searchParams.size) return landed
  const cleaned = new URL(landed)
  cleaned.search = new URLSearchParams(kept).toString()
  return cleaned
}

// Visible text is the readiness signal. Light DOM is read first; only when it is empty are
// open shadow roots walked (Web Components, Lit, Shoelace), within a node budget so large pages
// stay fast. Images and SVG never count, so a logo-only loading shell waits. Only when the page itself
// has no text are its loaded same-origin child frames read, one level deep: an icon-only app shell
// (Lathe's own live view, opened by an outer Lathe) shows its text in an embedded document.
// Self-contained: Playwright serializes it into the page, and browser modules call it directly.
export function renderedText(root = document, limit = 1, frameDepth = 1) {
  const start = root?.nodeType === 9 ? root.body : root
  if (!start) return ''
  // Without layout (a display:none iframe) innerText falls back to textContent, scripts included,
  // so those documents are read through the walk below instead.
  const laidOut = start.getClientRects().length > 0
  const light = laidOut ? (start.innerText ?? '').trim() : ''
  if (light) return light
  const skipped = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'CANVAS', 'IFRAME', 'OBJECT', 'VIDEO', 'AUDIO'])
  const scopes = start.shadowRoot ? [start, start.shadowRoot] : [start]
  const parts = []
  let length = 0
  let budget = 20000
  while (scopes.length && budget > 0) {
    const scope = scopes.pop()
    const inShadow = scope !== start
    const walker = start.ownerDocument.createTreeWalker(scope, 5)
    for (let node = walker.nextNode(); node && budget-- > 0; node = walker.nextNode()) {
      if (node.nodeType === 1) {
        if (node.shadowRoot) scopes.push(node.shadowRoot)
        continue
      }
      // Rendered light text was already read through innerText.
      if (laidOut && !inShadow) continue
      const text = node.nodeValue.trim()
      const parent = node.parentElement ?? node.parentNode?.host
      if (!text || !parent || skipped.has(parent.tagName)) continue
      if (laidOut && parent.checkVisibility?.({ visibilityProperty: true }) === false) continue
      parts.push(text)
      length += text.length
      if (length >= limit) return parts.join(' ')
    }
  }
  if (parts.length || frameDepth < 1) return parts.join(' ')
  for (const frame of start.querySelectorAll('iframe')) {
    const child = frame.contentDocument
    const text = child && child.readyState !== 'loading' ? renderedText(child, limit, frameDepth - 1) : ''
    if (text) return text
  }
  return ''
}

export function hasRenderedText(doc) {
  return Boolean(doc && (doc.body?.hasAttribute?.('data-workspace-ready') || renderedText(doc)))
}

// Modes: 'page' / 'page-v2' (links, triggers, surfaces, heading), 'controls' (every probe-able control,
// menu items included, for the mapper's newly-appeared follow-ups), 'control' with `find` (the one
// element a saved step names: the Canvas, the mapper and every preview capture use this same lookup),
// 'deep', 'heading', 'overlays', 'surfaces', 'surfaces-v2' and 'surface-text'.
// Playwright passes a single argument, so `observePage({ mode, find, includeHidden })` also works.
export function observePage(doc = document, mode = 'page', find, options = {}) {
  if (typeof doc === 'string') { mode = doc; doc = document; find = undefined }
  else if (doc && !doc.nodeType) { options = doc; mode = doc.mode ?? 'page'; find = doc.find; doc = document }
  // Open shadow roots are searched like the light DOM; closed roots stay private, and so do
  // Lathe's own UI (hosts with a localhost-inspector id) and Next.js's devtools portal. Light
  // matches come first, so pages without shadow roots see exactly the old results. The one
  // exception is Real Inner Lathe's panel host, which the workbench marks data-lathe-inner.
  const idOf = node => node.getAttribute?.('id') ?? ''
  const innerLathe = node => idOf(node) === 'localhost-inspector' && node.hasAttribute('data-lathe-inner')
  const skippedHost = node => (idOf(node).startsWith('localhost-inspector') && !innerLathe(node)) || node.tagName === 'NEXTJS-PORTAL'
  let openRoots = null
  const shadowRoots = () => {
    if (openRoots) return openRoots
    openRoots = []
    const visit = root => {
      for (const node of root.querySelectorAll('*')) {
        if (node.shadowRoot && !skippedHost(node)) { openRoots.push(node.shadowRoot); visit(node.shadowRoot) }
      }
    }
    visit(doc)
    return openRoots
  }
  const deepContains = (outer, node) => {
    for (let at = node; at; at = at.parentNode ?? at.host) if (at === outer) return true
    return false
  }
  const deepQueryAll = (scope, selector) => {
    const found = [...scope.querySelectorAll(selector)]
    for (const root of shadowRoots()) {
      if (scope === doc || deepContains(scope, root.host)) found.push(...root.querySelectorAll(selector))
    }
    return found
  }
  const deepClosest = (node, selector) => {
    for (let at = node; at; at = at.getRootNode().host) {
      const hit = at.closest(selector)
      if (hit) return hit
    }
    return null
  }
  const byId = (node, id) => node.getRootNode().getElementById?.(id) ?? doc.getElementById(id)
  const visible = node => Boolean(node.getClientRects().length &&
    doc.defaultView.getComputedStyle(node).visibility === 'visible' &&
    !deepClosest(node, '[hidden], [inert], [aria-hidden="true"]'))
  const label = node => {
    const references = node.getAttribute('aria-labelledby')?.trim().split(/\s+/) ?? []
    const named = references.map(id => byId(node, id)?.textContent?.trim()).filter(Boolean).join(' ')
    const imgAlt = node.querySelector('img[alt]')?.getAttribute('alt')
    return (named || node.getAttribute('aria-label') || node.innerText || imgAlt || node.title || '').trim().replace(/\s+/g, ' ').slice(0, 100)
  }
  // The heading stays a light-DOM read: saved maps compare it on every replay.
  const lightMain = doc.querySelector('main, [role="main"]')
  const heading = () => (lightMain?.querySelector('h1, h2') || doc.querySelector('h1'))?.innerText.trim() || doc.title
  if (mode === 'heading') return heading()
  // Recipe steps reuse this open-shadow search: every visible element matching a selector.
  if (mode === 'deep') return deepQueryAll(doc, find).filter(visible)
  const main = lightMain ?? deepQueryAll(doc, 'main, [role="main"]')[0] ?? null
  const role = node => node.getAttribute('role') || 'button'
  // A value picker (custom select) opens a list of options rather than a new screen.
  // The mapper probes these last and caps them per route; menus, dialogs and tabs are not pickers.
  const valuePicker = node => node.getAttribute('role') === 'combobox' || node.getAttribute('aria-haspopup') === 'listbox'
  const surfaceSelectors = [
    'dialog[open]',
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[role="menu"]',
    '[role="listbox"]',
    '[role="tabpanel"]',
    '[data-state="open"][data-side]',
    '[data-state="open"][data-slot$="-popup"]',
    '[data-state="open"][data-slot$="-content"]',
    '[data-open][data-side]',
    '[data-open][data-slot$="-popup"]',
    '[data-open][data-slot$="-content"]',
    '.MuiPopover-paper',
    '.MuiModal-root > .MuiDrawer-paper',
  ]
  const collectSurfaceNodes = () => {
    const nodes = new Set(deepQueryAll(doc, surfaceSelectors.join(', ')))
    try {
      for (const node of deepQueryAll(doc, ':popover-open')) nodes.add(node)
    } catch { /* Older engines without :popover-open support. */ }
    return [...nodes].filter(visible)
  }
  // Framework devtools panels are never part of the mapped app.
  const devtools = /\bdev(?:[ -]?tools)\b/i
  // A hint, never a skip: these controls are probed last and nothing is clicked inside what they open.
  const destructive = /\b(?:delete|remove|destroy|reset|clear|wipe|archive|publish|purchase|pay now|confirm|approve|reject|merge|close all|cancel|stop|kill|restart|reload|send|submit)\b/i
  const authLabel = /\b(?:log ?out|sign ?out)\b/i
  const closeLabel = /^(?:close|dismiss)$/i
  const isPopup = node => node.hasAttribute('aria-haspopup') || node.hasAttribute('popovertarget')
  const enabled = node => !node.disabled && node.getAttribute('aria-disabled') !== 'true'
  const menuItems = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]'
  // Every enabled (and, unless asked, visible) control a step could mean, in page order. The
  // mapper picks its probes from the same filter, so `nth: 0` is the same element everywhere.
  const findMatches = (step, includeHidden = false) => {
    const scope = step.inMain && main ? main : doc
    const selector = /^menuitem/.test(step.role) ? menuItems : '[role="tab"], button'
    return deepQueryAll(scope, selector).filter(node =>
      (includeHidden || visible(node)) && enabled(node) && !deepClosest(node, 'th') &&
      (!step.popup || isPopup(node)) && role(node) === step.role && label(node) === step.label)
  }
  // A step with `nth` names one of several identical controls (table rows); others need a unique match.
  if (find) {
    const matches = findMatches(find, Boolean(options.includeHidden))
    return Number.isInteger(find.nth) ? matches[find.nth] ?? null : matches.length === 1 ? matches[0] : null
  }
  const visibleSurfaces = collectSurfaceNodes()
  // Tier 2, read only on request: pressed toggles and out-of-flow floating panels without an ARIA
  // role. Tier-1 surfaces, hidden subtrees, toasts, tooltips, spinners and devtools are skipped.
  // `sig` is structural, so a ticking clock or a counter in a fixed widget keeps one identity.
  if (mode === 'overlays') {
    const overlays = []
    const add = (overlayRole, text, sig, node) => {
      const name = text.replace(/\s+/g, ' ').trim()
      if (name && !devtools.test(name) && !overlays.some(item => item.sig === sig)) {
        overlays.push({ role: overlayRole, label: name.slice(0, 60), sig, text: (node.innerText ?? '').replace(/\s+/g, ' ').trim() })
      }
    }
    for (const node of deepQueryAll(doc, 'button[aria-pressed="true"], [role="button"][aria-pressed="true"]')) {
      if (visible(node)) add('pressed-button', label(node), 'pressed\0' + label(node), node)
    }
    // Closing popups (exit animations) are skipped too, as are wrappers around a Tier-1 surface.
    const noise = '[role="tooltip"], [role="status"], [role="alert"], [role="progressbar"], [aria-live], [data-sonner-toast], ' +
      '[data-sonner-toaster], [data-slot="tooltip-content"], .toast, .tooltip, .spinner, [hidden], [inert], [aria-hidden="true"], ' +
      '[data-state="closed"], [data-closed], [data-ending-style], [data-exiting]'
    const skipped = new Set(visibleSurfaces)
    const roots = [doc.body ?? doc.documentElement]
    let budget = 12000
    while (roots.length && budget > 0) {
      const walker = doc.createTreeWalker(roots.shift(), 1)
      let node = walker.nextNode()
      while (node && budget-- > 0) {
        let skip = skipped.has(node) || skippedHost(node) || node.matches(noise) || devtools.test(idOf(node) + ' ' + (node.getAttribute('class') ?? ''))
        if (!skip) {
          const style = doc.defaultView.getComputedStyle(node)
          skip = style.display === 'none'
          const floating = style.position === 'fixed' || (style.position === 'absolute' && Number(style.zIndex) >= 10)
          const box = floating && !skip ? node.getBoundingClientRect() : null
          if (box && box.width >= 40 && box.height >= 24 && style.visibility === 'visible' && Number(style.opacity) > 0 &&
              !deepClosest(node, noise) && !node.firstElementChild?.matches(noise) &&
              !visibleSurfaces.some(surface => deepContains(node, surface))) {
            add('overlay', node.getAttribute('aria-label') || deepQueryAll(node, 'h1, h2, h3, [role="heading"]')[0]?.textContent ||
              node.innerText || '', [node.tagName, idOf(node), node.getAttribute('class') ?? ''].join('|'), node)
            skip = true
          }
        }
        if (!skip) {
          if (node.shadowRoot) roots.push(node.shadowRoot)
          node = walker.nextNode()
          continue
        }
        // Past this subtree: the next sibling, or the nearest ancestor's next sibling.
        node = walker.nextSibling()
        while (!node && walker.parentNode()) node = walker.nextSibling()
      }
    }
    return { overlays }
  }
  const surfaces = []
  const seenSurface = new Set()
  // 'surface-text' also returns the full normalized text of each open surface.
  const withText = mode === 'surface-text'
  const textOf = node => (node?.innerText ?? '').replace(/\s+/g, ' ').trim()
  const addSurface = (surfaceRole, surfaceLabel, node) => {
    const key = surfaceRole + '\0' + surfaceLabel
    if (seenSurface.has(key)) return
    seenSurface.add(key)
    surfaces.push(withText ? { role: surfaceRole, label: surfaceLabel, text: textOf(node) } : { role: surfaceRole, label: surfaceLabel })
  }
  const stableLabels = mode === 'surfaces-v2' || mode === 'page-v2' || withText
  for (const node of visibleSurfaces) {
    const surfaceRole = node.getAttribute('role') || (node.matches('dialog[open]') ? 'dialog' : 'popover')
    let surfaceLabel
    if (stableLabels) {
      const labelled = node.getAttribute('aria-labelledby')?.trim().split(/\s+/)
        .map(id => byId(node, id)?.textContent?.trim()).filter(Boolean).join(' ')
      const headingText = deepQueryAll(node, 'h1, h2, h3, [role="heading"]')[0]?.textContent?.trim()
      const ariaLabel = node.getAttribute('aria-label')?.trim()
      surfaceLabel = (labelled || ariaLabel || headingText || label(node)).replace(/\s+/g, ' ').trim().slice(0, 60)
    } else {
      surfaceLabel = (byId(node, node.getAttribute('aria-labelledby'))?.textContent || label(node)).trim().slice(0, 120)
    }
    addSurface(surfaceRole, surfaceLabel, node)
  }
  for (const trigger of deepQueryAll(doc, 'button[aria-expanded="true"][aria-controls]')) {
    const panel = byId(trigger, trigger.getAttribute('aria-controls'))
    if (panel && visible(panel) && !visibleSurfaces.includes(panel)) {
      addSurface(panel.getAttribute('role') || 'disclosure', (label(trigger) || label(panel)).trim().slice(0, 120), panel)
    }
  }
  for (const tab of deepQueryAll(doc, '[role="tab"][aria-selected="true"]')) {
    const name = label(tab)
    if (name && visible(tab)) addSurface('selected-tab', name, byId(tab, tab.getAttribute('aria-controls') ?? ''))
  }
  if (mode === 'surfaces' || mode === 'surfaces-v2' || withText) return { surfaces }
  const ariaTrigger = '[role="tab"], [aria-haspopup], [popovertarget], [aria-controls][aria-expanded="false"], [aria-pressed="false"], [aria-keyshortcuts]'
  const usable = node => visible(node) && enabled(node) && !deepClosest(node, 'th') && node.getAttribute('aria-selected') !== 'true' &&
    node.getAttribute('aria-expanded') !== 'true' && node.getAttribute('type') !== 'submit'
  // Every visible, enabled button and tab (and, for follow-ups, menu item). Ordinary buttons inside a
  // <form> are left to the form; explicit ARIA triggers are kept anywhere. `tier` orders probes:
  // ARIA triggers, then ordinary buttons, then destructive-sounding ones last.
  const found = deepQueryAll(doc, mode === 'controls' ? menuItems + ', [role="tab"], button' : '[role="tab"], button')
    .filter(node => usable(node) && (node.matches(ariaTrigger) || /^menuitem/.test(role(node)) || !deepClosest(node, 'form')))
    .map(node => {
      const text = label(node)
      const hint = destructive.test(text)
      return {
        node,
        role: role(node),
        label: text,
        inMain: Boolean(main && deepContains(main, node)),
        popup: isPopup(node),
        picker: valuePicker(node),
        tier: hint ? 2 : node.matches(ariaTrigger) ? 0 : 1,
        ...(hint ? { destructive: true } : {}),
        ...(authLabel.test(text) ? { auth: true } : {}),
        ...(mode === 'controls' && deepClosest(node, '[role="alertdialog"]') ? { inAlert: true } : {}),
      }
    })
    .filter(item => item.label && !devtools.test(item.label) && !closeLabel.test(item.label))
  // The nearest ancestor (a row, card or list item) that is one of at least three same-tag siblings.
  const repeatItem = node => {
    let at = node
    for (let depth = 0; depth < 6; depth++) {
      const parent = at.parentElement
      if (!parent || parent === doc.body || parent === doc.documentElement) return null
      if (at !== node && [...parent.children].filter(child => child.tagName === at.tagName).length >= 3) return at
      at = parent
    }
    return null
  }
  // Structurally identical repeats (a row's "Open menu" in every table row) collapse to the first one,
  // `nth: 0`. Classes are ignored (striped rows, active states and hashed CSS-in-JS names differ);
  // tag, role, popup kind and the repeating container must match.
  const shape = node => {
    const item = deepClosest(node, 'tr, [role="row"], li, [role="listitem"], article') ?? repeatItem(node)
    return [node.tagName, node.getAttribute('role') ?? '', node.getAttribute('aria-haspopup') ?? '',
      item ? item.tagName + '/' + (item.getAttribute('role') ?? '') : ''].join('|')
  }
  const groups = new Map()
  for (const item of found) {
    const key = [item.role, item.label, item.popup, item.inMain].join('\0')
    groups.set(key, [...(groups.get(key) ?? []), item])
  }
  const representative = new Set()
  const collapsed = new Set()
  for (const [first, ...rest] of groups.values()) {
    if (!rest.length || rest.some(item => shape(item.node) !== shape(first.node))) continue
    const matches = findMatches(first)
    if (matches.length !== rest.length + 1 || matches[0] !== first.node) continue
    representative.add(first.node)
    for (const item of rest) collapsed.add(item.node)
  }
  const kept = found.filter(item => !collapsed.has(item.node))
  // Differently named controls in the same slot of three or more sibling rows or cards ("Invoice #1",
  // "Invoice #2", ...) share a `group`; the mapper opens two and decides whether the rest are alike.
  // Tabs are never grouped (each names its own view), nor are destructive-sounding controls, whose
  // confirmations are always worth one probe each.
  const parents = new Map()
  const slotOf = node => {
    const item = node.getAttribute('role') === 'tab' ? null : repeatItem(node)
    if (!item) return null
    if (!parents.has(item.parentElement)) parents.set(item.parentElement, parents.size)
    const path = []
    for (let at = node; at && at !== item; at = at.parentElement) path.unshift(at.tagName)
    return 'g' + parents.get(item.parentElement) + ':' + item.tagName + '>' + path.join('>') + ':' + (node.getAttribute('aria-haspopup') ?? '')
  }
  const slots = new Map(kept.map(item => [item.node, item.destructive ? null : slotOf(item.node)]))
  const members = new Map()
  for (const item of kept) {
    const slot = slots.get(item.node)
    if (slot) members.set(slot, new Set([...(members.get(slot) ?? []), item.label]))
  }
  const triggers = kept.map(({ node, ...item }) => {
    const slot = slots.get(node)
    return { ...item, ...(representative.has(node) ? { nth: 0 } : {}), ...(slot && members.get(slot).size >= 3 ? { group: slot } : {}) }
  })
  if (mode === 'controls') return { controls: triggers }
  const links = deepQueryAll(doc, 'a[href]').filter(visible).map(node => ({ href: node.href, label: label(node) }))
  return { links, triggers, surfaces, heading: heading() }
}

export function observeSurfaces(doc, version = 1) {
  return observePage(doc, version >= 2 ? 'surfaces-v2' : 'surfaces').surfaces
}

// Tier-2 checkpoint entries: read only for a checkpoint that names one, so ordinary frames pay nothing.
export const tierTwoRoles = new Set(['overlay', 'pressed-button'])

export function observeOverlays(doc) {
  return observePage(doc, 'overlays').overlays
}
