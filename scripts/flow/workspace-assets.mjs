import { readFile } from 'node:fs/promises'
import { inspectorModules } from '../../extension/inspector-modules.js'
import { flowPath, innerOpenShadow, nestedMode } from './flow-path.mjs'
import { nestedAssetRewrites } from './nested-assets.mjs'

export const assets = new Map([
  ['', ['workspace.html', 'text/html']],
  ['recorded-journey.html', ['recorded-journey.html', 'text/html']],
  ['recorded-journey.css', ['recorded-journey.css', 'text/css']],
  ['journey-suite.html', ['journey-suite.html', 'text/html']],
  ['journey-suite.css', ['journey-suite.css', 'text/css']],
  ['journey-suite-view.mjs', ['journey-suite-view.mjs', 'text/javascript']],
  ['recorded-journey.mjs', ['recorded-journey.mjs', 'text/javascript']],
  ['variant-editor.html', ['variant-editor.html', 'text/html']],
  ['inspector-request.mjs', ['inspector-request.mjs', 'text/javascript']],
  ['proxy-bridge.mjs', ['proxy-bridge.mjs', 'text/javascript']],
  ['native-fetch.js', ['native-fetch.js', 'text/javascript']],
  ['variant-editor.mjs', ['variant-editor.mjs', 'text/javascript']],
  ['inter-latin.woff2', ['../../extension/assets/inter-latin.woff2', 'font/woff2']],
  ['component-preview.js', ['../../extension/component-preview.js', 'text/javascript']],
  ['sketch-layout.mjs', ['sketch-layout.mjs', 'text/javascript']],
  ['sketch-history.mjs', ['sketch-history.mjs', 'text/javascript']],
  ['sketch-resize.mjs', ['sketch-resize.mjs', 'text/javascript']],
  ['sketch-marquee.mjs', ['sketch-marquee.mjs', 'text/javascript']],
  ['sketch-move.mjs', ['sketch-move.mjs', 'text/javascript']],
  ['sketch-anchors.mjs', ['sketch-anchors.mjs', 'text/javascript']],
  ['sketch-regions.mjs', ['sketch-regions.mjs', 'text/javascript']],
  ['sketch-text.mjs', ['sketch-text.mjs', 'text/javascript']],
  ['sketch-objects.mjs', ['sketch-objects.mjs', 'text/javascript']],
  ['sketch-toolbar.mjs', ['sketch-toolbar.mjs', 'text/javascript']],
  ['sketch.css', ['sketch.css', 'text/css']],
  ['sketch.mjs', ['sketch.mjs', 'text/javascript']],
  ['workspace.css', ['workspace.css', 'text/css']],
  ['proposal-link.mjs', ['proposal-link.mjs', 'text/javascript']],
  ['frame-stream.mjs', ['frame-stream.mjs', 'text/javascript']],
  ['variant-overview.mjs', ['variant-overview.mjs', 'text/javascript']],
  ['variant-window.mjs', ['variant-window.mjs', 'text/javascript']],
  ['variant-warmup.mjs', ['variant-warmup.mjs', 'text/javascript']],
  ['live-residency.mjs', ['live-residency.mjs', 'text/javascript']],
  ['virtual-list.mjs', ['virtual-list.mjs', 'text/javascript']],
  ['canvas-find.mjs', ['canvas-find.mjs', 'text/javascript']],
  ['proposal-view.mjs', ['proposal-view.mjs', 'text/javascript']],
  ['preview-wheel.mjs', ['preview-wheel.mjs', 'text/javascript']],
  ['linked-frame.html', ['linked-frame.html', 'text/html']],
  ['linked-frame.mjs', ['linked-frame.mjs', 'text/javascript']],
  ...['variant-inspection.mjs', 'variant-layers.mjs', 'variant-layers.html', 'variant-panels.mjs', 'variant-editor-docks.mjs'].map(name =>
    [name, [name, name.endsWith('.html') ? 'text/html' : 'text/javascript']]),
  ['workspace-editor.mjs', ['workspace-editor.mjs', 'text/javascript']],
  ['specimen-editor.mjs', ['specimen-editor.mjs', 'text/javascript']],
  ['variant-sections.mjs', ['variant-sections.mjs', 'text/javascript']],
  ['gathered-frame.mjs', ['gathered-frame.mjs', 'text/javascript']],
  ['workspace.mjs', ['workspace.mjs', 'text/javascript']],
  ...['tokens', 'styles', 'panel-styles', 'icons', 'tooltip', 'dom', 'menu', 'variables-panel',
    'variables-typography', 'variables-styles', 'authored-styles', 'policy', 'text-style-values', 'color-bindings', 'solid-color-picker', 'spacing-gap', 'grid'].map(
    name => [name + '.js', ['../../extension/ui/' + name + '.js', 'text/javascript']]),
  ['variables-audit.js', ['../../extension/variables-audit.js', 'text/javascript']],
  ['grid-tracks.js', ['../../extension/grid-tracks.js', 'text/javascript']],
  ['color-preview.mjs', ['color-preview.mjs', 'text/javascript']],
  ['spacing-preview.mjs', ['spacing-preview.mjs', 'text/javascript']],
  ['screen-xray.mjs', ['screen-xray.mjs', 'text/javascript']],
  ['variant-review.mjs', ['variant-review.mjs', 'text/javascript']],
  ['variant-review.css', ['variant-review.css', 'text/css']],
  ['lens-pill.mjs', ['lens-pill.mjs', 'text/javascript']],
  ['lens-pill.css', ['lens-pill.css', 'text/css']],
  ['mark-callsigns.mjs', ['mark-callsigns.mjs', 'text/javascript']],
  ['variant-review-store.mjs', ['variant-review-store.mjs', 'text/javascript']],
  ['variant-queue.mjs', ['variant-queue.mjs', 'text/javascript']],
  ['canvas-screen-marks.mjs', ['canvas-screen-marks.mjs', 'text/javascript']],
  ['screen-explorations.mjs', ['screen-explorations.mjs', 'text/javascript']],
  ['variant-review-marks.mjs', ['variant-review-marks.mjs', 'text/javascript']],
  ['variant-review-comment-box.mjs', ['variant-review-comment-box.mjs', 'text/javascript']],
  ['variant-review-feedback.mjs', ['variant-review-feedback.mjs', 'text/javascript']],
  ['inventory-ui.mjs', ['inventory-ui.mjs', 'text/javascript']],
  ['workspace-sidebar.mjs', ['workspace-sidebar.mjs', 'text/javascript']],
  ...['design-system-sheet', 'design-system-cards', 'design-system-colors', 'design-system-canvas', 'design-system-filter', 'design-system-feedback', 'design-system-sources',
    'design-system-typography', 'design-system-families', 'design-system-boards', 'design-system-model', 'design-system-frames',
    'design-system-shelves', 'design-system-layers', 'design-system-live-photo', 'component-photo-roots', 'sidebar-split'].map(name =>
    [name + '.mjs', [name + '.mjs', 'text/javascript']]),
  ['design-system-sheet.css', ['design-system-sheet.css', 'text/css']],
  ['design-system-panels.css', ['design-system-panels.css', 'text/css']],
  ['design-system-foundations.css', ['design-system-foundations.css', 'text/css']],
  ['workspace-coverage.mjs', ['workspace-coverage.mjs', 'text/javascript']],
  ['workspace-layers.mjs', ['workspace-layers.mjs', 'text/javascript']],
  ['layer-component-hint.mjs', ['layer-component-hint.mjs', 'text/javascript']],
  ['workspace-layer-flows.mjs', ['workspace-layer-flows.mjs', 'text/javascript']],
  ['workspace-layer-hover.mjs', ['workspace-layer-hover.mjs', 'text/javascript']],
  ['workspace-layer-sandwich.mjs', ['workspace-layer-sandwich.mjs', 'text/javascript']],
  ['workspace-layer-row.mjs', ['workspace-layer-row.mjs', 'text/javascript']],
  ['workspace-layer-details.mjs', ['workspace-layer-details.mjs', 'text/javascript']],
  ['workspace-layers.css', ['workspace-layers.css', 'text/css']],
  ['sidebar.css', ['sidebar.css', 'text/css']],
  ['view-controls.mjs', ['view-controls.mjs', 'text/javascript']],
  ['frame-view.mjs', ['frame-view.mjs', 'text/javascript']],
  ['frame-theme.mjs', ['frame-theme.mjs', 'text/javascript']],
  ['sharp-previews.mjs', ['sharp-previews.mjs', 'text/javascript']],
  ['render-frames.mjs', ['render-frames.mjs', 'text/javascript']],
  ['flow-rows.mjs', ['flow-rows.mjs', 'text/javascript']],
  ['replay.mjs', ['replay.mjs', 'text/javascript']],
  ['replay-actions.mjs', ['replay-actions.mjs', 'text/javascript']],
  ['page-state.mjs', ['page-state.mjs', 'text/javascript']],
])

// Serve one Inspector version for the lifetime of this process. Reading a new
// client on every request can mix it with an older server's asset registry.
const workspaceFiles = new Map(await Promise.all([...assets].map(async ([name, [file, type]]) =>
  [name, { type, data: await readFile(new URL(file, import.meta.url)) }])))
const runtimeParts = await Promise.all(inspectorModules.filter(file => file !== 'bridge.js').map(file =>
  readFile(new URL('../../extension/' + file, import.meta.url), 'utf8')))
workspaceFiles.set('variant-runtime.mjs', { type: 'text/javascript', data: runtimeParts.join('\n;\n') })
// Real Lathe-in-Lathe only; a normal launch serves the files above unchanged.
if (nestedMode || innerOpenShadow) nestedAssetRewrites(workspaceFiles, { outer: nestedMode, innerOpenShadow, flowPath })

export function serveWorkspaceAsset(path, response, canvasEditor = false) {
  if (!path.startsWith(flowPath)) return false
  const asset = workspaceFiles.get(path.slice(flowPath.length))
  if (!asset) return false
  response.writeHead(200, { 'content-type': asset.type + '; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff' }).end(canvasEditor && path === flowPath ? asset.data.toString().replace('<body>', '<body data-canvas-editor>') : asset.data)
  return true
}

const previewAssets = new Set(['inventory-ui.mjs', 'panel-styles.js', 'menu.js', 'variables-styles.js', 'variables-typography.js',
  'variables-panel.js', 'policy.js', 'authored-styles.js', 'text-style-values.js', 'color-bindings.js', 'solid-color-picker.js',
  'spacing-gap.js', 'grid-tracks.js', 'grid.js', 'variables-audit.js', 'sidebar.css', 'color-preview.mjs', 'spacing-preview.mjs', 'inspector-request.mjs', 'variant-editor.html', 'variant-editor.mjs', 'variant-runtime.mjs', 'component-preview.js',
  'inter-latin.woff2', 'native-fetch.js', 'preview-wheel.mjs', 'frame-theme.mjs', 'variant-inspection.mjs', 'variant-layers.mjs',
  'variant-layers.html', 'virtual-list.mjs', 'workspace-layers.mjs', 'workspace-layer-row.mjs', 'workspace-layer-hover.mjs', 'workspace-layer-sandwich.mjs', 'workspace-layer-flows.mjs', 'workspace-layer-details.mjs', 'workspace-layers.css', 'tokens.js', 'styles.js',
  'icons.js', 'dom.js', 'tooltip.js'].map(name => flowPath + name))

export function servePreviewAsset(path, response) {
  return previewAssets.has(path) && serveWorkspaceAsset(path, response)
}
