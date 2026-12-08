// Helper previews keep their Inspector DOM in the app between visits. Legacy
// preview hosts keep their original dock because they cannot rebind that DOM.
export function createVariantEditorDocks(originalDock, { onOpenFeedback } = {}) {
  const docks = new Map()
  function syncMode(frame, dock = docks.get(frame)) {
    const floating = originalDock.hasAttribute('data-inspector-floating')
    dock?.contentWindow?.postMessage({ type: 'variant-dock-mode', floating }, frame.origin)
  }
  window.addEventListener('message', event => {
    if (event.data?.type === 'variant-resident-parked') {
      for (const [frame, dock] of docks) {
        if (dock.hidden && frame.parkToken === event.data.token && frame.app.contentWindow === event.source && frame.origin === event.origin) {
          dock.remove()
          docks.delete(frame)
          return
        }
      }
      return
    }
    if (event.data?.type !== 'variant-open-feedback') return
    for (const [frame, dock] of docks) {
      if (dock.contentWindow === event.source && event.origin === frame.origin) {
        onOpenFeedback?.()
        return
      }
    }
  })
  new MutationObserver(() => {
    for (const [frame, dock] of docks) if (!dock.hidden) syncMode(frame, dock)
  }).observe(originalDock, { attributes: true, attributeFilter: ['data-inspector-open', 'data-inspector-floating'] })
  function connect(frame) {
    const dock = docks.get(frame)
    if (!dock?.contentWindow) return
    syncMode(frame, dock)
    for (let i = 0; i < window.frames.length; i++) {
      if (window.frames[i] !== dock.contentWindow) continue
      frame.app.contentWindow.postMessage({ type: 'mount-variant-editor', index: i }, frame.origin)
      return
    }
  }
  function prepare(frame) {
    let dock = docks.get(frame)
    if (!dock) {
      dock = document.createElement('iframe')
      dock.title = frame.label + ' properties'
      dock.hidden = true
      dock.src = new URL('/__inspector-flow/variant-editor.html', frame.origin).href
      dock.addEventListener('load', () => connect(frame))
      docks.set(frame, dock)
      originalDock.after(dock)
    }
    connect(frame)
    return dock
  }
  return {
    connect,
    prepare(frame) {
      if (!frame.residentBridge || docks.has(frame)) return prepare(frame)
      frame.app.contentWindow?.postMessage('restore-resident-editor', frame.origin)
    },
    show(frame) {
      const dock = prepare(frame)
      dock.id = 'variant-properties'
      dock.title = 'Variant properties'
      dock.hidden = false
      syncMode(frame, dock)
    },
    hide(frame) {
      const dock = docks.get(frame)
      if (dock) {
        dock.removeAttribute('id')
        dock.title = frame.label + ' properties'
        dock.hidden = true
      }
    },
    dispose(frame) {
      docks.get(frame)?.remove()
      docks.delete(frame)
    },
  }
}
