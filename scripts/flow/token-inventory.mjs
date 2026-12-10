// Static candidates only. Editing policy is a separate, explicit join by token ID.
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { cssTokens, cssVariables } from './token-css.mjs'
import { muiThemes } from './token-mui.mjs'
import { inspectProject } from './token-project.mjs'
import { configTokens } from './token-tailwind-config.mjs'
import { addReferencedThemeColors, tailwindThemeColors, usesTailwindImport } from './token-tailwind-theme.mjs'
import { themeReader } from './token-theme-ast.mjs'

export function detectStyling(repoRoot) {
  const project = inspectProject(repoRoot)
  if (project.styling.mui) muiThemes(project, themeReader(project))
  return project.styling
}

export function scanTokens(repoRoot, { allowedList, readRoot } = {}) {
  const project = inspectProject(repoRoot, readRoot)
  const reader = themeReader(project), variables = cssVariables(project)
  // `@import "tailwindcss"` brings the built-in palette; only the colors the app's tokens reference are added.
  if (usesTailwindImport(project)) addReferencedThemeColors(variables, tailwindThemeColors(project.root, project.workspace))
  const mui = project.styling.mui ? muiThemes(project, reader) : { themes: [], ramps: [], tokens: [], modes: [] }
  const config = project.styling.tailwind?.major === 3 ? configTokens(project, reader, variables) : []
  const tokens = []
  for (const [system, rows] of [['css', cssTokens(variables)], ['tailwind', config], ['mui', mui.tokens]]) {
    for (const row of rows) {
      const origin = row.kind === 'shade' ? row.file : row.theme
      const id = [system, origin, row.category, row.kind, row.name].filter(Boolean).join(':')
      tokens.push({ id, system, ...row })
    }
  }
  tokens.sort((a, b) => a.id.localeCompare(b.id))
  const modes = new Set(mui.modes)
  for (const variants of variables.values()) for (const mode of variants.keys()) modes.add(mode)
  for (const token of tokens) for (const mode of Object.keys(token.values ?? {})) modes.add(mode)
  const orderedModes = ['light', 'dark', ...[...modes].filter(m => m !== 'light' && m !== 'dark').sort()].filter(m => modes.has(m))
  const inventory = { styling: project.styling, entries: project.entries.map(project.source),
    cssFiles: project.files.map(project.source).sort(), themes: mui.themes, ramps: mui.ramps, modes: orderedModes,
    tokens, unresolved: project.unresolved }
  if (allowedList) inventory.resolution = resolveTokens(inventory, allowedList)
  return inventory
}

// An allowed list is { confirmed: true, tokens: [{ id, verdict, replaceWith? }] }.
export function resolveTokens(inventory, allowedList) {
  const decisions = new Map()
  if (allowedList?.confirmed === true && Array.isArray(allowedList.tokens)) {
    for (const entry of allowedList.tokens) {
      if (['use', 'ignore', 'decide-later'].includes(entry?.verdict) ||
          (entry?.verdict === 'phase-out' && (entry.replaceWith === undefined || typeof entry.replaceWith === 'string' && entry.replaceWith.trim()))) {
        decisions.set(entry.id, entry)
      }
    }
  }
  const status = { color: 'not-set-up', spacing: 'not-set-up', typography: 'not-set-up' }
  const tokens = inventory.tokens.map(token => {
    const decision = decisions.get(token.id)
    if (decision?.verdict === 'use') status[token.category] = 'set-up'
    return { ...token, verdict: decision?.verdict ?? 'decide-later',
      ...(decision?.verdict === 'phase-out' && decision.replaceWith && { replaceWith: decision.replaceWith }) }
  })
  return { status, tokens }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { json: { type: 'boolean' } } })
    if (positionals.length !== 1) throw Error('Usage: token-inventory.mjs REPO_DIR [--json]')
    const result = scanTokens(positionals[0])
    if (values.json) console.log(JSON.stringify(result, null, 2))
    else {
      console.log('Styling', JSON.stringify(result.styling))
      console.log('CSS sources', result.cssFiles.join(', ') || '(none)')
      for (const category of ['color', 'spacing', 'typography']) {
        console.log(category, result.tokens.filter(t => t.category === category).length)
      }
      console.log('Unresolved', result.unresolved.length)
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
