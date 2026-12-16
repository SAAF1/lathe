import assert from 'node:assert/strict'
import test from 'node:test'
import { validateMap } from '../scripts/flow/map-validate.mjs'
import { linkRecipeFrame, recipeParentId } from '../scripts/flow/recipe-links.mjs'
import { frameLiveAllowed } from '../scripts/flow/replay.mjs'
import { workbenchCanvasMap, workbenchStates } from '../scripts/workbench/fixtures.mjs'
import { workbenchRecipes } from '../scripts/workbench/recipes.mjs'

const route = '/__inspector-flow'
const click = label => ({ op: 'click', role: 'button', label })

test('a recipe arrow leaves the deepest plain frame on its first route whose steps start its own', () => {
  const frames = [
    { id: 'home', route: '/', steps: [] },
    { id: 'home-dark', route: '/', steps: [], theme: 'dark' },
    { id: 'menu', route: '/', steps: [{ role: 'button', label: 'Open menu' }] },
    { id: 'other', route: '/', steps: [{ role: 'button', label: 'Settings' }] },
    { id: 'elsewhere', route: '/b', steps: [{ role: 'button', label: 'Open menu' }] },
  ]
  const recipe = { name: 'Rename dialog', route: '/', steps: [click('Open menu'), { op: 'expectText', label: 'Rename' }, click('Rename')], expectText: 'New name' }
  assert.equal(recipeParentId(frames, recipe), 'menu')
  // A recipe that starts on another route hangs off that route's frames; with no prefix match, the base screen.
  assert.equal(recipeParentId(frames, { ...recipe, route: '/c', startRoute: '/b' }), 'elsewhere')
  assert.equal(recipeParentId(frames, { ...recipe, steps: [click('Help')] }), 'home')
  assert.equal(recipeParentId(frames, { ...recipe, route: '/missing' }), null)

  const connections = [{ from: 'home', to: 'menu', action: 'Open menu', observed: true }]
  const frame = { id: 'recipe-1', route: '/', steps: recipe.steps }
  frames.push(frame)
  assert.deepEqual(linkRecipeFrame(connections, frames, recipe, frame), { from: 'menu', to: 'recipe-1', action: 'Rename', observed: true })
  assert.equal(linkRecipeFrame(connections, frames, recipe, frame), null, 'no duplicate arrow')
  assert.equal(connections.length, 2)
})

test('the workbench board keeps the nine core states and connects every card to its parent', () => {
  const map = workbenchCanvasMap('http://127.0.0.1:5490')
  validateMap(map, { strict: true })
  const ids = map.frames.map(frame => frame.id)
  assert.deepEqual(ids.slice(0, 9), workbenchStates.map(([id]) => id))
  assert.deepEqual(ids.slice(0, 9), ['live', 'canvas', 'region-tools', 'shape-tools', 'view-settings', 'inspector', 'variables', 'edits', 'feedback'])
  assert.equal(new Set(ids).size, ids.length)
  assert.ok(map.frames.length >= 22 && map.frames.length <= 32, map.frames.length + ' cards')

  // A tree rooted at the live view: every other card has exactly one arrow in, and every arrow names real cards.
  const incoming = Map.groupBy(map.connections, edge => edge.to)
  for (const edge of map.connections) {
    assert.ok(ids.includes(edge.from) && ids.includes(edge.to), JSON.stringify(edge))
    assert.equal(edge.observed, true)
  }
  assert.equal(incoming.has('live'), false)
  for (const id of ids.slice(1)) assert.equal(incoming.get(id)?.length, 1, id + ' has one parent')
  assert.equal(map.connections.length, map.frames.length - 1)
  const parent = id => incoming.get(id)[0].from
  assert.deepEqual(['canvas', 'region-tools', 'shape-tools', 'view-settings', 'inspector', 'variables', 'edits', 'feedback'].map(parent),
    ['live', 'canvas', 'canvas', 'canvas', 'live', 'inspector', 'inspector', 'inspector'])
  assert.equal(parent('inspector-selected'), 'inspector')
  assert.equal(parent('fill-color-picker'), 'inspector-selected')
  assert.equal(parent('layers-menu'), 'inspector')
  assert.equal(parent('design-system-filter'), 'variables')

  // Recipes: label-only click steps, read-only, live-allowed in the Canvas, each with a checkpoint to wait for.
  const recipes = map.frames.slice(9)
  assert.equal(recipes.length, workbenchRecipes.length)
  for (const frame of recipes) {
    assert.deepEqual(frame.recipe, { id: frame.id, readOnly: true, nonGetRequests: 0 })
    assert.equal(frame.writeCount, 0)
    assert.equal(frameLiveAllowed(frame), true, frame.id)
    assert.ok(frame.checkpoint.length, frame.id + ' has a checkpoint')
    if (frame.expectText) assert.deepEqual(frame.checkpoint[0], { role: 'text', label: frame.expectText })
    // Only role and label: no CSS selector, no value to type.
    for (const step of frame.steps) assert.deepEqual(Object.keys(step).sort(), step.op === 'click' ? ['label', 'op', 'role'] : ['label', 'op'], JSON.stringify(step))
    assert.ok(!frame.steps.some(step => /^(Add|Remove|Detach|Delete)\b/.test(step.label)), frame.id + ' never edits')
  }
  assert.equal(workbenchCanvasMap('x', { includeRecipes: false }).frames.length, 9)
  assert.equal(workbenchCanvasMap('x', { includeRecipes: false }).connections.length, 8)
  assert.equal(map.frames.every(frame => frame.route === route), true)
})
