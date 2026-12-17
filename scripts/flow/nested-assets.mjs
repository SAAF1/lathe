// Text rewrites for Real Lathe-in-Lathe (npm run workbench). They change only the served copies,
// never the files on disk, and only when flow-path.mjs reports a nested or inner launch.
// Every rewrite must still find its source text: a silent pass-through would let Outer and
// Inner Lathe share a namespace, a chrome id or a storage key again.
// Guardrail: see docs/decisions/real-lathe-in-lathe.md

// Outer Lathe's storage keys. Outer and Inner share one origin through the proxy, so the same
// localStorage and (in one tab) sessionStorage. Variable-held keys are renamed where they are declared.
export const outerStorageKeys = ['inspectorWorkspaceOpen:', 'inspectorWorkspaceOpen', 'inspectorCanvasReloadView',
  'inspectorDesignSystemMode', 'inspectorDesignSystemColumns', 'inspectorVariantReviewColumns', 'inspectorVariantsHeight',
  'inspectorDesignSystemSourcesHeight']

// Deeper Contrast token overrides for Outer Lathe only (Light + Dark, including pop-ups).
// Normal Lathe on any other repo never runs nestedAssetRewrites and stays byte-identical.
const outerTokenOverrides = `
    :host {
      --li-surface: #f5f6f8;
      --li-field: #eaecf0;
      --li-border: #dcdfe6;
      --li-text: #1c1c1c;
      --li-muted: #666;
      --li-menu-surface: #25262b;
      --li-tooltip-surface: #25262b;
    }
    @media (prefers-color-scheme: dark) {
      :host {
        --li-surface: #212124;
        --li-field: #2c2c30;
        --li-border: #434348;
        --li-text: #f2f2f4;
        --li-muted: #b0b0b6;
        --li-menu-surface: #18181b;
        --li-tooltip-surface: #18181b;
      }
    }`

// In 1:1 live view, Outer puts its hidden-UI controls in a slim top bar (instead of floating
// over Inner's corners or dropping to the bottom) and frames Inner's viewport with a subtle
// mode-tuned stroke so Outer's Darker/Lighter shell is immediately distinct even when Inner's
// own panels are closed.
const outerWorkbenchChrome = '\n/* Real Lathe-in-Lathe: slim Outer top bar in hidden 1:1 view + subtle Inner frame stroke */\n' +
  'body:not([data-expanded]):not([data-sidebar-open]) #viewport:not(:has(#outer-lathe-inspector-dock:is([data-inspector-open], [data-variant-inspection]:not([data-inspector-floating])))) {\n' +
  '  padding-top: 38px; box-sizing: border-box;\n' +
  '}\n' +
  'body:not([data-expanded]):not([data-sidebar-open]) #viewport:not(:has(#outer-lathe-inspector-dock:is([data-inspector-open], [data-variant-inspection]:not([data-inspector-floating])))) #workspace-toolbar {\n' +
  '  top: 0; left: 0; right: 0; height: 38px; padding: 0 8px; box-sizing: border-box;\n' +
  '  border: 0; border-bottom: 1px solid #d5d9e2; border-radius: 0; box-shadow: none;\n' +
  '  justify-content: flex-end;\n' +
  '}\n' +
  'body:not([data-expanded]):not([data-sidebar-open]) #viewport:not(:has(#outer-lathe-inspector-dock:is([data-inspector-open], [data-variant-inspection]:not([data-inspector-floating])))) #workspace-toolbar > #inspector-toggle:not([hidden]) {\n' +
  '  position: static; order: -1; margin-right: auto; width: 30px; height: 30px;\n' +
  '  border: 0; border-radius: 6px; background: transparent; box-shadow: none;\n' +
  '}\n' +
  'body:not([data-expanded]):not([data-sidebar-open]) #viewport:not(:has(#outer-lathe-inspector-dock:is([data-inspector-open], [data-variant-inspection]:not([data-inspector-floating])))) #workspace-toolbar > #inspector-toggle:not([hidden]):hover {\n' +
  '  background: var(--li-field);\n' +
  '}\n' +
  'body:not([data-expanded])[data-sidebar-open] #app-preview {\n' +
  '  box-sizing: border-box;\n' +
  '  border-inline: 1px solid #d5d9e2;\n' +
  '}\n' +
  '@media (prefers-color-scheme: dark) {\n' +
  '  body:not([data-expanded]):not([data-sidebar-open]) #viewport:not(:has(#outer-lathe-inspector-dock:is([data-inspector-open], [data-variant-inspection]:not([data-inspector-floating])))) #workspace-toolbar {\n' +
  '    border-bottom: 1px solid #56565f;\n' +
  '  }\n' +
  '  body:not([data-expanded])[data-sidebar-open] #app-preview {\n' +
  '    border-inline: 1px solid #56565f;\n' +
  '  }\n' +
  '}\n'

// Self-heal stale browser state on the workbench origin (leftover service workers from prior apps on
// port 5485, or a corrupted shadcn-admin auth cookie whose JSON.parse crashes the sample app blank).
const outerOriginHygiene =
  "if ('serviceWorker' in navigator) { navigator.serviceWorker.getRegistrations().then(list => { if (!list.length) return; Promise.all(list.map(r => r.unregister())).then(() => { if (navigator.serviceWorker.controller) location.reload() }) }).catch(() => {}) }\n" +
  "try { const raw = ('; ' + document.cookie).split('; thisisjustarandomstring=')[1]?.split(';')[0]; if (raw) JSON.parse(decodeURIComponent(raw)) } catch { document.cookie = 'thisisjustarandomstring=; path=/; max-age=0' }\n"

function outerRules(flowPath) {
  return [
    { from: '/__inspector-flow/', to: flowPath, requiredIn: ['proxy-bridge.mjs', 'workspace-editor.mjs', 'workspace.mjs', 'variant-editor.mjs', 'inspector-request.mjs'] },
    // Inner's workspace loads the extension UI scripts into the same window Outer's runtime joins.
    { from: 'LocalhostInspector', to: 'OuterLatheInspector', requiredIn: ['variant-runtime.mjs', 'tokens.js', 'workspace.mjs'] },
    // Outer skips its own chrome by id prefix; Inner's panel and dock must stay selectable.
    { from: 'localhost-inspector', to: 'outer-lathe-inspector', requiredIn: ['variant-runtime.mjs', 'workspace.html', 'workspace.css', 'page-state.mjs', 'view-controls.mjs'] },
    // Deeper Contrast token overrides for Outer Lathe only (both tokens.js and variant-runtime.mjs).
    { from: '--li-popup-diagram: #aad2fa;\n      }\n    }', to: '--li-popup-diagram: #aad2fa;\n      }\n    }' + outerTokenOverrides, requiredIn: ['tokens.js', 'variant-runtime.mjs'] },
    // Open Outer Lathe straight into Real Inner Lathe (/__inspector-flow) and its 9-state Canvas board.
    { from: "preview.src = data.frames.some(frame => frame.route === entry) ? entry : '/'", to: "preview.src = data.frames.some(frame => frame.route === entry) ? entry : (data.frames[0]?.route ?? '/')", requiredIn: ['workspace.mjs'], once: true },
    { from: 'if (data.capturing && !expanded) toggleView()', to: 'if (!expanded && !new URLSearchParams(location.hash.slice(1)).has("view")) toggleView()', requiredIn: ['workspace.mjs'], once: true },
    ...outerStorageKeys.map(key => ({ from: "'" + key + "'", to: "'outer-lathe:" + key + "'", requiredIn: [] })),
  ]
}

const innerRules = [
  // Inner's Inspector panel opens its shadow root, so Outer can select and edit inside it.
  { from: "host.attachShadow({ mode: 'closed' })", to: "host.attachShadow({ mode: 'open' })", requiredIn: ['variant-runtime.mjs'], once: true },
  // Marks that one host, so an outer crawl (page-state.mjs, replay-actions.mjs) reaches inside Inner's panel
  // while every other #localhost-inspector host, on any app, stays skipped.
  { from: "host.id = 'localhost-inspector'", to: "host.id = 'localhost-inspector'; host.setAttribute('data-lathe-inner', '')",
    requiredIn: ['variant-runtime.mjs'], once: true },
  // Every load starts from Inner's base live view, so each of Outer's click-only states replays
  // from the same place. A remembered open Inspector or Canvas reload camera would shift Inner off baseline.
  { from: "restoreOpen = (data.canvasId ? localStorage : sessionStorage).getItem(preferenceKey) === 'true'", to: 'restoreOpen = false',
    requiredIn: ['workspace-sidebar.mjs'], once: true },
  { from: 'const reloadView = readReloadView()', to: 'const reloadView = null', requiredIn: ['workspace.mjs'], once: true },
]

const isText = type => /^text\//.test(type)

// Applies each rule to every text asset. Throws when a rule matches nowhere, misses a file that
// must contain it, or (for once-only rules) matches more than once.
export function rewriteAssets(files, rules) {
  const texts = new Map([...files].filter(([, asset]) => isText(asset.type)).map(([name, asset]) => [name, asset.data.toString()]))
  for (const rule of rules) {
    let total = 0
    for (const [name, text] of texts) {
      const count = text.split(rule.from).length - 1
      if (rule.requiredIn.includes(name) && !count) throw Error('Nested Lathe rewrite ' + JSON.stringify(rule.from) + ' no longer matches ' + name)
      if (rule.once && count > 1) throw Error('Nested Lathe rewrite ' + JSON.stringify(rule.from) + ' matched ' + count + ' times in ' + name)
      total += count
      if (count) texts.set(name, text.replaceAll(rule.from, rule.to))
    }
    if (!total) throw Error('Nested Lathe rewrite ' + JSON.stringify(rule.from) + ' matched no served asset')
  }
  for (const [name, text] of texts) files.set(name, { ...files.get(name), data: text })
}

export function nestedAssetRewrites(files, { outer, innerOpenShadow, flowPath }) {
  if (outer && innerOpenShadow) throw Error('A server is either Outer Lathe (INSPECTOR_FLOW_PATH) or Inner Lathe (LATHE_INNER_OPEN_SHADOW), not both')
  if (innerOpenShadow) return rewriteAssets(files, innerRules)
  rewriteAssets(files, outerRules(flowPath))
  const css = files.get('workspace.css')
  files.set('workspace.css', { ...css, data: css.data + outerWorkbenchChrome })
  const ws = files.get('workspace.mjs')
  files.set('workspace.mjs', { ...ws, data: outerOriginHygiene + ws.data })
}
