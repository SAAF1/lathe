import assert from 'node:assert/strict'
import test from 'node:test'
import { componentHintForNode, isLayoutOrUtility, muiRootName } from '../scripts/flow/layer-component-hint.mjs'

const nodeWith = ({ classes = [], fiber = null } = {}) => {
  const node = { classList: classes }
  if (fiber) node.__reactFiber$test = fiber
  return node
}

test('muiRootName picks the outermost (last) Mui<Name>-root class', () => {
  assert.equal(muiRootName(nodeWith({ classes: ['MuiButtonBase-root', 'MuiButton-root', 'css-abc'] })), 'Button')
  assert.equal(muiRootName(nodeWith({ classes: ['MuiButton-startIcon'] })), null)
})

test('componentHintForNode names MUI components, keeps MuiStack-root plain despite Grid2 fiber, and stops at parent DOM host', () => {
  const inventory = new Set(['Button', 'ButtonBase', 'Card', 'IconButton', 'AccountPopover', 'Trash', 'Trash2'])

  // Outermost MUI class wins and never falls back to ButtonBase.
  assert.equal(componentHintForNode(nodeWith({ classes: ['MuiButtonBase-root', 'MuiButton-root'] }), inventory), 'Button')

  // MUI's Stack function is named Grid/Grid2 in bundles; MuiStack-root must stay plain (null), never Grid.
  const gridInventory = new Set([...inventory, 'Grid'])
  const stackFiber = { tag: 5, return: { tag: 11, type: { render: function Grid2() {} } } }
  assert.equal(componentHintForNode(nodeWith({ classes: ['MuiStack-root'], fiber: stackFiber }), gridInventory), null)
  assert.equal(isLayoutOrUtility('Box'), true)
  assert.equal(isLayoutOrUtility('ThemeProvider'), true)

  // Walks through Emotion/Styled wrappers to find a custom component, but stops at an ancestor host (tag 5).
  const popoverRoot = { tag: 5, return: { tag: 11, type: { displayName: 'Styled(div)' }, return: { tag: 0, type: function AccountPopover() {} } } }
  assert.equal(componentHintForNode(nodeWith({ fiber: popoverRoot }), inventory), 'AccountPopover')

  const innerSpan = { tag: 5, return: popoverRoot }
  assert.equal(componentHintForNode(nodeWith({ fiber: innerSpan }), inventory), null)

  // Exact match wins before dedupe suffix stripping; stripped fallback still matches Button2.
  const trash2Fiber = { tag: 5, return: { tag: 0, type: function Trash2() {} } }
  assert.equal(componentHintForNode(nodeWith({ fiber: trash2Fiber }), inventory), 'Trash2')
  const dedupedButton = { tag: 5, return: { tag: 11, type: { render: function Button2() {} } } }
  assert.equal(componentHintForNode(nodeWith({ fiber: dedupedButton }), inventory), 'Button')

  // Components whose name starts with Context/Provider (like ContextMenu) are not dropped as internal wrappers.
  const contextInventory = new Set([...inventory, 'ContextMenu'])
  const menuFiber = { tag: 5, return: { tag: 0, type: function ContextMenu() {} } }
  assert.equal(componentHintForNode(nodeWith({ fiber: menuFiber }), contextInventory), 'ContextMenu')

  // React 19 document/body host tags (26, 27) stop the fiber walk just like tag 5.
  const bodyHost = { tag: 27, return: { tag: 0, type: function AccountPopover() {} } }
  assert.equal(componentHintForNode(nodeWith({ fiber: { tag: 5, return: bodyHost } }), inventory), null)

  // Components outside the app's inventory are ignored.
  const unknownFiber = { tag: 5, return: { tag: 0, type: function InternalWidget() {} } }
  assert.equal(componentHintForNode(nodeWith({ fiber: unknownFiber }), inventory), null)
})
