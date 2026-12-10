// Neutral synthetic data for the Lathe UI workbench. No real project, journal or app content.

const frames = [['home', 'Home'], ['list', 'List'], ['detail', 'Detail']]

// The inner Canvas map. Its origin follows the page that asked for it (see serve.mjs).
export function canvasMap(origin) {
  return {
    projectName: 'Workbench', origin, viewport: { width: 1280, height: 800 },
    frames: frames.map(([id, label]) => ({ id, label, route: '/placeholder/' + id, heading: label, steps: [], checkpoint: [] })),
    connections: [{ from: 'home', to: 'list', label: 'Open list' }, { from: 'list', to: 'detail', label: 'Open item' }], gaps: [],
  }
}

const page = (title, head, body) => '<!doctype html>\n<html lang="en"><meta charset="utf-8">\n' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>' + title + '</title>\n' + head + '\n<body>\n' + body + '\n</body></html>\n'
const plain = '<style>body{margin:0;padding:32px;font:14px/1.5 system-ui,sans-serif;color:#1d2433;background:#f6f7f9}' +
  'a{color:#3d5afe}button{font:inherit;padding:8px 14px;border:1px solid #c9ced8;border-radius:8px;background:#fff}</style>'

export function placeholderPage(id) {
  const frame = frames.find(([key]) => key === id)
  if (!frame) return null
  const rows = ['First row', 'Second row', 'Third row'].map(text => '<li>' + text + '</li>').join('')
  return page(frame[1], plain, '<main><h1>' + frame[1] + '</h1><p>Placeholder screen for the workbench Canvas.</p>' +
    '<ul>' + rows + '</ul><button type="button">Continue</button></main>')
}

export const indexPage = page('Lathe UI workbench', plain, '<main><h1>Lathe UI workbench</h1>' +
  '<p>Lathe\'s own interface, served live from this checkout with synthetic data.</p><nav aria-label="Workbench pages"><ul>' +
  '<li><a href="/canvas/">Canvas</a></li><li><a href="/inspector">Inspector panel</a></li>' +
  '<li><a href="/design-system/">Design System Sheet</a></li></ul></nav></main>')

// The panel's scripts run in the child frame, so its window.LocalhostInspector never meets Outer Lathe's.
// The visible heading lets Outer Lathe's replay see rendered page text; the panel itself is in a shadow root.
export const inspectorPage = page('Inspector panel', '<style>html,body{height:100%;margin:0}' +
  'body{display:grid;grid-template-columns:minmax(0,1fr) 276px;background:#f6f7f9;color-scheme:light dark}' +
  'main{display:grid;grid-template-rows:auto minmax(0,1fr);min-height:0}' +
  'h1{margin:0;padding:12px 16px;font:600 12px/16px system-ui,sans-serif;color:#525a6b}' +
  '#workbench-inspected-frame{display:block;width:100%;height:100%;border:0}' +
  '#workbench-panel-dock{--li-dock-height:100dvh;--li-dock-width:100%;--li-dock-workspace-top:0px;--li-workspace-popover-top:0px;' +
  'min-width:0;overflow:auto}</style>',
'<main><h1>Inspector panel workbench</h1><iframe id="workbench-inspected-frame" title="Sample selection" src="/inspector-frame"></iframe></main>' +
  '<aside id="workbench-panel-dock" aria-label="Workbench panel dock" data-workspace-toolbar data-inspector-open></aside>')

export function inspectorFramePage(modules) {
  const sample = '<style>body{margin:0;padding:40px;font:14px/1.5 system-ui,sans-serif;color:#1d2433;background:#f6f7f9}' +
    '#sample-card{display:flex;flex-direction:column;align-items:flex-start;gap:12px;width:320px;padding:20px 24px;' +
    'background:#fff;border:1px solid #d8dde6;border-radius:12px;box-shadow:0 1px 2px #1d243314}' +
    '#sample-card h2{margin:0;font-size:18px;font-weight:600}#sample-card p{margin:0;color:#525a6b}' +
    '#sample-card button{font:inherit;padding:8px 14px;border:0;border-radius:8px;background:#3d5afe;color:#fff}</style>'
  const scripts = ['/inspector-assets/workbench-frame.js', ...modules.map(file => '/inspector-assets/' + file)]
    .map(src => '<script src="' + src + '"></script>').join('\n')
  return page('Sample selection', sample, '<section id="sample-card" aria-label="Sample card"><h2>Quarterly summary</h2>' +
    '<p>A neutral card for layout, spacing, fill, stroke and type controls.</p><button type="button">Review</button></section>\n' + scripts)
}

// Served as a classic script before the panel modules. An in-memory journal stands in for the helper.
export function inspectorFrameBootstrap() {
  // Fixture adaptation: an open shadow root and a renamed host. Outer Lathe skips #localhost-inspector
  // as its own chrome; the renamed host stays selectable and listed in Outer Lathe's Layers.
  const attachShadow = Element.prototype.attachShadow
  Element.prototype.attachShadow = function (options) {
    if (this.id !== 'localhost-inspector') return attachShadow.call(this, options)
    this.id = 'workbench-inspector-panel'
    return attachShadow.call(this, { ...options, mode: 'open' })
  }
  window.localhostInspectorDock = parent.document.querySelector('#workbench-panel-dock')
  window.localhostInspectorIsCanvasExpanded = () => false
  window.localhostInspectorFontURL = '/inspector-assets/inter-latin.woff2'
  let edits = []
  let revision = 0
  window.phaseABridge = async message => {
    if (message.type === 'load') return { revision, route: message.route, edits: structuredClone(edits) }
    if (message.type === 'applyStatus') return { status: 'idle', supported: false, snapshots: [] }
    if (message.type === 'fontFamilyCatalog') return []
    if (message.type.endsWith('Catalog')) return null
    if (message.record) edits.push(message.record)
    if (message.records) edits.push(...message.records.map(record => ({ ...record, group: message.records[0].id })))
    if (message.type === 'undo') {
      const entry = edits.find(edit => edit.id === message.id)
      edits = edits.filter(edit => edit !== entry && !(entry?.group && edit.group === entry.group))
    }
    if (message.type === 'resetAll') edits = []
    return { revision: ++revision }
  }
  window.addEventListener('load', async () => {
    await window.phaseAInspectorReady
    document.querySelector('#sample-card').dispatchEvent(new CustomEvent('select-inspector-variable-use',
      { bubbles: true, composed: true, cancelable: true }))
  })
}

export const designSystemPage = page('Design System Sheet', '<style>html,body{height:100%;margin:0;color-scheme:light dark}' +
  'body{display:grid;grid-template:auto minmax(0,1fr)/260px minmax(0,1fr);background:#f6f7f9}' +
  'h1{grid-column:1/-1;margin:0;padding:12px 16px;border-bottom:1px solid #dfe3ea;font:600 12px/16px system-ui,sans-serif;color:#525a6b}' +
  '#workbench-sources{display:flex;flex-direction:column;min-height:0;overflow:auto;border-right:1px solid #dfe3ea;background:#fff}' +
  '#viewport{position:relative;display:grid;min-width:0;min-height:0;overflow:hidden}#workbench-ds-dock{display:none}</style>' +
  ['tokens', 'styles', 'panel-styles', 'icons', 'dom', 'tooltip', 'menu'].map(name => '<script src="./' + name + '.js"></script>').join('') +
  '<script type="module" src="./workbench-design-system.mjs"></script>',
'<h1>Design System Sheet workbench</h1><aside id="workbench-sources" aria-label="Design system sources"></aside><main id="viewport" aria-label="Design system"></main>' +
  '<div id="workbench-ds-dock"></div>')

// As on /inspector, the heading is the page's visible light-DOM text for Outer Lathe's replay.
// Mounts the real sheet module; its sources and layers go in a sidebar shadow root, as in the workspace.
export const designSystemModule = `import { createDesignSystemSheet } from './design-system-sheet.mjs'
const ui = window.LocalhostInspector
const sheet = createDesignSystemSheet({ viewport: document.querySelector('#viewport'), dock: document.querySelector('#workbench-ds-dock') })
const root = document.querySelector('#workbench-sources').attachShadow({ mode: 'open' })
const styles = ui.element('style')
styles.textContent = ui.tokens + ui.styles + ui.panelStyles
const pane = ui.element('div', 'pane')
pane.append(sheet.sourceList, sheet.layersPanel)
sheet.sourceList.hidden = sheet.layersPanel.hidden = false
const link = href => Object.assign(ui.element('link'), { rel: 'stylesheet', href })
root.append(styles, link('./sidebar.css'), link('./workspace-layers.css'), pane)
sheet.open()
`

const verdict = { bucket: 'decide-later', replaceWith: null, verdictSource: null, note: null, reviewedAt: null, isNew: false }
const component = (name, file, uses, variants = {}) => ({ name, source: file, sourceGroup: 'src/components/ui', uses, files: 1, folders: 1,
  locations: ['pages/Home.tsx:3'], variants, definitionSource: file, definitionName: name, builtOn: [], type: 'component',
  id: 'component:' + JSON.stringify([file, name]), ...verdict })
const token = (category, kind, name, value) => ({ id: 'css:' + category + ':' + kind + ':' + name, system: 'css', name, file: 'tokens.css',
  values: { light: value }, proof: { var: name }, category, kind, ...(kind === 'size' ? { companions: {} } : {}), type: 'token', sourceGroup: 'tokens.css', ...verdict })
const family = (item, category) => ({ id: 'file:' + item.source, sourceGroup: item.sourceGroup, label: item.name, primaryItemId: item.id,
  memberIds: [item.id], uses: item.uses, files: 1, builtOn: [], category, folderGroup: 'Shared', isUtility: false, axes: {} })
const button = component('Button', 'src/components/ui/button.tsx', 2, { variant: { outline: 1 } })
const card = component('Card', 'src/components/ui/card.tsx', 1)
const section = (sourceGroup, items) => ({ sourceGroup, bucket: 'decide-later', replaceWith: null, reviewedAt: null, items })
const handBuilt = { name: 'button', kind: 'native', uses: 1, files: 1, folders: 1, locations: ['pages/Home.tsx:3'] }

// The payload shape of GET api/design-system for a two-component, nine-token synthetic app.
export const designSystemSheet = {
  sections: [
    section('src/components/ui', [button, card]),
    section('tokens.css', [token('color', 'color', '--color-accent', '#3d5afe'), token('color', 'color', '--color-ink', '#1d2433'),
      token('color', 'color', '--color-line', '#dfe3ea'), token('color', 'color', '--color-surface', '#f6f7f9'),
      token('spacing', 'spacing', '--spacing-2', '8px'), token('spacing', 'spacing', '--spacing-4', '16px'),
      token('typography', 'family', '--font-sans', 'Inter, sans-serif'), token('typography', 'size', '--text-body', '14px'),
      token('typography', 'size', '--text-title', '20px')]),
    section('Possible hand-built', [{ ...handBuilt, type: 'hand-built', id: 'hand-built:["native","button"]', sourceGroup: 'Possible hand-built', ...verdict }]),
  ],
  duplicateNames: [], icons: [], handBuilt: [handBuilt], families: [family(button, 'Actions'), family(card, 'Overlays & Containers')],
  iconLibraries: [], foundations: { themes: [], ramps: [], modes: ['light'], unresolved: [] },
  styling: { tailwind: { major: 4 }, mui: null, directApply: 'tailwind' }, threads: {}, previewSources: { storybook: null, vite: false },
}
