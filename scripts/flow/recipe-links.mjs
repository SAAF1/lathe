// Where a replay recipe's card hangs on the flow board: the deepest frame on the recipe's first route
// whose step labels start the recipe's own, so a recipe arrow leaves the state it continues from.

const actionLabels = steps => (steps ?? []).filter(step => step.op !== 'expectText').map(step => step.label)
// A themed, edge-state or scenario copy of a screen is never a parent.
const plain = frame => !frame.theme && !frame.edgeState && !frame.scenario

export function recipeParentId(frames, recipe, ownId = null) {
  const route = recipe.startRoute ?? recipe.route
  const wanted = actionLabels(recipe.steps)
  let parent = null
  for (const frame of frames) {
    if (frame.id === ownId || frame.route !== route || !plain(frame) || frame.startRoute) continue
    const labels = actionLabels(frame.steps)
    if (labels.length >= wanted.length || labels.some((label, index) => label !== wanted[index])) continue
    if (!parent || labels.length > actionLabels(parent.steps).length) parent = frame
  }
  return parent?.id ?? null
}

// Adds one observed arrow into a recipe frame from its parent, unless that arrow is already there.
export function linkRecipeFrame(connections, frames, recipe, frame) {
  const from = recipeParentId(frames, recipe, frame.id)
  if (!from || connections.some(edge => edge.from === from && edge.to === frame.id)) return null
  const steps = actionLabels(recipe.steps)
  const edge = { from, to: frame.id, action: steps.at(-1) ?? recipe.name, observed: true }
  connections.push(edge)
  return edge
}
