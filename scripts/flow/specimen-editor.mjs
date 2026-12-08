// Runs inside a same-origin Design System specimen iframe when the user Command-clicks to inspect it.
import { mountVariantEditor } from './variant-editor.mjs'

const shell = parent.document
const dock = shell.querySelector('#localhost-inspector-dock')
if (dock && shell.body.hasAttribute('data-design-system-sheet')) {
  const host = await mountVariantEditor(dock, {
    endpoint: '/__inspector-flow/workspace-inspector',
    expanded: () => true,
  })
  if (host) host.dataset.specimenInspector = 'true'
}
