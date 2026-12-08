const fields = ['font-family', 'font-weight', 'font-size', 'line-height', 'letter-spacing']
const ref = value => /^var\(\s*(--[\w-]+)\s*\)$/.exec(value)?.[1]

function selectorMode(selector) {
  if ([':root', 'html', ':where(:root)'].includes(selector)) return 'light'
  return /^(?:html|:root)?\.(dark|light)$/.exec(selector)?.[1] ??
    /^(?:html|:root)?\[data-theme\s*=\s*["']?([\w-]+)["']?\]$/.exec(selector)?.[1]
}

export function cssVariables(project) {
  const variables = new Map()
  function walk(blocks, file, inherited) {
    for (const { prelude, declarations, children } of blocks) {
      if (/^@layer\b/.test(prelude)) { walk(children, file, inherited); continue }
      const theme = /^@theme(?:\s+[\w-]+)*$/.test(prelude)
      const variant = inherited && /^@variant (light|dark)$/.exec(prelude)
      const modes = theme ? ['light'] : variant ? [variant[1]] : prelude.split(',').map(s => selectorMode(s.trim())).filter(Boolean)
      if (!modes.length) continue
      for (const mode of modes) for (const { name, value } of declarations) {
        if (!/^--[\w-]+$/.test(name)) continue
        if (!variables.has(name)) variables.set(name, new Map())
        variables.get(name).set(mode, { value, file, inline: theme && /\binline\b/.test(prelude) })
      }
      walk(children, file, true)
    }
  }
  for (const path of project.files) walk(project.sheet(path).blocks, project.source(path), false)
  return variables
}

export function variableValues(variables, name) {
  const modes = new Set(variables.get(name)?.keys())
  function valueFor(key, mode, seen) {
    const variants = variables.get(key)
    const value = (variants?.get(mode) ?? variants?.get('light'))?.value
    const target = ref(value)
    if (!target || seen.has(target) || !variables.has(target)) return value
    seen.add(target)
    for (const other of variables.get(target).keys()) modes.add(other)
    return valueFor(target, mode, seen) ?? value
  }
  const values = Object.create(null)
  for (const mode of modes) values[mode] = valueFor(name, mode, new Set([name]))
  return values
}

export function cssTokens(variables) {
  const tokens = [], styles = new Map()
  for (const [name, variants] of variables) {
    const decl = variants.get('light') ?? variants.values().next().value
    const aliasOf = ref(decl.value)
    const modeAliases = Object.create(null)
    for (const [mode, entry] of variants) {
      const target = ref(entry.value)
      if (target) modeAliases[mode] = target
    }
    const proofVar = decl.inline ? aliasOf : name
    const base = { name, file: decl.file, values: variableValues(variables, name),
      ...(aliasOf && { aliasOf }), ...(Object.keys(modeAliases).length && { modeAliases }),
      proof: proofVar ? { var: proofVar } : null }
    if (name.startsWith('--color-')) {
      if (base.proof && aliasOf) base.proof.alias = name
      tokens.push({ ...base, category: 'color', kind: 'color' })
    } else if (/^--(?:space|spacing)(?:-|$)|-(?:gap|inset|padding|margin|gutter)(?:-(?:start|end|x|y))?$/.test(name)) {
      tokens.push({ ...base, category: 'spacing', kind: name === '--spacing' ? 'scale' : 'spacing' })
    } else if (name.startsWith('--text-')) {
      const field = fields.find(key => name.endsWith('-' + key))
      if (field && !name.slice(2).includes('--')) {
        const prefix = name.slice(0, -(field.length + 1))
        if (!styles.has(prefix)) styles.set(prefix, new Map())
        styles.get(prefix).set(field, base)
      } else if (!name.slice(2).includes('--')) {
        const companions = {}
        for (const prop of ['line-height', 'letter-spacing', 'font-weight']) {
          const key = name + '--' + prop
          if (variables.has(key)) companions[prop] = variableValues(variables, key)
        }
        tokens.push({ ...base, category: 'typography', kind: 'size', companions })
      }
    } else if (/^--font-(?!size-|weight-|style-|stretch-|feature-|variation-)/.test(name)) {
      tokens.push({ ...base, category: 'typography', kind: 'family' })
    }
  }
  for (const [name, parts] of styles) {
    if (parts.size !== fields.length) continue
    const first = parts.get(fields[0])
    tokens.push({ name, category: 'typography', kind: 'recipe', file: first.file,
      fields: Object.fromEntries(parts), proof: null })
  }
  return tokens
}
