// Display-only component name hint for Layers rows (never an edit target or sourceLocation).
// Checks MUI's outermost Mui<Name>-root class first (MUI's Stack fiber is named Grid), then walks
// React composite fibers up to the nearest parent DOM host, matching against the app's inventory.
const layoutAndUtility = new Set([
  'Box', 'Stack', 'Grid', 'Grid2', 'Container', 'Fragment', 'CssBaseline', 'GlobalStyles',
  'ClickAwayListener', 'Portal', 'NoSsr', 'StyledEngineProvider', 'Slot', 'Slottable',
])
const internalWrapper = /^(?:Styled\(|Emotion|WithEmotionCache|ForwardRef|Memo\(|Primitive\.)|^(?:Context|Provider|Consumer|Anonymous)$/
const muiRoot = /^Mui([A-Z][\w]*)-root$/
const hostTags = new Set([5, 26, 27])
const compositeTags = new Set([0, 1, 2, 11, 14, 15])

export const isLayoutOrUtility = name => !name || layoutAndUtility.has(name) || name.endsWith('Provider')

export function muiRootName(node) {
  let found = null
  for (const token of node?.classList ?? []) {
    const match = muiRoot.exec(token)
    if (match) found = match[1]
  }
  return found
}

function fiberName(fiber) {
  const type = fiber?.type
  return type?.displayName || type?.render?.displayName || type?.render?.name || type?.name || null
}

function matchInventory(raw, inventory) {
  if (!raw || !/^[A-Z]/.test(raw) || internalWrapper.test(raw)) return null
  if (!isLayoutOrUtility(raw) && inventory.has(raw)) return raw
  const stripped = raw.replace(/\$?\d+$/, '')
  if (stripped !== raw && !isLayoutOrUtility(stripped) && inventory.has(stripped)) return stripped
  return null
}

export function componentHintForNode(node, inventory) {
  if (!node || !inventory?.size) return null
  const mui = muiRootName(node)
  if (mui) {
    if (isLayoutOrUtility(mui)) return null
    if (inventory.has(mui)) return mui
  }
  const key = Object.keys(node).find(name => name.startsWith('__reactFiber$'))
  let fiber = key && node[key]?.return
  for (let steps = 0; fiber && steps < 16; steps++, fiber = fiber.return) {
    if (hostTags.has(fiber.tag)) break
    if (!compositeTags.has(fiber.tag)) continue
    const match = matchInventory(fiberName(fiber), inventory)
    if (match) return match
  }
  return null
}
