export const cornerProperties = ['border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius']
const pixelProperties = new Set(['font-size','line-height','letter-spacing','gap','row-gap','column-gap','width','height','min-width','max-width',
  'min-height','max-height','padding','padding-top','padding-right','padding-bottom','padding-left','border-radius',
  ...cornerProperties,
  'border-width','border-top-width','border-right-width','border-bottom-width','border-left-width'])
const keywords = {
  'flex-direction': ['row','column','row-reverse','column-reverse'],
  'flex-wrap': ['nowrap','wrap','wrap-reverse'],
  'justify-content': ['normal','start','center','end','space-between','space-around','space-evenly','stretch','flex-start','flex-end'],
  'align-content': ['normal','start','center','end','space-between','space-around','space-evenly','stretch','flex-start','flex-end',
    'baseline','last baseline', ...['safe', 'unsafe'].flatMap(prefix =>
      ['start', 'center', 'end', 'flex-start', 'flex-end'].map(position => prefix + ' ' + position))],
  'align-items': ['normal','start','center','end','stretch','baseline','flex-start','flex-end'],
  'justify-items': ['normal','start','center','end','stretch'],
  'text-align': ['start','center','end','left','right','justify'],
}
// Chromium's serialized solid colors, including values used when detaching a token.
const modernColor = /^(?:oklch|oklab|lch|lab|color)\((?:[a-z][a-z0-9-]* )?[-\d.%e+ /]+\)$/i
export const colors = new Set(['color','background-color','border-color'])
export const physicalBorderStyle = /^border-(top|right|bottom|left)-style$/
export const gridTrackProperties = ['grid-template-columns', 'grid-template-rows']
export const gridLayoutProperties = [...gridTrackProperties, 'gap', 'row-gap', 'column-gap',
  'justify-items', 'align-items', 'justify-content', 'align-content']
const gridNumber = '(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:e[+-]?\\d+)?'
const gridLength = new RegExp('^(-?' + gridNumber + ')(?:%|px|cm|mm|q|in|pc|pt|cap|ch|em|ex|ic|lh|' +
  'r(?:cap|ch|em|ex|ic|lh)|(?:[sld]?v|cq)(?:w|h|i|b|min|max))$')
const finiteLength = term => Number.isFinite(Number(gridLength.exec(term)?.[1]))
const gridRepeat = new RegExp('^repeat\\((?:[1-9]|1\\d|2[0-4]), (' +
  '(' + gridNumber + ')fr|minmax\\((.+), (' + gridNumber + ')fr\\))\\)$')

function validGridMinimum(minimum) {
  if (['auto', 'min-content', 'max-content', '0'].includes(minimum) || (!minimum.startsWith('-') && finiteLength(minimum))) return true
  // Accept sums and differences of lengths and percentages. A verified inner
  // function has the same dimension and can be checked as a length in its parent.
  let reduced = minimum
  for (;;) {
    const next = reduced.replace(/\b(calc|min|max|clamp)\(([^()]*)\)/g, (call, fn, body) => {
      const args = body.split(', ')
      const count = fn === 'calc' ? 1 : fn === 'clamp' ? 3 : args.length
      return args.length === count && args.every(part => part.split(/ [+-] /).every(finiteLength)) ? '0px' : call
    })
    if (next === '0px') return true
    if (next === reduced) return false
    reduced = next
  }
}

export function gridTrackPrimitive(value) {
  if (typeof value !== 'string' || value.length > 100) return null
  const match = gridRepeat.exec(value)
  if (!match) return null
  const [, primitive, bareFactor, minimum, innerFactor] = match
  const factor = Number(bareFactor ?? innerFactor)
  return factor > 0 && Number.isFinite(factor) && (!minimum || validGridMinimum(minimum)) ? primitive : null
}

export const effectProperties = ['box-shadow', 'filter', 'backdrop-filter']
const effectSpace = '[ \\t\\n\\r\\f]'
const effectNumber = '[+-]?' + gridNumber
const effectLength = '(' + effectNumber + ')px'
const blurValue = new RegExp('^blur\\(' + effectSpace + '*' + effectLength + effectSpace + '*\\)$', 'i')
const shadowPaint = '(?:#[a-f0-9]{3,8}|rgba?\\([^()]+\\))'
const rgbSeparator = effectSpace + '*,' + effectSpace + '*'
const rgbChannel = '(' + effectNumber + ')'
const rgbPaint = new RegExp('^rgb(a?)\\(' + effectSpace + '*' + [rgbChannel, rgbChannel, rgbChannel].join(rgbSeparator) +
  '(?:' + rgbSeparator + rgbChannel + ')?' + effectSpace + '*\\)$', 'i')
const shadowLayer = new RegExp('^(?:(inset)' + effectSpace + '+)?' +
  [effectLength, effectLength, effectLength, effectLength, '(' + shadowPaint + ')'].join(effectSpace + '+') + '$', 'i')
const trimEffect = value => value.replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, '')
const inRange = (value, min, max) => Number.isFinite(value) && value >= min && value <= max

function shadowColor(value) {
  if (value.startsWith('#')) {
    const digits = value.slice(1)
    if (![3, 4, 6, 8].includes(digits.length)) return null
    const hex = digits.length < 5 ? [...digits].map(digit => digit + digit).join('') : digits
    const channels = hex.match(/../g).map(digits => parseInt(digits, 16))
    return [...channels.slice(0, 3), (channels[3] ?? 255) / 255]
  }
  const match = rgbPaint.exec(value)
  if (!match || (match[1] && match[5] === undefined)) return null
  const channels = match.slice(2, 5).map(Number)
  const alpha = Number(match[5] ?? 1)
  return channels.every(channel => inRange(channel, 0, 255)) && inRange(alpha, 0, 1) ? [...channels, alpha] : null
}

function parseEffect(property, value) {
  if (typeof value !== 'string' || value.length > (property === 'box-shadow' ? 768 : 100)) return null
  value = trimEffect(value)
  if (value.toLowerCase() === 'none') return []
  if (property !== 'box-shadow') {
    const radius = Number(blurValue.exec(value)?.[1])
    return inRange(radius, 0, 200) ? [{ lengths: [radius] }] : null
  }
  const layers = value.split(/,(?![^()]*\))/)
  if (layers.length > 8) return null
  const rows = []
  for (const layer of layers) {
    const match = shadowLayer.exec(trimEffect(layer))
    if (!match) return null
    const lengths = match.slice(2, 6).map(Number)
    const [x, y, blur, spread] = lengths
    const color = shadowColor(match[6])
    if (!color || ![x, y, spread].every(length => inRange(length, -200, 200)) || !inRange(blur, 0, 200)) return null
    rows.push({ inset: Boolean(match[1]), lengths, color })
  }
  return rows
}

function effectLayerAgrees(row, actual) {
  return row.inset === actual.inset && row.lengths.every((length, axis) =>
    Math.abs(length - actual.lengths[axis]) <= 0.000005 * Math.max(1, Math.abs(length))) &&
    (!row.color || row.color.every((channel, index) => {
      const scale = index === 3 ? 255 : 1
      return Math.round(channel * scale) === Math.round(actual.color[index] * scale)
    }))
}

export function validValue(property, value) {
  if (effectProperties.includes(property)) return Boolean(parseEffect(property, value))
  if (typeof value !== 'string' || value.length > (property === 'font-family' ? 512 : 100)) return false
  if (property === 'width' && ['100%', 'fit-content'].includes(value)) return true
  if (['min-width', 'min-height'].includes(property) && value === 'auto') return true
  if (['max-width', 'max-height'].includes(property) && value === 'none') return true
  if (gridTrackProperties.includes(property)) return Boolean(gridTrackPrimitive(value))
  if (property === 'gap' && value.includes(' ')) {
    const parts = value.split(' ')
    return parts.length === 2 && parts.every(part => validValue('row-gap', part))
  }
  if (pixelProperties.has(property)) {
    if (!/^-?\d+(\.\d+)?px$/.test(value)) return false
    const number = Number.parseFloat(value)
    return number >= (property === 'letter-spacing' ? -20 : 0) && number <= 2000
  }
  if (property === 'font-family') return validTextStyleValue(property, value)
  if (property === 'font-weight') return /^(normal|bold|[1-9]00)$/.test(value)
  if (property === 'opacity') return /^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$/.test(value)
  if (physicalBorderStyle.test(property)) return ['solid', 'none'].includes(value)
  const solidPaint = colors.has(property) || ['fill', 'stroke', 'outline-color'].includes(property) ||
    /^border-(top|right|bottom|left)-color$/.test(property)
  if (solidPaint && modernColor.test(value)) return true
  if (solidPaint) return /^(#[0-9a-f]{3,8}|rgba?\([\d.,% /]+\)|[a-z]{3,20})$/i.test(value)
  return Object.hasOwn(keywords, property) && keywords[property].includes(value)
}
export function sameEffectValue(property, left, right) {
  const a = parseEffect(property, left)
  const b = parseEffect(property, right)
  return Boolean(a && b && a.length === b.length && a.every((row, index) => effectLayerAgrees(row, b[index])))
}

export function validEffectRecord(record) {
  const { property, effectsSource } = record
  if (!effectProperties.includes(property) || !templateFingerprint(effectsSource) || !parseEffect(property, record.before) ||
      (record.effectAppliedBaseline !== undefined && !parseEffect(property, record.effectAppliedBaseline))) return false
  if (record.effectInteraction !== undefined && (typeof record.effectInteraction !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(record.effectInteraction))) return false
  const requested = parseEffect(property, record.requested)
  const observed = parseEffect(property, record.observed)
  if (!requested || !observed || requested.length !== observed.length ||
      !requested.every((row, index) => effectLayerAgrees(row, observed[index]))) return false
  if (record.effectSourceValue === undefined) return true
  const source = parseEffect(property, record.effectSourceValue)
  if (!source) return false
  // Promotion can include hidden layers in stack order. Visible layers must
  // still agree with the preview the browser accepted.
  let next = 0
  for (const row of source) {
    if (next < requested.length && effectLayerAgrees(requested[next], row)) next++
  }
  return next === requested.length
}
export function validTargetKey(key) {
  return key == null || (typeof key === 'string' && key.length <= 120 && key.trim().length > 0)
}
export function validTextStyleValue(property, value) {
  if (typeof value !== 'string' || !value || value.length > (property === 'font-family' ? 512 : 100)) return false
  if (property === 'font-family') {
    // CSSOM family lists contain names and quoted names, not CSS functions.
    const family = /(?:"[^"\r\n\\{};]+"|'[^'\r\n\\{};]+'|[\p{L}\p{N}_-]+(?: +[\p{L}\p{N}_-]+)*)/u
    return new RegExp('^' + family.source + '(?: *, *' + family.source + ')*$', 'u').test(value)
  }
  if (property === 'font-weight') return /^\d+(?:\.\d+)?$/.test(value) && Number(value) >= 1 && Number(value) <= 1000
  if (property === 'line-height' || property === 'letter-spacing') {
    if (value === 'normal') return true
  }
  return /^-?\d+(?:\.\d+)?px$/.test(value) && (property === 'letter-spacing' || !value.startsWith('-'))
}
export function validRoute(route) {
  return typeof route === 'string' && route.startsWith('/') && route.length <= 2048
}
export const templateFingerprint = value => typeof value === 'string' && /^(?:v2:)?[a-f0-9]{64}$/.test(value)
export const targetFingerprint = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
export function validScopedTarget(target) {
  const { anchor, id, key, tag, textFingerprint, regionFingerprint, classFingerprint } = target
  if (anchor === undefined) return true
  return !id && !key && anchor && ['id', 'key', 'main', 'landmark', 'section'].includes(anchor.kind) &&
    (anchor.kind !== 'main' || anchor.value === 'main') &&
    (anchor.kind !== 'section' || (anchor.value === 'section' && /^(h[1-6]|p)$/.test(tag))) &&
    (anchor.kind !== 'landmark' || ['navigation', 'complementary'].includes(anchor.value)) &&
    typeof anchor.value === 'string' && anchor.value.length > 0 && validTargetKey(anchor.value) &&
    typeof anchor.path === 'string' && /^[a-z][a-z0-9-]{0,39}(>[a-z][a-z0-9-]{0,39}){0,7}$/.test(anchor.path) &&
    anchor.path.split('>').at(-1) === tag &&
    [textFingerprint, regionFingerprint, classFingerprint].every(targetFingerprint)
}
export function validSourceLocation(value) {
  return value === undefined || (typeof value === 'string' && value.length <= 260 &&
    !value.includes('..') && /^[^:\s][^:]*\.[jt]sx:\d+(?::\d+)?$/.test(value))
}
export function validSourceColumnBase(value) {
  return value === undefined || value === 0 || value === 1
}
export function validExpectedTag(value) {
  return value === undefined || (typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9._-]{0,60}$/.test(value))
}
// React 19 locator metadata. Paths are relative to the bound working copy. Several matching call sites are
// recorded as candidates without a sourceLocation; a unique match requires the matching sourceLocation.
const relativeSourceLocation = value => typeof value === 'string' && value.length <= 260 &&
  /^(?![/\\]|[a-zA-Z]:)(?!.*\.\.)[^:\s][^:]*\.[jt]sx:\d+:\d+$/.test(value)
const sourceLocatorModes = new Set(['jsxdev-literal', 'source-map', 'props-only'])
const sourceLocatorKeys = new Set(['provider', 'mode', 'hop', 'ambiguous', 'candidates', 'candidateCount', 'repeatedCount', 'inMap'])
export function validSourceLocator(value, target = {}) {
  if (value === undefined) return true
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !sourceLocatorKeys.has(key)) ||
      value.provider !== 'react19-stack' || !sourceLocatorModes.has(value.mode) ||
      (value.hop !== undefined && !(Number.isSafeInteger(value.hop) && value.hop >= 0 && value.hop <= 16)) ||
      (value.repeatedCount !== undefined && !(Number.isSafeInteger(value.repeatedCount) && value.repeatedCount >= 1 && value.repeatedCount <= 100_000)) ||
      (value.inMap !== undefined && value.inMap !== true)) return false
  if (value.ambiguous === undefined) {
    return value.candidates === undefined && value.candidateCount === undefined && relativeSourceLocation(target.sourceLocation)
  }
  return value.ambiguous === true && target.sourceLocation === undefined && Array.isArray(value.candidates) &&
    value.candidates.length >= 2 && value.candidates.length <= 8 && value.candidates.every(relativeSourceLocation) &&
    new Set(value.candidates).size === value.candidates.length &&
    Number.isSafeInteger(value.candidateCount) && value.candidateCount >= value.candidates.length && value.candidateCount <= 10_000
}
export function journalTarget({ tag, id, slot, key, anchor, textFingerprint, regionFingerprint, classFingerprint, contextFingerprint, sourceLocation, sourceColumnBase, expectedTag, sourceLocator }) {
  return { tag, id, slot, key, ...(anchor ? { anchor: { kind: anchor.kind, value: anchor.value, path: anchor.path } } : {}),
    textFingerprint, regionFingerprint, classFingerprint, contextFingerprint,
    ...(sourceLocation ? { sourceLocation } : {}),
    ...(sourceColumnBase === 0 || sourceColumnBase === 1 ? { sourceColumnBase } : {}),
    ...(expectedTag ? { expectedTag } : {}),
    ...(sourceLocator ? { sourceLocator: { ...sourceLocator, ...(sourceLocator.candidates ? { candidates: [...sourceLocator.candidates] } : {}) } } : {}) }
}
export function declaresVariable(css, name) {
  return new RegExp('(?:^|[;{])\\s*' + name + '\\s*:').test(css)
}

export const variableName = /^--[a-zA-Z_][a-zA-Z0-9_-]{0,79}$/
export const textStyleProperties = ['font-family', 'font-weight', 'font-size', 'line-height', 'letter-spacing']
