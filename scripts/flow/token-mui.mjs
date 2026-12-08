import { readFileSync } from 'node:fs'
import { plain, visitThemeCalls } from './token-theme-ast.mjs'
import { projectFiles } from './token-project.mjs'

const factories = ['createTheme', 'extendTheme', 'experimental_extendTheme']
const options = ['palette', 'colorSchemes', 'typography', 'spacing', 'cssVariables', 'cssVarPrefix']
const roles = /^(?:h[1-6]|body[12]|subtitle[12]|caption|overline|button)$/

function factoryName(node, scope) {
  const callee = node.callee
  const member = callee.type === 'MemberExpression' && !callee.computed
  const binding = scope.locals.get(member ? callee.object.name : callee.name)
  if (!binding?.from || !/^@mui\/(?:material|system)(?:\/|$)/.test(binding.from)) return
  const name = member ? callee.property.name : binding.name === 'default' ? binding.from.split('/').at(-1) : binding.name
  return factories.includes(name) ? name : null
}

function paletteLeaves(obj, prefix = '', result = new Map()) {
  if (obj instanceof Map) for (const [key, child] of obj) {
    const name = prefix ? prefix + '.' + key : key
    if (child instanceof Map) paletteLeaves(child, name, result)
    else if (typeof child?.value === 'string' && !key.endsWith('Channel') && key !== 'mode') result.set(name, child)
  }
  return result
}

function addPalette(colors, palette, mode, prefix, cssVariables, theme) {
  const leaves = paletteLeaves(palette)
  const cssName = name => '--' + (prefix ? prefix + '-' : '') + 'palette-' + name.replaceAll('.', '-')
  const byVariable = new Map([...leaves].map(([name, leaf]) => [cssName(name), { name, leaf }]))
  for (const [name, leaf] of leaves) {
    if (/\.(?:A?\d+)$/.test(name) && leaf.aliasOf) continue
    const reference = /^var\(\s*(--[\w-]+)\s*\)$/.exec(leaf.value)?.[1]
    const target = byVariable.get(reference)
    const aliasOf = leaf.aliasOf ?? target?.leaf.aliasOf ?? target?.name
    if (!colors.has(name)) colors.set(name, { category: 'color', kind: 'role', theme, name, file: leaf.file,
      proof: cssVariables ? { var: cssName(name) } : null, modes: Object.create(null) })
    colors.get(name).modes[mode] = { value: target?.leaf.value ?? leaf.value, ...(reference && { cssReference: leaf.value }),
      file: leaf.file, ...(aliasOf && { aliasOf, aliasFile: leaf.aliasFile ?? target?.leaf.aliasFile ?? target?.leaf.file }) }
  }
}

export function muiThemes(project, reader) {
  const tokens = [], themes = [], modes = new Set()
  const script = /\.[cm]?[jt]sx?$/
  const files = new Set(projectFiles(project.root, script))
  for (const path of files) {
    if (/\.(?:d\.ts|(?:spec|test|stories)\.[jt]sx?)$/.test(path)) continue
    const code = readFileSync(path, 'utf8')
    const possibleFactory = code.includes('@mui/') && factories.some(name => code.includes(name))
    if (!possibleFactory && project.root === project.workspace) continue
    const context = reader.module(path)
    if (project.root !== project.workspace) for (const stmt of context.body) {
      if (!stmt.source?.value || stmt.importKind === 'type' || stmt.exportKind === 'type') continue
      const target = reader.importedFile(path, stmt.source.value)
      if (target && script.test(target)) files.add(target)
    }
    if (!possibleFactory) continue
    for (const stmt of context.body) visitThemeCalls(stmt, context, (node, scope) => {
      const factory = factoryName(node, scope)
      if (!factory) return
      const file = project.source(path), theme = file + ':' + node.loc.start.line + ':' + node.loc.start.column
      const args = new Map()
      for (const arg of node.arguments) {
        const value = reader.evaluate(arg, scope, options)
        if (value instanceof Map) for (const entry of value) args.set(...entry)
        else reader.issue(path, arg, 'Dynamic theme options')
      }
      const css = args.get('cssVariables')
      const cssVariables = css instanceof Map || css?.value === true || (css === undefined && factory !== 'createTheme')
      const cssVarPrefix = (css instanceof Map ? css.get('cssVarPrefix')?.value : undefined) ?? args.get('cssVarPrefix')?.value ?? 'mui'
      themes.push({ theme, factory, cssVariables, cssVarPrefix })
      project.styling.mui.cssVariables ||= cssVariables
      const colors = new Map()
      const schemes = args.get('colorSchemes')
      if (schemes instanceof Map) for (const [mode, scheme] of schemes) {
        modes.add(mode)
        if (scheme instanceof Map) addPalette(colors, scheme.get('palette'), mode, cssVarPrefix, cssVariables, theme)
      }
      const palette = args.get('palette')
      if (palette instanceof Map) {
        const mode = palette.get('mode')?.value ?? 'light'
        modes.add(mode)
        addPalette(colors, palette, mode, cssVarPrefix, cssVariables, theme)
      }
      tokens.push(...colors.values())
      const typography = args.get('typography')
      if (typography instanceof Map) for (const [name, role] of typography) {
        if (roles.test(name) && role instanceof Map) tokens.push({ category: 'typography', kind: 'recipe', theme,
          name, fields: plain(role), file: role.values().next().value?.file ?? file })
      }
      if (args.has('spacing')) tokens.push({ name: 'spacing', category: 'spacing', kind: 'scale', theme,
        value: plain(args.get('spacing')), proof: cssVariables ? { var: '--' + (cssVarPrefix ? cssVarPrefix + '-' : '') + 'spacing' } : null, file })
    })
  }
  const ramps = [...reader.rampSources.values()]
  for (const ramp of ramps) for (const [shade, value] of Object.entries(ramp.values)) {
    tokens.push({ name: ramp.name + '.' + shade, category: 'color', kind: 'shade', file: ramp.file, ramp: ramp.name, step: shade, value })
  }
  return { themes, ramps, tokens, modes: [...modes] }
}
