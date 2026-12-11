(() => {
  const ui = window.LocalhostInspector
  const effects = ui.effects

  ui.createEffectsSession = ({ originalInline, frameState, lastSavedId }) => {
    let targets = new WeakMap()
    const saved = new Map()
    const local = []
    const nextId = () => crypto.randomUUID()
    const sameTarget = snapshot => frameState() === snapshot.frame && ui.matchesPreviewTarget(snapshot.node, snapshot.identity)
    const keysMatch = (a, b) => effects.properties.every(property => a[property].key === b[property].key)
    const readState = node => {
      const style = getComputedStyle(node)
      return Object.fromEntries(effects.properties.map(property => [property, effects.read(node, property, originalInline(node, property), style)]))
    }
    function refreshRows(rows, state, changed) {
      const retained = rows.filter(row => !changed.includes(effects.types[row.type]))
      const fresh = changed.flatMap(property => (state[property].rows ?? []).map(row => ({ ...row, id: nextId() })))
      return [...retained, ...fresh]
    }
    function read(node, original = false) {
      const state = readState(node)
      const cached = !original && targets.get(node)
      const previous = cached && sameTarget(cached) ? cached : null
      if (previous && keysMatch(previous.state, state)) return previous
      const changed = effects.properties.filter(property => previous?.state[property].key !== state[property].key)
      const snapshot = { node, frame: frameState(), identity: ui.describePreviewTarget(node), state,
        rows: refreshRows(previous?.rows ?? [], state, changed) }
      if (!original) targets.set(node, snapshot)
      return snapshot
    }
    function current(snapshot) {
      return sameTarget(snapshot) && keysMatch(snapshot.state, readState(snapshot.node)) && targets.get(snapshot.node) === snapshot
    }
    function remember(before, rows, id, changes, rowId) {
      const state = readState(before.node)
      // An app can update a sibling declaration while the helper is saving.
      const changed = effects.properties.filter(property => state[property].key !== before.state[property].key &&
        !changes.some(([edited]) => edited === property))
      const after = { ...before, state, rows: refreshRows(rows, state, changed) }
      targets.set(before.node, after)
      const operation = { before, after, rowId }
      if (id) saved.set(id, operation)
      else local.push({ ...operation, anchor: lastSavedId() })
    }
    const hasLocalUndo = () => local.length > 0 && local.at(-1).anchor === lastSavedId()
    const rowOf = (snapshot, id) => snapshot.rows.find(row => row.id === id)
    function affectedProperties({ before, after, rowId }) {
      return [rowOf(before, rowId), rowOf(after, rowId)].filter(Boolean).map(row => effects.types[row.type])
    }
    function matchesProperties(left, right, properties) {
      return properties.every(property => left[property].key === right[property].key)
    }
    function restoreRow(before, live, rowId) {
      const row = rowOf(before, rowId)
      const rows = [...live.rows]
      const index = rows.findIndex(item => item.id === rowId)
      if (index !== -1) rows.splice(index, 1, ...(row ? [row] : []))
      else if (row) {
        const following = before.rows.slice(before.rows.indexOf(row) + 1)
        const next = rows.findIndex(item => following.some(candidate => candidate.id === item.id))
        rows.splice(next === -1 ? rows.length : next, 0, row)
      }
      const restored = keysMatch(live.state, before.state) && rows.length === before.rows.length &&
        rows.every((row, index) => row === before.rows[index])
      targets.set(live.node, restored ? before : { ...live, rows })
    }
    function undoTarget(operation) {
      const { after, rowId } = operation
      if (!sameTarget(after)) return null
      const live = read(after.node)
      return rowOf(live, rowId) === rowOf(after, rowId) &&
        matchesProperties(live.state, after.state, affectedProperties(operation)) ? live : null
    }
    function undoLocal() {
      if (!hasLocalUndo()) return false
      const operation = local.pop()
      const live = undoTarget(operation)
      if (live) restoreRow(operation.before, live, operation.rowId)
      return true
    }
    function prepareUndo(id) {
      const operation = saved.get(id)
      const prior = operation && undoTarget(operation)
      return () => {
        saved.delete(id)
        if (!prior || !sameTarget(operation.before)) return
        const { before, rowId } = operation
        const properties = affectedProperties(operation)
        const state = readState(before.node)
        if (!matchesProperties(state, before.state, properties)) return
        // Preserve unchanged row identities while accepting the unwound declarations.
        const refreshed = effects.properties.filter(property => !properties.includes(property) &&
          state[property].key !== prior.state[property].key)
        restoreRow(before, { ...prior, state, rows: refreshRows(prior.rows, state, refreshed) }, rowId)
      }
    }
    function clear() {
      targets = new WeakMap()
      saved.clear()
      local.length = 0
    }
    function retire(ids) {
      for (const id of ids) saved.delete(id)
    }
    return { read, current, remember, retire, nextId, hasLocalUndo, undoLocal, prepareUndo, clear, cached: node => targets.get(node) }
  }
})()
