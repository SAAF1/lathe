// Designer-level source groups for the Design System Sheet. The scanner keeps each
// component's exact source; these groups only decide which board it appears on.
import { iconPackages } from './component-usage.mjs'

export const iconsGroup = 'Icons'
export const featureGroup = 'Feature-specific'
export const thirdPartyGroup = 'Third-party'
export const catchAllGroups = new Set([iconsGroup, featureGroup, thirdPartyGroup])

// Scopes that ship one package per primitive. Any scope with three or more packages also rolls up.
const scopeFamilies = new Set(['@radix-ui', '@tanstack', '@react-aria', '@floating-ui', '@dnd-kit'])
const uiKits = new Set(['antd', 'react-bootstrap', 'primereact', 'semantic-ui-react', 'react-aria-components',
  '@mui/material', '@mui/joy', '@chakra-ui/react', '@mantine/core', '@headlessui/react', '@nextui-org/react',
  '@heroui/react', '@fluentui/react-components', '@blueprintjs/core', '@ark-ui/react', '@adobe/react-spectrum'])
const kitName = /(^|[/@-])(ui|kit|design-system|components)(-|$)/
const iconFolder = /(^|\/)(assets|icons?)(\/|$)/i
const featureFolder = /(^|\/)(features|context|contexts|pages|routes|views|screens)(\/|$)/
const componentsFolder = /^(.*?(?:^|\/)components)(?:\/(.*))?$/
const workspacePackage = /^(.*?(?:^|\/)packages\/[^/]+)(?:\/|$)/

const scopeOf = name => name.startsWith('@') ? name.split('/')[0] : null

function localGroup(folder) {
  if (iconFolder.test(folder)) return iconsGroup
  const pkg = workspacePackage.exec(folder)
  if (pkg) return pkg[1]
  if (featureFolder.test(folder)) return featureGroup
  const components = componentsFolder.exec(folder)
  if (components) return /^ui(\/|$)/.test(components[2] ?? '') ? components[1] + '/ui' : components[1]
  return folder
}

// Returns a function from a scanned component row to its master group.
export function masterGroups(rows) {
  const scopes = new Map()
  for (const { source, sourceGroup } of rows) {
    const scope = source === sourceGroup && scopeOf(source)
    if (scope) scopes.set(scope, (scopes.get(scope) ?? new Set()).add(source))
  }
  return ({ source, sourceGroup }) => {
    if (iconPackages.has(source)) return iconsGroup
    if (source !== sourceGroup) return localGroup(sourceGroup)
    const scope = scopeOf(source)
    if (scope && (scopeFamilies.has(scope) || scopes.get(scope).size >= 3)) return scope
    return uiKits.has(source) || kitName.test(source) ? source : thirdPartyGroup
  }
}

// A reference retains the exact primitive item ID even when its separate card is folded.
export function wrapperPrimitives(rows) {
  const byFile = new Map()
  for (const row of rows) {
    for (const [file, owners] of row.wrapperOwners ?? []) {
      if (!byFile.has(file)) byFile.set(file, [])
      byFile.get(file).push({ owners, ref: { source: row.source, name: row.name, itemId: componentItemId(row) } })
    }
  }
  return byFile
}

export const componentItemId = row => 'component:' + JSON.stringify([row.source, row.name])
