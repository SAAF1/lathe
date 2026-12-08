// Follow static local exports while preserving the import-site IDs used by saved verdicts.
import { readFileSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { parse } from '@babel/parser'
import { componentContracts, createComponentTypeResolver } from '../../component-catalog.mjs'
import { typeModule } from '../../component-types.mjs'
import { importResolver } from './component-imports.mjs'

function publicShape(roots, renderRoots) {
  const shapes = new Set()
  function add(tag, open = false) {
    if (['input', 'select', 'textarea'].includes(tag)) shapes.add('Inputs & Forms')
    else if (tag === 'button') shapes.add('Actions')
    else if (tag?.endsWith('Portal') || open) shapes.add('Overlays & Containers')
    else shapes.add(null)
  }
  for (const el of roots) add(el.name.name ?? el.name.property?.name, el.attributes.some(a => a.name?.name === 'open'))
  for (const root of renderRoots) add(root.tag)
  return shapes.size === 1 ? [...shapes][0] : null
}

export function componentDefinitions(appRoot) {
  const root = resolve(appRoot), modules = new Map()
  const resolveImport = importResolver(root), resolveType = createComponentTypeResolver(root)
  function load(file) {
    if (modules.has(file)) return modules.get(file)
    const path = resolve(root, file)
    const info = { exports: new Map(), imports: new Map(), stars: [], shapes: new Map(), axes: new Map() }
    modules.set(file, info)
    if (!/\.[cm]?[jt]sx?$/.test(path) || statSync(path, { throwIfNoEntry: false })?.size > 1024 * 1024) return info
    try {
      const ast = parse(readFileSync(path, 'utf8'), { sourceType: 'unambiguous', plugins: ['jsx', 'typescript', 'decorators-legacy'] })
      const mod = typeModule(ast, file)
      info.exports = mod.exports
      info.imports = mod.imports
      for (const stmt of ast.program.body) {
        if (stmt.type === 'ExportAllDeclaration' && stmt.exportKind !== 'type') info.stars.push(stmt.source.value)
        if (stmt.type === 'ExportDefaultDeclaration' && stmt.declaration.name) {
          info.exports.set('default', { name: stmt.declaration.name })
        }
      }
      const publicNames = new Set([...info.exports.values()].filter(e => !e.from).map(e => e.name))
      const contracts = componentContracts(ast, file, undefined, resolveType, (name, roots, rendered) => {
        if (publicNames.has(name)) info.shapes.set(name, publicShape(roots, rendered))
      })
      for (const c of contracts) if (c.options) info.axes.set(c.name, c.options)
    } catch (error) {
      if (error.code !== 'BABEL_PARSER_SYNTAX_ERROR' && error.code !== 'ENOENT') throw error
    }
    return info
  }
  function definition(file, symbol, seen) {
    const key = JSON.stringify([file, symbol])
    if (seen.has(key)) return
    const next = new Set(seen).add(key), mod = load(file)
    function follow(spec, name) {
      const origin = resolveImport(resolve(root, dirname(file)), spec)
      if (origin && origin.source !== origin.sourceGroup) return definition(origin.source, name, next)
    }
    const binding = mod.exports.get(symbol)
    if (binding) {
      const link = binding.from ? binding : mod.imports.get(binding.name)
      if (link) return follow(link.from, link.name)
      return { source: file, name: binding.name, shapes: mod.shapes, axes: mod.axes }
    }
    if (symbol === 'default') return
    const targets = mod.stars.map(spec => follow(spec, symbol)).filter(Boolean)
    if (targets.length && targets.every(t => t.source === targets[0].source && t.name === targets[0].name)) return targets[0]
  }
  return row => definition(row.source, row.exportName ?? row.name, new Set())
}
