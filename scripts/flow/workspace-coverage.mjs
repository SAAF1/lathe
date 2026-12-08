export function createCoverageFooter(ui, data) {
  const coverage = data?.coverage
  if (!coverage || typeof coverage !== 'object') return null
  const hasRoutes = typeof coverage.staticRoutesTotal === 'number'
  const hasComponents = typeof coverage.componentMatrixGroups === 'number' && coverage.componentMatrixGroups > 0
  const hasTests = typeof coverage.harvestedTestStates === 'number' && coverage.harvestedTestStates > 0
  const dynamic = Array.isArray(coverage.dynamicRoutesNeedingSeeds) ? coverage.dynamicRoutesNeedingSeeds : []
  if (!hasRoutes && !hasComponents && !hasTests && !dynamic.length) return null

  const parts = []
  if (hasRoutes) parts.push(`${coverage.staticRoutesCaptured ?? 0}/${coverage.staticRoutesTotal} routes`)
  if (hasComponents) parts.push(`${coverage.componentMatrixGroups} components`)
  if (hasTests) parts.push(`${coverage.harvestedTestStates} test states`)
  if (dynamic.length) parts.push(`${dynamic.length} dynamic`)

  const details = ui.element('details', 'workspace-coverage')
  const summary = ui.element('summary', 'workspace-coverage-summary')
  summary.append(ui.element('span', 'workspace-coverage-title', 'Coverage'), ui.element('span', 'workspace-coverage-meta', parts.join(' · ')))
  const body = ui.element('div', 'workspace-coverage-body')
  const list = ui.element('dl', 'workspace-coverage-list')
  const addRow = (term, value) => {
    list.append(ui.element('dt', '', term), ui.element('dd', '', value))
  }
  if (hasRoutes) {
    const states = coverage.interactiveStatesCaptured ? `, ${coverage.interactiveStatesCaptured} interactive` : ''
    addRow('Routes', `${coverage.staticRoutesCaptured ?? 0}/${coverage.staticRoutesTotal} static${states}`)
  }
  if (hasComponents) {
    const sheets = coverage.componentMatrixFrames ? ` (${coverage.componentMatrixFrames} sheets)` : ''
    addRow('Components', `${coverage.componentMatrixGroups} groups${sheets}`)
  }
  if (hasTests) {
    const total = coverage.visualTestFilesTotal ? ` from ${coverage.visualTestFilesTotal} tests` : ''
    addRow('Test states', `${coverage.harvestedTestStates} harvested${total}`)
  }
  if (data.gaps?.length) addRow('Gaps', String(data.gaps.length))
  body.append(list)

  if (dynamic.length) {
    const block = ui.element('div', 'workspace-coverage-dynamic')
    block.append(ui.element('p', '', 'Dynamic routes needing example URLs:'))
    const routesList = ui.element('ul')
    for (const route of dynamic) {
      const item = ui.element('li')
      item.append(ui.element('code', '', route))
      routesList.append(item)
    }
    block.append(routesList)
    body.append(block)
  }

  details.append(summary, body)
  return details
}
