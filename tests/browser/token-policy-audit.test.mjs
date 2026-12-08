import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { project } from '../../scripts/check-modules.mjs'
import { auditTokenCatalog } from '../../token-policy.mjs'

test('audit proves scale expressions and channel wrappers, and reports compiled and unconfigured values honestly', async t => {
  const browser = await chromium.launch(process.env.INSPECTOR_BROWSER ? { executablePath: process.env.INSPECTOR_BROWSER } : {})
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.setContent(`<style>:root {--primary: 210 50% 40%; --rgb: 1 2 3; --spacing: .25rem; --mui-spacing: 8px}
    p { margin: 0 } #tw { color: hsl(var(--primary)); padding: calc(var(--spacing) * 4) }
    #mui { color: rgb(var(--rgb) / 0.4); padding-top: calc(2 * var(--mui-spacing)); margin: calc(2 * var(--mui-spacing)) 0 }
    #reverse { color: hsl(var(--primary) / 75%); padding: calc(3 * var(--spacing)) 2px }
    #raw {color: #223344} #plain {color: rgb(var(--rgb))} </style>
    <p id="tw">tw</p><p id="mui">mui</p><p id="reverse">reverse</p><p id="raw">raw</p><p id="plain">plain</p>`)
  await page.evaluate(() => { window.LocalhostInspector = {} })
  for (const file of ['ui/tokens', 'ui/styles', 'ui/panel-styles', 'ui/icons', 'ui/tooltip', 'ui/dom', 'ui/menu',
    'ui/variables-styles', 'ui/variables-typography', 'ui/variables-panel', 'ui/policy', 'ui/authored-styles', 'ui/text-style-values', 'ui/color-bindings', 'ui/solid-color-picker', 'ui/spacing-gap', 'variables-audit']) {
    await page.addScriptTag({ path: join(project, 'extension', file + '.js') })
  }
  const tokens = [
    ...['--primary', '--rgb'].map(name => ({ category: 'color', name, proof: { var: name } })),
    ...['--spacing', '--mui-spacing'].map(name => ({ category: 'spacing', name, proof: { var: name } })),
    { category: 'color', name: 'primary.main', proof: null, modes: { light: { value: '#223344' } } },
    { category: 'typography', kind: 'size', name: '--text-base', proof: null, values: { light: '1rem' } },
  ].map(token => ({ ...token, id: token.name, verdict: 'use' }))
  const result = await page.evaluate(([catalog, empty]) => {
    const ui = window.LocalhostInspector
    const scan = ui.scanVariablesPage(document, { id: '/' }, catalog)
    const unconfigured = ui.scanVariablesPage(document, { id: '/' }, empty)
    const status = (label, property, edge) => scan.entries.find(e => e.occurrences.some(hit =>
      hit.label === label && hit.property === property && (!edge || hit.edges.includes(edge))))?.status
    const merged = ui.variablesInventory([scan, { ...unconfigured, page: { id: '/other' } }], null, 'empty')
    const panel = ui.createVariablesPanel()
    document.body.append(panel.element)
    panel.update(ui.variablesInventory([scan]), { fontDocument: document })
    const unknownTag = panel.element.querySelector('[data-audit-status="unknown"] .li-audit-tag')?.textContent
    panel.update(merged, { fontDocument: document })
    return {
      unknownTag, setupMessage: panel.element.querySelector('.li-var-message')?.textContent,
      colors: ['tw', 'mui', 'reverse', 'raw', 'plain'].map(label => status(label, 'color')),
      padding: ['tw', 'mui', 'reverse'].map(label => status(label, 'padding', 'top')),
      margin: status('mui', 'margin', 'top'), literalPadding: status('reverse', 'padding', 'right'), typography: status('raw', 'typography'),
      emptyStatuses: [...new Set(unconfigured.entries.map(e => e.status))],
      mergedStatuses: [...new Set(merged.entries.map(e => e.status))], unconfigured: merged.unconfigured,
    }
  }, [auditTokenCatalog({}, { revision: 'configured', tokens }), auditTokenCatalog({}, { revision: 'empty', tokens: [] })])
  assert.deepEqual(result, {
    unknownTag: 'Unknown · matches --text-base', setupMessage: 'Not set up',
    colors: ['official', 'official', 'official', 'unknown', 'official'],
    padding: ['official', 'official', 'official'], margin: 'official', literalPadding: 'unofficial', typography: 'unknown',
    emptyStatuses: ['not-set-up'], mergedStatuses: ['not-set-up'], unconfigured: ['color', 'spacing', 'typography'],
  })
})
