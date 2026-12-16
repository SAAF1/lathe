// Stage 3 read-only recipes for Real Lathe-in-Lathe: Inner Lathe's 3+ click states, reached by
// accessible role and label only (no CSS selectors) from Inner's live view. Each one was replayed
// live through Outer Lathe with no page errors and no edit written to Inner's journal. Nothing here
// edits: no Add effect, no value fields, no verdict or feedback choices, only the popover or view.
//
// A recipe names the text its last step reveals (`expectText`, absent until then) and, where the
// state shows no new text, the pressed toggle or the selected row/chip that proves it.

const click = (label, role = 'button') => ({ op: 'click', role, label })
const openInspector = click('Open Inspector')
const selectLayer = click('AuthenticatedLayout', 'treeitem')
// The Design System Sheet opens before its catalog arrives; a control pressed earlier (Filter) shows
// empty counts and never refreshes, so sheet recipes wait for the catalog's sidebar groups first.
const variables = [click('Variables'), { op: 'expectText', label: 'Possible hand-built' }]

const text = label => ({ role: 'text', label })
const menu = label => ({ role: 'menu', label })
const dialog = label => ({ role: 'dialog', label })
const pressed = label => ({ role: 'pressed-button', label })
const selectedItem = label => ({ role: 'selected-item', label })

// [id, label, steps, expectText, checkpoint]. Each card's arrow leaves the state its steps continue from.
const recipeRows = [
  // Branch A: the Design tab for a selected element (a row picked in Inner's Layers tree).
  ['inspector-selected', 'Inspector: Element selected', [openInspector, selectLayer], 'Appearance', [selectedItem('AuthenticatedLayout')]],
  ['fill-color-picker', 'Fill color picker', [openInspector, selectLayer, click('Open fill color picker')], 'Custom', [dialog('Color picker')]],
  ['stroke-color-picker', 'Stroke color picker', [openInspector, selectLayer, click('Open stroke color picker')], 'Custom', [dialog('Color picker')]],
  ['auto-layout-settings', 'Auto layout settings', [openInspector, selectLayer, click('Auto layout settings')], 'Align text baseline', [dialog('Auto layout settings')]],
  ['width-resizing', 'Width resizing menu', [openInspector, selectLayer, click('Width resizing')], 'Add min width…', [menu('Width resizing')]],
  ['height-resizing', 'Height resizing menu', [openInspector, selectLayer, click('Height resizing')], 'Add max height…', [menu('Height resizing')]],
  ['gap-options', 'Gap options menu', [openInspector, selectLayer, click('Gap options')], null, [menu('Gap options')]],
  ['padding-variable', 'Padding variable picker', [openInspector, selectLayer, click('Apply variable to horizontal padding')], 'src/styles/theme.css', [dialog('Spacing variables')]],
  ['individual-padding', 'Individual padding', [openInspector, selectLayer, click('Expand individual padding')], null, [pressed('Collapse individual padding')]],
  ['independent-corners', 'Independent corners', [openInspector, selectLayer, click('Independent corners')], null, [pressed('Independent corners')]],
  ['stroke-sides', 'Stroke sides menu', [openInspector, selectLayer, click('Edit stroke sides')], null, [menu('Stroke sides')]],
  ['selection-color-picker', 'Selection color picker', [openInspector, selectLayer, click('Change selection color card')], 'Custom', [dialog('Color picker')]],
  // Branch B: the Left Sidebar's Layers view menu.
  ['layers-menu', 'Layers menu', [openInspector, click('Layers')], 'Text styles', [menu('File view')]],
  // Branch C: the Design System Sheet.
  ['design-system-filter', 'Design System: Filter', [openInspector, ...variables, click('Filter')], 'Show app components', [dialog('Filter design system')]],
  ['design-system-grid', 'Design System: Grid view', [openInspector, ...variables, click('Grid view')], null, [pressed('Grid view')]],
  ['design-system-section-verdict', 'Design System: Section verdict menu',
    [openInspector, ...variables, click('Section verdict for src/components/ui: Set section verdict')], 'Use whole section', [menu('Section verdict')]],
  ['design-system-feedback', 'Design System: Component feedback', [openInspector, ...variables, click('Open feedback for Button')], 'No feedback yet.', []],
  ['design-system-uses', 'Design System: Component uses', [openInspector, ...variables, click('Show uses of Button')], 'The source scan records the first 3 locations.', []],
  ['design-system-colors', 'Design System: Colors', [openInspector, ...variables, click('Colors', 'treeitem')], null, [selectedItem('Colors')]],
  ['design-system-typography', 'Design System: Typography', [openInspector, ...variables, click('Typography', 'treeitem')], null, [selectedItem('Typography')]],
  ['design-system-spacing', 'Design System: Spacing', [openInspector, ...variables, click('Spacing', 'treeitem')], null, [selectedItem('Spacing')]],
  ['design-system-icons', 'Design System: Icons', [openInspector, ...variables, click('Icons 106')], null, [selectedItem('Icons 106')]],
]

export const workbenchRecipes = recipeRows.map(([id, label, steps, expectText, checkpoint]) => ({
  id, label, route: '/__inspector-flow', steps,
  ...(expectText ? { expectText } : {}),
  checkpoint: [...(expectText ? [text(expectText)] : []), ...checkpoint],
}))

// The map.json frame for one recipe. Its write count is the edits replay wrote to Inner's journal
// (verified live: none). Inner's own helper reads are POSTs, so a request count would mislabel them.
// The Canvas replays a recipe from a fresh load, never reusing a page left in another state.
export function recipeFrame(recipe) {
  const { id, label, route, steps, expectText, checkpoint } = recipe
  return {
    id, route, label, steps, checkpoint, checkpointVersion: 2,
    ...(expectText ? { expectText } : {}),
    writeCount: 0,
    recipe: { id, readOnly: true, nonGetRequests: 0 },
  }
}
