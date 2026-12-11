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
// stay fast. Images, SVG and iframe documents never count, so a logo-only loading shell waits.
// Self-contained: Playwright serializes it into the page, and browser modules call it directly.
export function renderedText(root = document, limit = 1) {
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
  return parts.join(' ')
}

export function hasRenderedText(doc) {
  return Boolean(doc && renderedText(doc))
}

export function observePage(doc = document, mode = 'page', find) {
  if (typeof doc === 'string') { mode = doc; doc = document; find = undefined }
  const visible = node => Boolean(node.getClientRects().length &&
    doc.defaultView.getComputedStyle(node).visibility === 'visible' &&
    !node.closest('[hidden], [inert], [aria-hidden="true"]'))
  const label = node => {
    const references = node.getAttribute('aria-labelledby')?.trim().split(/\s+/) ?? []
    const named = references.map(id => doc.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ')
    const imgAlt = node.querySelector('img[alt]')?.getAttribute('alt')
    return (named || node.getAttribute('aria-label') || node.innerText || imgAlt || node.title || '').trim().replace(/\s+/g, ' ').slice(0, 100)
  }
  const main = doc.querySelector('main, [role="main"]')
  const heading = () => (main?.querySelector('h1, h2') || doc.querySelector('h1'))?.innerText.trim() || doc.title
  if (mode === 'heading') return heading()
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
    const nodes = new Set(doc.querySelectorAll(surfaceSelectors.join(', ')))
    try {
      for (const node of doc.querySelectorAll(':popover-open')) nodes.add(node)
    } catch { /* Older engines without :popover-open support. */ }
    return [...nodes].filter(visible)
  }
  const destructive = /delete|remove|destroy|reset|clear|wipe|send|submit|sign out|log out|logout|publish|purchase|pay now|confirm|approve|reject|merge|close all|archive|cancel|stop|kill|restart|reload/i
  if (find) {
    const scope = find.inMain && main ? main : doc
    const selector = find.role === 'menuitem' ? '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]' : '[role="tab"], button'
    const matches = [...(scope?.querySelectorAll(selector) ?? [])].filter(node =>
      visible(node) && !node.disabled && !node.closest('th') && node.getAttribute('aria-disabled') !== 'true' &&
      (!find.popup || node.hasAttribute('aria-haspopup') || node.hasAttribute('popovertarget')) &&
      role(node) === find.role && label(node) === find.label)
    return matches.length === 1 ? matches[0] : null
  }
  const visibleSurfaces = collectSurfaceNodes()
  if (mode === 'surface-triggers') {
    const out = []
    for (const surface of visibleSurfaces) {
      if (surface.getAttribute('role') === 'tabpanel') continue
      for (const node of surface.querySelectorAll('[role="menuitem"], [role="tab"], button')) {
        if (!visible(node) || node.disabled || node.getAttribute('aria-disabled') === 'true' ||
            node.getAttribute('aria-selected') === 'true' || node.getAttribute('type') === 'submit') continue
        const text = label(node)
        if (!text || destructive.test(text) || /^close$/i.test(text)) continue
        out.push({
          role: role(node),
          label: text,
          inMain: Boolean(main && main.contains(node)),
          popup: node.hasAttribute('aria-haspopup') || node.hasAttribute('popovertarget'),
          picker: valuePicker(node),
        })
      }
    }
    return out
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
        .map(id => doc.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ')
      const headingText = node.querySelector('h1, h2, h3, [role="heading"]')?.textContent?.trim()
      const ariaLabel = node.getAttribute('aria-label')?.trim()
      surfaceLabel = (labelled || ariaLabel || headingText || label(node)).replace(/\s+/g, ' ').trim().slice(0, 60)
    } else {
      surfaceLabel = (doc.getElementById(node.getAttribute('aria-labelledby'))?.textContent || label(node)).trim().slice(0, 120)
    }
    addSurface(surfaceRole, surfaceLabel, node)
  }
  for (const trigger of doc.querySelectorAll('button[aria-expanded="true"][aria-controls]')) {
    const panel = doc.getElementById(trigger.getAttribute('aria-controls'))
    if (panel && visible(panel) && !visibleSurfaces.includes(panel)) {
      addSurface(panel.getAttribute('role') || 'disclosure', (label(trigger) || label(panel)).trim().slice(0, 120), panel)
    }
  }
  for (const tab of doc.querySelectorAll('[role="tab"][aria-selected="true"]')) {
    const name = label(tab)
    if (name && visible(tab)) addSurface('selected-tab', name, doc.getElementById(tab.getAttribute('aria-controls') ?? ''))
  }
  if (mode === 'surfaces' || mode === 'surfaces-v2' || withText) return { surfaces }
  const links = [...doc.querySelectorAll('a[href]')].filter(visible).map(node => ({ href: node.href, label: label(node) }))
  // Controlled dialogs, drawers, command palettes and disclosures may use ordinary buttons anywhere on the page.
  const openAction = /^(create|add|invite|import|new|filters?|sort|settings|customize|configure|edit|open|show|toggle|search|command|diff|terminal|preview|share|export|connect|pair|manage|switch|select|choose|view|more|details|info|help|shortcuts|keyboard|theme|appearance|sidebar|panel|inspector|review|plan|schedule|workflow|languages?|notifications?|account|profile|menu)\b/i
  const isBannerIconTrigger = node => {
    const banner = node.closest('header, [role="banner"]')
    if (!banner || banner.closest('main, article, section, aside, dialog')) return false
    const text = (node.innerText ?? '').trim()
    if (!text) return Boolean(node.getAttribute('aria-label') || node.querySelector('img[alt]'))
    return /^\d+$/.test(text) && Boolean(node.querySelector('svg, img'))
  }
  const isTrigger = node =>
    node.matches('[role="tab"], button[aria-haspopup], button[popovertarget], button[aria-controls][aria-expanded="false"]') ||
    node.hasAttribute('aria-keyshortcuts') ||
    node.getAttribute('aria-pressed') === 'false' ||
    ((openAction.test(label(node)) || isBannerIconTrigger(node)) && !node.closest('form'))
  const triggers = [...doc.querySelectorAll('[role="tab"], button')]
    .filter(isTrigger)
    .filter(node => visible(node) && !node.closest('th') && !node.disabled && node.getAttribute('aria-disabled') !== 'true' &&
      node.getAttribute('aria-selected') !== 'true' && node.getAttribute('aria-expanded') !== 'true' &&
      node.getAttribute('type') !== 'submit')
    .map(node => ({
      role: role(node),
      label: label(node),
      inMain: Boolean(main && main.contains(node)),
      popup: node.hasAttribute('aria-haspopup') || node.hasAttribute('popovertarget'),
      picker: valuePicker(node),
    }))
    .filter(item => item.label && !destructive.test(item.label))
  return { links, triggers, surfaces, heading: heading() }
}

export function observeSurfaces(doc, version = 1) {
  return observePage(doc, version >= 2 ? 'surfaces-v2' : 'surfaces').surfaces
}
