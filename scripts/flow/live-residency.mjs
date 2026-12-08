// Map insertion order is the LRU order. Explicit pins can have independent owners.
export function createLiveResidency({ softCap = 6, hardPinnedCap = 16, onReleaseOrigin, onPinnedLimit } = {}) {
  const entries = new Map()
  function touch(id, handle) {
    const entry = entries.get(id)
    if (!entry && !handle) return
    entries.delete(id)
    entries.set(id, { handle: handle ?? entry.handle, pins: entry?.pins ?? new Set() })
  }
  function pinned({ handle, pins }) {
    return pins.size > 0 || handle.isPinned?.() || handle.canEvict?.() === false
  }
  function admit(id, handle) {
    const known = entries.has(id)
    const target = Math.min(softCap, hardPinnedCap) - (known ? 0 : 1)
    for (const [oldestId, entry] of entries) {
      if (entries.size <= target) break
      if (oldestId === id || pinned(entry) || entry.handle.demoteToSnapshot() === false) continue
      entries.delete(oldestId)
      onReleaseOrigin?.(oldestId)
    }
    if (!known && entries.size >= hardPinnedCap) {
      const pinnedIds = [...entries.keys()]
      onPinnedLimit?.(pinnedIds)
      return { admitted: false, blocked: 'pinned-limit', pinnedIds }
    }
    touch(id, handle)
    return { admitted: true }
  }
  function discardOldestPinned(excludeId) {
    for (const [oldestId, entry] of entries) {
      if (oldestId === excludeId) continue
      const discarded = entry.handle.discardToSnapshot ? entry.handle.discardToSnapshot() : entry.handle.demoteToSnapshot?.()
      if (discarded === false) continue
      entries.delete(oldestId)
      onReleaseOrigin?.(oldestId)
      return oldestId
    }
    return null
  }
  return { admit, touch, discardOldestPinned, unregister: id => entries.delete(id),
    markPinned: (id, reason) => entries.get(id)?.pins.add(reason),
    clearPin: (id, reason) => entries.get(id)?.pins.delete(reason) }
}

// Helper owns cross-profile and multi-tab preview leases by per-tab client ID.
// Order local requests so an immediate reopen cannot race an earlier release.
const clientId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)
const leases = new Set()
const requests = new Map()
function originOperation(id, action) {
  const operation = (requests.get(id) ?? Promise.resolve()).then(action)
  const settled = operation.catch(() => {}).finally(() => {
    if (requests.get(id) === settled) requests.delete(id)
  })
  requests.set(id, settled)
  return operation
}

export function holdOrigin(id) {
  leases.add(id)
}

export function fetchPreviewOrigin(id) {
  leases.add(id)
  return originOperation(id, () =>
    fetch('./preview-origin?id=' + encodeURIComponent(id), { headers: { 'x-inspector-client': clientId } }))
}

export function releaseOrigin(id) {
  if (!leases.delete(id)) return
  void originOperation(id, () => fetch('./release-preview-origin', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, client: clientId }) }))
}

if (typeof window !== 'undefined' && typeof fetch === 'function') {
  window.addEventListener('pagehide', () => {
    if (!leases.size) return
    leases.clear()
    void fetch('./release-preview-origin', { method: 'POST', keepalive: true,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client: clientId, releaseAll: true }) }).catch(() => {})
  })
}

export const canvasResidency = createLiveResidency({ onReleaseOrigin: releaseOrigin })

// Runs inside a helper preview. Keep its editor and drafts in that app's realm.
// Only the visible dock is adopted into the current same-origin properties frame.
function connectResidentPreview(canvas) {
  const post = data => parent.postMessage(data, canvas)
  let dirty = false
  function interact(event) {
    if (!event.isTrusted || dirty || (event.type === 'pointerdown' && event.metaKey)) return
    if (event.type === 'keydown' && ['Meta', 'Escape', 'Tab', 'Shift', 'Control', 'Alt'].includes(event.key)) return
    dirty = true
    post('variant-resident-interaction')
  }
  for (const type of ['pointerdown', 'beforeinput', 'input', 'change', 'keydown']) window.addEventListener(type, interact, true)

  function localDock() {
    let dock = window.localhostInspectorDock
    if (!dock) {
      dock = document.createElement('div')
      dock.id = 'variant-dock'
      dock.setAttribute('data-workspace-toolbar', '')
      dock.setAttribute('data-inspector-open', '')
    }
    dock.hidden = true
    document.documentElement.append(dock)
    return dock
  }

  // Protect writes that are still awaiting an acknowledgement even if the user
  // leaves the dock immediately. A saved change invalidates the old picture.
  document.addEventListener('workspace-inspector-listening', () => {
    const dock = window.localhostInspectorDock
    for (const type of ['pointerdown', 'beforeinput', 'input', 'change', 'keydown']) dock?.addEventListener(type, interact, true)
    const send = window.phaseABridge
    window.phaseABridge = message => {
      if (Number.isSafeInteger(message.expectedRevision)) {
        dirty = true
        post('variant-resident-interaction')
      }
      return send(message)
    }
  })
  let preparing
  window.addEventListener('message', event => {
    if (event.source !== parent || event.origin !== canvas) return
    if (event.data?.type === 'park-resident-editor') {
      if (window.localhostInspectorDock) localDock()
      post({ type: 'variant-resident-parked', dirty, token: event.data.token })
    } else if (event.data === 'restore-resident-editor' && !preparing && !window.localhostInspectorDock) {
      const dock = localDock()
      preparing = import('./variant-editor.mjs').then(({ mountVariantEditor }) => mountVariantEditor(dock))
        .then(() => post('variant-edits-restored')).catch(() => { preparing = undefined })
    } else if (event.data?.type === 'mount-variant-editor') {
      const old = window.localhostInspectorDock
      if (!old || !Number.isInteger(event.data.index)) return
      let target
      try {
        const doc = parent.frames[event.data.index]?.document
        if (doc?.location.pathname === '/__inspector-flow/variant-editor.html') target = doc.getElementById('variant-dock')
      } catch { return }
      if (target && target !== old) {
        old.toggleAttribute('data-floating-frame', target.hasAttribute('data-floating-frame'))
        old.hidden = false
        target.replaceWith(old)
      }
    }
  }, true)
  post('variant-residency-ready')
}

if (typeof window !== 'undefined' && parent !== window && document.referrer &&
    new URL(import.meta.url).searchParams.has('preview')) {
  const canvas = new URL(document.referrer)
  if (['localhost', '127.0.0.1', '[::1]'].includes(canvas.hostname)) connectResidentPreview(canvas.origin)
}
