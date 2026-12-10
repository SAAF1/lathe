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
      // `@variant dark { ... }` may sit in a root rule, in @layer, or at the top level of the stylesheet.
      const variant = /^@variant\s+(light|dark)$/.exec(prelude)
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

// Tailwind's `--alpha(color / 50%)` or `--alpha(color / 0.5)` compiles to this color-mix; browsers understand the result directly.
function alphaToColorMix(value) {
  let out = '', index = 0
  for (let start; (start = value.indexOf('--alpha(', index)) !== -1;) {
    let depth = 0, end = start + 7
    for (; end < value.length; end++) {
      if (value[end] === '(') depth++
      else if (value[end] === ')' && --depth === 0) break
    }
    const args = /^(.+)\/\s*([\d.]+%?)\s*$/s.exec(value.slice(start + 8, end))
    let pct = null
    if (args) {
      if (args[2].endsWith('%')) pct = args[2]
      else {
        const num = Number(args[2])
        if (Number.isFinite(num) && num >= 0 && num <= 1) pct = Number((num * 100).toFixed(4)) + '%'
      }
    }
    out += value.slice(index, start) + (pct ? `color-mix(in oklab, ${args[1].trim()} ${pct}, transparent)` : value.slice(start, end + 1))
    index = end + 1
  }
  return out + value.slice(index)
}

export function variableValues(variables, name) {
  const modes = new Set(variables.get(name)?.keys())
  function valueFor(key, mode, seen) {
    const variants = variables.get(key)
    const value = (variants?.get(mode) ?? variants?.get('light'))?.value
    const target = ref(value)
    if (!target) return value === undefined ? value : expand(value, mode, seen)
    if (seen.has(target) || !variables.has(target)) return value
    seen.add(target)
    for (const other of variables.get(target).keys()) modes.add(other)
    return valueFor(target, mode, seen) ?? value
  }
  // Static expressions (color-mix, --alpha) resolve when every var() inside them does; otherwise they stay as authored.
  function expand(value, mode, seen) {
    if (!value.includes('var(') && !value.includes('--alpha(')) return value
    let complete = true
    const resolved = alphaToColorMix(value).replace(/var\(\s*(--[\w-]+)\s*\)/g, (match, target) => {
      if (seen.has(target) || !variables.has(target)) { complete = false; return match }
      for (const other of variables.get(target).keys()) modes.add(other)
      const inner = valueFor(target, mode, new Set([...seen, target]))
      if (!inner || inner.includes('var(') || inner.includes('--alpha(')) { complete = false; return match }
      return inner
    })
    return complete && !resolved.includes('var(') ? resolved : value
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
      proof: proofVar ? { var: proofVar } : null, ...(decl.builtin && { builtin: true }) }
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
