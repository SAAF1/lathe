// Session Undo for canvas sketches and the Cmd+Z / Ctrl+Z route between sketches and app edits.
// Guardrail: see docs/decisions/sketch-storage-and-undo.md
// Snapshots are serialized sketch documents held in memory only; sketches.json never stores history.

export function createSketchHistory(limit = 100) {
  const steps = []
  let baseline
  return {
    get canUndo() { return steps.length > 0 },
    // The loaded document is the floor: Undo never goes past what this tab opened.
    reset(snapshot) {
      steps.length = 0
      baseline = snapshot
    },
    // One committed user action becomes one step, recorded only when the document changed.
    record(snapshot) {
      if (baseline !== undefined && snapshot !== baseline) {
        steps.push(baseline)
        if (steps.length > limit) steps.shift()
      }
      baseline = snapshot
    },
    // Auto layout "Undo grouping" takes back the grouping step instead of adding one.
    discard(snapshot) {
      steps.pop()
      baseline = snapshot
    },
    undo() { return steps.pop() ?? null },
    rebase(snapshot) { baseline = snapshot },
  }
}

// The dock carries which side was edited last. The Inspector reads it to send panel Cmd+Z here;
// the canvas sends Cmd+Z to the Inspector when an app edit was last. Neither side falls through.
export function connectUndoRoute(dock, undoSketch) {
  const fromInspector = event => event.target === dock.firstElementChild
  dock.addEventListener('inspector-app-edit', event => {
    if (fromInspector(event)) dock.dataset.undoDomain = 'app'
  }, true)
  dock.addEventListener('request-sketch-undo', event => {
    if (fromInspector(event)) undoSketch()
  }, true)
  const mac = /Mac|iPhone|iPad/i.test(navigator.platform)
  return {
    touchSketch() { dock.dataset.undoDomain = 'sketch' },
    isUndoKey: event => !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'z' &&
      (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey),
    // Returns true when an app edit owns this Cmd+Z; the Inspector decides whether Undo is available.
    routeToApp() {
      if (dock.dataset.undoDomain !== 'app') return false
      dock.firstElementChild?.dispatchEvent(new Event('request-inspector-undo'))
      return true
    },
  }
}
