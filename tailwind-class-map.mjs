const spacingScale = new Map([
  ['0', '0'], ['0px', '0'], ['1px', 'px'], ['2px', '0.5'], ['4px', '1'], ['6px', '1.5'],
  ['8px', '2'], ['10px', '2.5'], ['12px', '3'], ['14px', '3.5'], ['16px', '4'], ['20px', '5'],
  ['24px', '6'], ['28px', '7'], ['32px', '8'], ['36px', '9'], ['40px', '10'], ['44px', '11'],
  ['48px', '12'], ['56px', '14'], ['64px', '16'], ['80px', '20'], ['96px', '24'],
])
const radiusScale = new Map([['0', 'none'], ['0px', 'none'], ['9999px', 'full']])
const fontSizeScale = new Map([
  ['12px', 'xs'], ['14px', 'sm'], ['16px', 'base'], ['18px', 'lg'], ['20px', 'xl'],
  ['24px', '2xl'], ['30px', '3xl'], ['36px', '4xl'], ['48px', '5xl'],
])
const fontWeightScale = new Map([
  ['100', 'thin'], ['200', 'extralight'], ['300', 'light'], ['400', 'normal'], ['normal', 'normal'],
  ['500', 'medium'], ['600', 'semibold'], ['700', 'bold'], ['bold', 'bold'], ['800', 'extrabold'], ['900', 'black'],
])
const flexDirectionMap = new Map([
  ['row', 'flex-row'], ['column', 'flex-col'], ['row-reverse', 'flex-row-reverse'], ['column-reverse', 'flex-col-reverse'],
])
const flexWrapMap = new Map([['wrap', 'flex-wrap'], ['nowrap', 'flex-nowrap'], ['wrap-reverse', 'flex-wrap-reverse']])
const alignItemsMap = new Map([
  ['flex-start', 'items-start'], ['start', 'items-start'], ['center', 'items-center'],
  ['flex-end', 'items-end'], ['end', 'items-end'], ['stretch', 'items-stretch'], ['baseline', 'items-baseline'],
])
const justifyContentMap = new Map([
  ['flex-start', 'justify-start'], ['start', 'justify-start'], ['center', 'justify-center'],
  ['flex-end', 'justify-end'], ['end', 'justify-end'], ['space-between', 'justify-between'],
  ['space-around', 'justify-around'], ['space-evenly', 'justify-evenly'], ['stretch', 'justify-stretch'], ['normal', 'justify-normal'],
])
const justifyItemsMap = new Map([
  ['start', 'justify-items-start'], ['center', 'justify-items-center'], ['end', 'justify-items-end'],
  ['stretch', 'justify-items-stretch'], ['normal', 'justify-items-normal'],
])
const alignContentMap = new Map([
  ['normal', 'content-normal'], ['start', 'content-start'], ['flex-start', 'content-start'],
  ['center', 'content-center'], ['end', 'content-end'], ['flex-end', 'content-end'],
  ['space-between', 'content-between'], ['space-around', 'content-around'],
  ['space-evenly', 'content-evenly'], ['stretch', 'content-stretch'],
])
const borderWidthScale = new Map([['0', '0'], ['0px', '0'], ['1px', ''], ['2px', '2'], ['4px', '4'], ['8px', '8']])

function cleanValue(raw) {
  return String(raw ?? '').trim().replace(/\s+/g, '_')
}

function cleanEffectShadow(raw) {
  return String(raw ?? '').trim()
    .replace(/,\s+/g, ',')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+/g, '_')
}

function spacingToken(prefix, value, spacingVar) {
  if (spacingVar) return `${prefix}-[var(${spacingVar})]`
  const key = String(value).trim().toLowerCase()
  const scaled = spacingScale.get(key)
  return scaled !== undefined ? `${prefix}-${scaled}` : `${prefix}-[${cleanValue(value)}]`
}

function colorTokenValue(prefix, value, colorVar) {
  if (colorVar) return `${prefix}-[var(${colorVar})]`
  const hex = rgbToHex(value) ?? cleanValue(value)
  return `${prefix}-[${hex}]`
}

function rgbToHex(value) {
  const match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(String(value).trim())
  if (!match) return null
  const [r, g, b] = match.slice(1, 4).map(Number)
  const alpha = match[4] !== undefined ? Number(match[4]) : 1
  const hex = '#' + [r, g, b].map(n => Math.max(0, Math.min(255, n)).toString(16).padStart(2, '0')).join('')
  if (alpha >= 1) return hex
  const alphaHex = Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, '0')
  return hex + alphaHex
}

const radiusPrefix = {
  'border-radius': 'rounded',
  'border-top-left-radius': 'rounded-tl',
  'border-top-right-radius': 'rounded-tr',
  'border-bottom-right-radius': 'rounded-br',
  'border-bottom-left-radius': 'rounded-bl',
}
const paddingPrefix = {
  padding: 'p', 'padding-top': 'pt', 'padding-right': 'pr', 'padding-bottom': 'pb', 'padding-left': 'pl',
}
const borderWidthPrefix = {
  'border-width': 'border', 'border-top-width': 'border-t', 'border-right-width': 'border-r',
  'border-bottom-width': 'border-b', 'border-left-width': 'border-l',
}
const borderColorPrefix = {
  'border-color': 'border', 'border-top-color': 'border-t', 'border-right-color': 'border-r',
  'border-bottom-color': 'border-b', 'border-left-color': 'border-l',
}

// The bg namespace also includes images, position, size, and repeat utilities.
const palette = '(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950)'
const arbitraryColor = String.raw`\[(?:#[\da-f]{3,8}|(?:rgba?|hsla?|hwb|oklab|oklch|lab|lch|color|color-mix)\(.+\)|color:.+)\]`
const backgroundColorUtility = new RegExp(`^bg-(?:white|black|transparent|current|inherit|${palette}|${arbitraryColor})(?:/(?:\\d+|\\[.+\\]))?$`, 'i')

function shadowGeometry(token) {
  if (/^shadow(?:-(?:2xs|xs|sm|md|lg|xl|2xl|none))?$/.test(token)) return true
  const arbitrary = /^shadow-\[(.+)\]$/.exec(token)?.[1]
  if (!arbitrary || arbitrary.startsWith('color:')) return false
  let depth = 0
  const terms = ['']
  for (const character of arbitrary) {
    if (character === '(') depth++
    if (character === ')') depth--
    if (depth === 0 && (character === '_' || character === ',')) terms.push('')
    else terms[terms.length - 1] += character
  }
  const length = /^(?:[+-]?(?:\d+(?:\.\d+)?|\.\d+)[a-z]+|[+-]?0|(?:calc|min|max|clamp)\(.+\))$/i
  return terms.filter(term => length.test(term)).length >= 2
}

export function tailwindUpdateForEdit(edit) {
  const prop = edit?.property
  const val = String(edit?.effectSourceValue ?? edit?.requested ?? '').trim()
  const colorVar = edit?.colorToken?.name
  const spacingVar = edit?.spacingToken?.name
  if (!prop || !val || edit.pendingColor) return null

  if (prop === 'flex-direction') {
    const cls = flexDirectionMap.get(val.toLowerCase())
    return cls ? { add: cls, remove: /^flex-(row|col|row-reverse|col-reverse)$/ } : null
  }
  if (prop === 'flex-wrap') {
    const cls = flexWrapMap.get(val.toLowerCase())
    return cls ? { add: cls, remove: /^flex-(wrap|nowrap|wrap-reverse)$/ } : null
  }
  if (prop === 'align-items') {
    const cls = alignItemsMap.get(val.toLowerCase())
    return cls ? { add: cls, remove: /^items-(start|center|end|stretch|baseline)$/ } : null
  }
  if (prop === 'justify-content') {
    const cls = justifyContentMap.get(val.toLowerCase())
    return cls ? { add: cls, remove: /^justify-(start|center|end|between|around|evenly|stretch|normal)$/ } : null
  }
  if (prop === 'gap' || prop === 'row-gap' || prop === 'column-gap') {
    const prefix = prop === 'gap' ? 'gap' : prop === 'row-gap' ? 'gap-y' : 'gap-x'
    const pattern = prop === 'gap' ? /^gap-(?!x-|y-).+/ : new RegExp(`^${prefix}-.+`)
    return { add: spacingToken(prefix, val, spacingVar), remove: pattern }
  }
  if (Object.hasOwn(paddingPrefix, prop)) {
    const prefix = paddingPrefix[prop]
    return { add: spacingToken(prefix, val, spacingVar), remove: new RegExp(`^${prefix}-.+`) }
  }
  if (Object.hasOwn(radiusPrefix, prop)) {
    const prefix = radiusPrefix[prop]
    const scaled = radiusScale.get(val.toLowerCase())
    const add = scaled !== undefined ? `${prefix}-${scaled}` : `${prefix}-[${cleanValue(val)}]`
    const remove = prefix === 'rounded'
      ? /^rounded(?:-(?:none|xs|sm|md|lg|xl|2xl|3xl|full|\[.+\]))?$/
      : new RegExp(`^${prefix}(?:-(?:none|xs|sm|md|lg|xl|2xl|3xl|full|\\[.+\\]))?$`)
    return { add, remove }
  }
  if (prop === 'opacity') {
    const num = Number(val)
    if (!Number.isFinite(num) || num < 0 || num > 1) return null
    const pct = Math.round(num * 100)
    const add = num === pct / 100 && pct % 5 === 0 ? `opacity-${pct}` : `opacity-[${num}]`
    return { add, remove: /^opacity-(?:\d+|\[.+\])$/ }
  }
  if (prop === 'background-color') {
    return {
      add: colorVar ? `bg-[color:var(${colorVar})]` : colorTokenValue('bg', val),
      remove: backgroundColorUtility,
    }
  }
  if (Object.hasOwn(borderWidthPrefix, prop)) {
    const prefix = borderWidthPrefix[prop]
    const scaled = borderWidthScale.get(val.toLowerCase())
    const add = scaled === '' ? prefix : scaled !== undefined ? `${prefix}-${scaled}` : `${prefix}-[${cleanValue(val)}]`
    return { add, remove: new RegExp(`^${prefix}(?:-(?:0|2|4|8|\\[\\d+.*\\]))?$`) }
  }
  if (Object.hasOwn(borderColorPrefix, prop)) {
    const prefix = borderColorPrefix[prop]
    return {
      add: colorTokenValue(prefix, val, colorVar),
      remove: new RegExp(`^${prefix}-(?!(?:0|2|4|8|solid|dashed|dotted|double|hidden|none|collapse|separate|spacing|t|r|b|l|x|y|s|e)(?:-|$)).+`),
    }
  }
  if (prop === 'font-size') {
    const scaled = fontSizeScale.get(val.toLowerCase())
    return {
      add: scaled ? `text-${scaled}` : `text-[${cleanValue(val)}]`,
      remove: /^text-(?:xs|sm|base|lg|xl|[2-9]xl|\[\d+.*\])$/,
    }
  }
  if (prop === 'font-weight') {
    const scaled = fontWeightScale.get(val.toLowerCase())
    return {
      add: scaled ? `font-${scaled}` : `font-[${cleanValue(val)}]`,
      remove: /^font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black|\[\d+\])$/,
    }
  }
  if (prop === 'color') {
    return {
      add: colorTokenValue('text', val, colorVar),
      remove: /^text-(?!(?:xs|sm|base|lg|xl|[2-9]xl|left|center|right|justify|start|end|wrap|nowrap|balance|pretty|ellipsis|clip|\[\d)).+/,
    }
  }
  if (prop === 'line-height') {
    return { add: `leading-[${cleanValue(val)}]`, remove: /^leading-.+/ }
  }
  if (prop === 'letter-spacing') {
    return { add: `tracking-[${cleanValue(val)}]`, remove: /^tracking-.+/ }
  }
  if (prop === 'justify-items') {
    const cls = justifyItemsMap.get(val.toLowerCase())
    return cls ? { add: cls, remove: /^justify-items-(start|center|end|stretch|normal)$/ } : null
  }
  if (prop === 'align-content') {
    const cls = alignContentMap.get(val.toLowerCase())
    return cls ? { add: cls, remove: /^content-(normal|start|center|end|between|around|evenly|stretch)$/ } : null
  }
  if (prop === 'grid-template-columns' || prop === 'grid-template-rows') {
    const prefix = prop === 'grid-template-columns' ? 'grid-cols' : 'grid-rows'
    const uniform = /^repeat\(\s*(\d+)\s*,\s*minmax\(\s*0(?:px)?\s*,\s*1fr\s*\)\s*\)$/i.exec(val)
    const add = uniform && Number(uniform[1]) >= 1 && Number(uniform[1]) <= 12
      ? `${prefix}-${uniform[1]}`
      : `${prefix}-[${cleanEffectShadow(val)}]`
    return { add, remove: new RegExp(`^${prefix}-(?:\\d+|none|subgrid|\\[.+\\])$`) }
  }
  if (prop === 'box-shadow') {
    // Arbitrary shadow colors are independent from shadow geometry.
    const remove = { test: shadowGeometry }
    if (val.toLowerCase() === 'none') return { add: 'shadow-none', remove }
    return { add: `shadow-[${cleanEffectShadow(val)}]`, remove }
  }
  if (prop === 'filter' || prop === 'backdrop-filter') {
    const prefix = prop === 'filter' ? 'blur' : 'backdrop-blur'
    const remove = new RegExp(`^${prefix}(?:-(?:none|xs|sm|md|lg|xl|2xl|3xl|\\[.+\\]))?$`)
    if (val.toLowerCase() === 'none') return { add: `${prefix}-none`, remove }
    const blur = /^blur\(\s*([^()\s]+)\s*\)$/i.exec(val)
    return blur ? { add: `${prefix}-[${cleanValue(blur[1])}]`, remove } : null
  }
  return null
}

export function applyTailwindTokens(classString, updates) {
  let tokens = classString.trim() ? classString.trim().split(/\s+/) : []
  for (const { add, remove } of updates) {
    tokens = tokens.filter(token => token !== add && !remove.test(token))
    tokens.push(add)
  }
  return tokens.join(' ')
}
