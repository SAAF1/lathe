// A narrow, honest coverage summary for map.json: what the crawl reached, which
// source files suggest more states, and which API calls had no mock.
const surfaceGroups = {
  dialog: new Set(['Dialog', 'AlertDialog', 'Modal', 'CommandDialog', 'dialog']),
  drawer: new Set(['Sheet', 'Drawer']),
  tab: new Set(['Tabs']),
}

export function coverageLedger({ topology, frames, unmockedApis = [] }) {
  const captured = new Set(frames.filter(frame => frame.status === 'captured' && !frame.steps.length && !frame.scenario &&
    !frame.edgeState && (!frame.theme || frame.theme === 'light')).map(frame => frame.route))
  const routes = topology.staticRoutes.map(route => route.replace(/\/$/, '') || '/')
  const sourcesOf = kinds => topology.surfaces.filter(row => row.kinds.some(kind => kinds.has(kind))).map(row => row.source)
  // Source evidence only: a file that mentions an empty or error state does not
  // prove the crawl rendered it, even when an Empty or Error frame exists.
  const edge = kind => topology.edgeStates.filter(row => row.kinds.includes(kind)).map(row => ({ source: row.source, status: 'notConfirmedRendered' }))
  return {
    routes: { total: routes.length, captured: routes.filter(route => captured.has(route)).length,
      missing: routes.filter(route => !captured.has(route)), needingSeeds: topology.dynamicRoutes },
    surfaceSources: Object.fromEntries(Object.entries(surfaceGroups).map(([name, kinds]) => [name, sourcesOf(kinds)])),
    edgeStateSources: { empty: edge('empty'), error: edge('error') },
    edgeStateFrames: { empty: frames.filter(frame => frame.edgeState === 'empty').length, error: frames.filter(frame => frame.edgeState === 'error').length },
    unmockedApis,
  }
}
