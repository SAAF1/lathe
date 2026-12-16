import { linkRecipeFrame } from '../flow/recipe-links.mjs'
import { recipeFrame, workbenchRecipes } from './recipes.mjs'

// Outer Lathe's map of Real Inner Lathe. Every state is reached by clicks from Inner's live view;
// Outer's replay finds controls inside Inner's open shadow roots. No real project or journal content.

const button = label => ({ role: 'button', label, inMain: false, popup: false })
const tab = label => ({ role: 'tab', label, inMain: false, popup: false })
const menu = label => ({ role: 'button', label, inMain: false, popup: true })
const expand = button('Expand flow')
const inspector = button('Open Inspector')

const expanded = { role: 'pressed-button', label: 'Back to localhost' }
const sidebar = { role: 'overlay', label: 'Workspace sidebar' }
const selected = label => ({ role: 'selected-tab', label })

// [id, label, steps, checkpoint]. Each toggled state names a Tier-2 checkpoint (the pressed canvas toggle,
// the open sidebar), so Outer reloads Inner instead of reusing a page left in another state.
export const workbenchStates = [
  ['live', 'Live app', [], []],
  ['canvas', 'Canvas', [expand], [expanded]],
  ['region-tools', 'Sketch region tools', [expand, menu('Region tools')], [{ role: 'menu', label: 'Region tools' }, expanded]],
  ['shape-tools', 'Sketch shape tools', [expand, menu('Shape tools')], [{ role: 'menu', label: 'Shape tools' }, expanded]],
  ['view-settings', 'Canvas view settings', [expand, menu('Canvas view settings')], [{ role: 'menu', label: 'Canvas view settings' }, expanded]],
  ['inspector', 'Inspector workspace', [inspector], [selected('Design'), sidebar]],
  ['variables', 'Design System Sheet', [inspector, button('Variables')], [{ role: 'pressed-button', label: 'Variables' }, sidebar]],
  ['edits', 'Inspector Edits', [inspector, tab('Edits')], [selected('Edits'), sidebar]],
  ['feedback', 'Inspector Feedback', [inspector, tab('Feedback')], [selected('Feedback'), sidebar]],
]

// Default Outer canvas map when the master repository has no linked canvas: the nine core states,
// then the verified read-only deep recipes, joined by arrows from each state to the one it continues.
export function workbenchCanvasMap(origin, { capturing = false, includeRecipes = true } = {}) {
  const frames = workbenchStates.map(([id, label, steps, checkpoint]) => ({ id, route: '/__inspector-flow', label, steps, checkpoint }))
  if (includeRecipes) frames.push(...workbenchRecipes.map(recipeFrame))
  return {
    projectName: 'Lathe workbench', origin, viewport: { width: 1280, height: 800 },
    ...(capturing ? { capturing: true } : {}),
    frames,
    connections: workbenchConnections(frames),
  }
}

export function workbenchConnections(frames) {
  const connections = []
  for (const frame of frames) linkRecipeFrame(connections, frames, frame, frame)
  return connections
}
