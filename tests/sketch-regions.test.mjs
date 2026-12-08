import test from 'node:test'
import assert from 'node:assert/strict'
import { sketchRegions } from '../scripts/flow/sketch-regions.mjs'

function sketch(kind, x, y, width, height) {
  return { record: { kind, x, y }, node: { offsetWidth: width, offsetHeight: height } }
}

test('section hierarchy follows complete world-space containment, including a nested frame', () => {
  const rectangle = sketch('rectangle', 6, 8, 4, 4)
  const ellipse = sketch('ellipse', 14, 8, 4, 4)
  const text = sketch('text', 0, 30, 10, 5)
  const frame = sketch('frame', 5, 5, 22, 22)
  const section = sketch('section', 0, 0, 40, 40)
  const partial = sketch('rectangle', 38, 38, 4, 4)
  const stack = sketch('stack', 12, 29, 16, 8)
  const line = { record: { kind: 'line', x: 20, y: 23, dx: -10, dy: -6 } }
  const { roots, children } = sketchRegions([rectangle, ellipse, text, frame, section, partial, stack, line])
  assert.deepEqual(roots, [section, partial])
  assert.deepEqual(children.get(section), [text, frame, stack])
  assert.deepEqual(children.get(frame), [rectangle, ellipse, line])
})

test('overlapping regions assign one parent, and coincident regions never nest in a cycle', () => {
  const outer = sketch('section', 0, 0, 40, 40)
  const first = sketch('frame', 1, 1, 20, 20)
  const coincident = sketch('section', 1, 1, 20, 20)
  const overlap = sketch('frame', 12, 12, 20, 20)
  const rectangle = sketch('rectangle', 14, 16, 6, 3)
  const { roots, children, regionAt } = sketchRegions([outer, first, coincident, overlap, rectangle])
  assert.deepEqual(roots, [outer])
  assert.deepEqual(children.get(outer), [first, coincident, overlap])
  assert.deepEqual(children.get(first), [rectangle])
  assert.equal(children.has(coincident), false)
  assert.equal(children.has(overlap), false)
  assert.equal(regionAt(15, 15), first)
  assert.equal(regionAt(32, 12), overlap)
  assert.equal(regionAt(35, 35), outer)
  assert.equal(regionAt(50, 50), undefined)
})

test('explicit ownership survives geometry changes and prevents a legacy inference from closing a cycle', () => {
  const parent = sketch('frame', 3, 4, 5, 6)
  const child = sketch('section', 0, 0, 30, 40)
  const independent = sketch('ellipse', 5, 5, 2, 2)
  Object.assign(parent.record, { id: 'parent' })
  Object.assign(child.record, { id: 'child', parentId: 'parent' })
  Object.assign(independent.record, { id: 'independent', parentId: null })

  const { roots, children } = sketchRegions([parent, child, independent])
  assert.deepEqual(roots, [parent, independent])
  assert.deepEqual(children.get(parent), [child])
  assert.equal(children.has(child), false)
})

test('regions never capture or parent sketches belonging to a different sectionKey', () => {
  const frameB = sketch('frame', 0, 0, 100, 100)
  const rectA = sketch('rectangle', 10, 10, 20, 20)
  const rectB = sketch('rectangle', 15, 15, 20, 20)
  Object.assign(frameB.record, { id: 'frame-b', sectionKey: '["f1","B"]' })
  Object.assign(rectA.record, { id: 'rect-a', sectionKey: '["f1","A"]', parentId: null })
  Object.assign(rectB.record, { id: 'rect-b', sectionKey: '["f1","B"]', parentId: null })

  const tree = sketchRegions([frameB, rectA, rectB])
  assert.deepEqual(tree.containedSiblings(frameB), [rectB])
  assert.equal(tree.containerFor(rectA), undefined)
  assert.equal(tree.containerFor(rectB), frameB)
  assert.equal(tree.regionAt(20, 20, '["f1","A"]'), undefined)
  assert.equal(tree.regionAt(20, 20, '["f1","B"]'), frameB)
})
