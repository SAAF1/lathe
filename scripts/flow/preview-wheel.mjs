// Wheel events end at the embedded document. Forward canvas gestures in screen
// pixels; Command-scroll remains available to scroll inside the app.
import { applyFrameTheme } from './frame-theme.mjs'

let overscrollInstalled = false
function guardCanvasOverscroll() {
  if (overscrollInstalled) return
  overscrollInstalled = true
  const overscrollSheet = new CSSStyleSheet()
  overscrollSheet.replaceSync('html, body { overscroll-behavior-x: none !important; }')
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, overscrollSheet]
  window.addEventListener('wheel', event => {
    if (event.defaultPrevented || event.ctrlKey || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return
    let node = event.target instanceof Element ? event.target : document.documentElement
    while (node) {
      if (node.scrollWidth > node.clientWidth + 1 && /(auto|scroll)/.test(getComputedStyle(node).overflowX)) return
      if (node === document.documentElement) break
      node = node.parentElement
    }
    event.preventDefault()
  }, { passive: false })
}

if (window.parent !== window) {
  const themeMatch = /^li-frame-theme:(light|dark)(?:#lathe-sandbox=[\w.-]+)?$/.exec(window.name)
  if (themeMatch) {
    applyFrameTheme(document, themeMatch[1])
    guardCanvasOverscroll()
  }
}

export function forwardPreviewWheel(frameWindow, receiver, origin) {
  frameWindow.addEventListener('wheel', event => {
    if (event.metaKey && !event.ctrlKey) return
    event.preventDefault()
    event.stopImmediatePropagation()
    receiver.postMessage({
      type: 'canvas-preview-wheel', deltaX: event.deltaX, deltaY: event.deltaY,
      clientX: event.clientX, clientY: event.clientY, ctrlKey: event.ctrlKey, metaKey: event.metaKey,
    }, origin)
  }, { capture: true, passive: false })
}

// A direct app preview opts in only when its local canvas identifies itself.
if (window.parent !== window) {
  function connect(event) {
    if (event.source !== window.parent ||
        (event.data !== 'connect-canvas-wheel' && event.data?.type !== 'connect-canvas-wheel')) return
    if (!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(event.origin)) return
    window.removeEventListener('message', connect)
    // Compile the editor while the pictured app first renders. Execution still
    // belongs to mountVariantEditor after its dock and bridge are in place.
    if (event.data?.prepareEditor) {
      const link = document.createElement('link')
      link.rel = 'modulepreload'
      link.href = new URL('./variant-runtime.mjs', import.meta.url).href
      document.head.append(link)
    }
    guardCanvasOverscroll()
    forwardPreviewWheel(window, window.parent, event.origin)
    const origin = event.origin
    const sheet = new CSSStyleSheet()
    sheet.replaceSync('html, body { background-color: transparent !important; }')
    const background = [document.body, document.documentElement].map(node => getComputedStyle(node).backgroundColor)
      .find(color => color !== 'rgba(0, 0, 0, 0)')
    window.parent.postMessage({ type: 'canvas-frame-default', color: background ?? 'white' }, origin)
    window.addEventListener('message', message => {
      if (message.source !== window.parent || message.origin !== origin || message.data?.type !== 'canvas-frame-backdrop') return
      const sheets = document.adoptedStyleSheets
      if (message.data.active === true && !sheets.includes(sheet)) sheets.push(sheet)
      if (message.data.active === false && sheets.includes(sheet)) sheets.splice(sheets.indexOf(sheet), 1)
    })
    void import('./variant-inspection.mjs').then(({ connectVariantSelection }) => {
      connectVariantSelection(window.parent, event.origin)
      window.parent.postMessage('variant-inspection-ready', event.origin)
    })
  }
  window.addEventListener('message', connect)
  if (document.referrer) {
    const parent = new URL(document.referrer)
    if (['127.0.0.1', 'localhost', '[::1]'].includes(parent.hostname)) {
      window.parent.postMessage('variant-bridge-listening', parent.origin)
    }
  }
}
