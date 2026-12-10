// The audit reads exported design values. Registration remains authoritative for editing.
import { opendir, readFile, stat } from 'node:fs/promises'
import { declaresVariable, variableName } from './journal-values.mjs'
import { discoverComponentCatalog } from './component-catalog.mjs'
import { extractCssTokens } from './css-tokens.mjs'
import { packageBoundary } from './scripts/flow/package-boundary.mjs'
import { join, relative } from 'node:path'

const fields = ['font-family', 'font-weight', 'font-size', 'line-height', 'letter-spacing']
const ignored = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', 'storybook-static'])

// Walks stop at nested standalone packages that are not workspace members of root.
export async function* styleSheets(root, directory = root, isForeignPackage = null) {
  isForeignPackage ??= await packageBoundary(root)
  for await (const item of await opendir(directory)) {
    if (item.name.startsWith('.') || ignored.has(item.name)) continue
    const path = join(directory, item.name)
    if (item.isDirectory() && !(await isForeignPackage(relative(root, path)))) yield* styleSheets(root, path, isForeignPackage)
    if (item.isFile() && item.name.endsWith('.css') && (await stat(path)).size <= 1024 * 1024) {
      yield { source: relative(root, path), css: await readFile(path, 'utf8') }
    }
  }
}

export function declaredVariables(css) {
  const tokens = extractCssTokens(css)
  return {
    colorCatalog: tokens.colorCatalog,
    spacingCatalog: tokens.spacingCatalog,
    textStyleCatalog: tokens.textStyleCatalog,
    colorAliases: tokens.colorAliases,
    spacingAliases: tokens.spacingAliases,
    themeColors: tokens.themeColors,
    typographyScale: tokens.typographyScale,
  }
}

// Supply the exact CSS names the project already exports at authoring time.
export async function authoringStyles(root, registrations = {}) {
  const typography = new Map(), spacing = new Map(), colors = new Map(), utilities = new Map()
  const families = new Map(), textSizes = new Map()
  for await (const { source, css } of styleSheets(root)) {
    const tokens = extractCssTokens(css)
    for (const [names, target, registration] of [
      [tokens.colorCatalog, colors, registrations.colors], [tokens.spacingCatalog, spacing, registrations.spacing],
      [tokens.textStyleCatalog, typography, registrations['text-styles']],
    ]) {
      if (registration && registration.source !== source) continue
      const available = registration ? registration.names.filter(name => variableName.test(name) &&
        (target === typography ? fields.every(field => declaresVariable(css, name + '-' + field)) : declaresVariable(css, name))) : names
      for (const name of available) if (!target.has(name)) target.set(name, source)
    }
    for (const [token, className] of tokens.utilities) utilities.set(token, { className, source })
    for (const name of tokens.typographyScale.families) if (!families.has(name)) families.set(name, source)
    for (const size of tokens.typographyScale.sizes) if (!textSizes.has(size.name)) textSizes.set(size.name, { ...size, source })
  }
  function byFile(tokens) {
    return [...Map.groupBy(tokens, ([, source]) => source)].map(([source, entries]) => ({ source, tokens: entries.map(([token]) => token).sort() }))
  }
  return {
    typography: [...typography].map(([token, source]) => ({ token, source, utility: utilities.get(token) })),
    typographyScale: {
      families: [...families].map(([token, source]) => ({ token, source })).sort((a, b) => a.token.localeCompare(b.token)),
      sizes: [...textSizes.values()].sort((a, b) => a.name.localeCompare(b.name)),
    },
    spacing: byFile(spacing), colors: byFile(colors),
  }
}

export async function discoverVariablesCatalog(root, registered = {}) {
  const kinds = ['colorCatalog', 'spacingCatalog', 'textStyleCatalog']
  const aliasKeys = { colorCatalog: 'colorAliases', spacingCatalog: 'spacingAliases' }
  const found = Object.fromEntries(kinds.map(kind => [kind, new Set(registered[kind]?.names)]))
  const sources = Object.fromEntries(kinds.map(kind => [kind, new Set()]))
  const aliases = { colorCatalog: {}, spacingCatalog: {} }
  const families = new Set(), textSizes = new Map()
  const known = new Map(Object.values(registered).filter(Boolean).map(file => [file.source, file]))
  async function* sourceFiles() {
    yield* known.values()
    if (kinds.every(kind => registered[kind])) return
    for await (const sheet of styleSheets(root)) {
      if (!known.has(sheet.source)) yield sheet
    }
  }
  const files = sourceFiles()
  for await (const { source, css } of files) {
    const declared = extractCssTokens(css)
    for (const kind of kinds) {
      if (registered[kind] && registered[kind].source !== source) continue
      if (declared[kind].length) sources[kind].add(source)
      if (!registered[kind]) for (const name of declared[kind]) found[kind].add(name)
      const aliasKey = aliasKeys[kind]
      if (aliasKey) {
        for (const [token, alias] of Object.entries(declared[aliasKey])) {
          if (found[kind].has(token) && !aliases[kind][token]) aliases[kind][token] = alias
        }
      }
    }
    if (!registered.textStyleCatalog) {
      for (const name of declared.typographyScale.families) families.add(name)
      for (const size of declared.typographyScale.sizes) if (!textSizes.has(size.name)) textSizes.set(size.name, size)
    }
  }
  const catalog = Object.fromEntries(kinds.map(kind => {
    const entry = {
      source: registered[kind]?.source ?? (sources[kind].size === 1 ? [...sources[kind]][0] : null),
      names: [...found[kind]].sort(),
    }
    if (aliases[kind] && Object.keys(aliases[kind]).length) entry.aliases = aliases[kind]
    return [kind, entry]
  }))
  if (families.size || textSizes.size) {
    catalog.typographyScale = {
      families: [...families].sort(),
      sizes: [...textSizes.values()].sort((a, b) => a.name.localeCompare(b.name)),
    }
  }
  catalog.componentCatalog = await discoverComponentCatalog(root)
  return catalog
}
