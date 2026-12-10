// Tailwind v4 built-in palette as read-only fallbacks: `@import "tailwindcss"` defines --color-red-500 and
// friends in the installed tailwindcss/theme.css, not in the app's own CSS. Only colors the app references are added.
import { readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { parseCssBlocks } from '../../css-tokens.mjs'
import { localFile } from './token-project.mjs'

export const tailwindThemeSource = 'tailwindcss/theme.css'
const maxThemeBytes = 1 << 20
const colorRef = /var\(\s*(--color-[\w-]+)/g

function themeFile(root, workspace = root) {
  try {
    const resolved = join(dirname(createRequire(join(root, 'package.json')).resolve('tailwindcss/package.json')), 'theme.css')
    const file = localFile(workspace, resolved)
    if (!file) return null
    const stat = statSync(file)
    return stat.isFile() && stat.size <= maxThemeBytes ? file : null
  } catch { return null }
}

// Top-level `@theme` color declarations from the installed theme.css, or an empty map when Tailwind is missing.
export function tailwindThemeColors(root, workspace = root) {
  const file = themeFile(root, workspace), colors = new Map()
  if (!file) return colors
  let blocks
  try { blocks = parseCssBlocks(readFileSync(file, 'utf8')) } catch { return colors }
  for (const { prelude, declarations } of blocks) {
    if (!/^@theme\b/.test(prelude)) continue
    for (const { name, value } of declarations) if (/^--color-[\w-]+$/.test(name) && !colors.has(name)) colors.set(name, value)
  }
  return colors
}

// Adds each referenced, undefined built-in color to `variables` (the cssVariables map). App definitions always win.
export function addReferencedThemeColors(variables, themeColors) {
  if (!themeColors.size) return []
  const added = [], pending = [...variables.values()].flatMap(variants => [...variants.values()].map(entry => entry.value))
  while (pending.length) {
    for (const [, name] of String(pending.pop()).matchAll(colorRef)) {
      if (variables.has(name) || !themeColors.has(name)) continue
      const value = themeColors.get(name)
      variables.set(name, new Map([['light', { value, file: tailwindThemeSource, inline: false, builtin: true }]]))
      added.push(name)
      pending.push(value)
    }
  }
  return added.sort()
}

export function usesTailwindImport(project) {
  return project.files.some(path => project.sheet(path).directive === 4)
}
