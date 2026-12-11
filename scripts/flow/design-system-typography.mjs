// Typography and Spacing panels of a token board: font families, a text-style specimen sheet
// ordered largest to smallest, and a spacing scale of real-size bars. App text goes in textContent.
import { bucketLabels, chip, pixels } from './design-system-cards.mjs'

const ui = window.LocalhostInspector
const familySample = 'Aa Bb Cc 0123456789'
const styleSample = 'The quick brown fox jumps over the lazy dog.'
const scaleNames = /^(\d*x[sl]|sm|md|lg)$/i

const words = text => text.replace(/([a-z]{2,})(\d)/gi, '$1 $2').split(/[-_.\s]+/).filter(Boolean)
const title = list => list.map(word => word[0].toUpperCase() + word.slice(1)).join(' ')
const firstFont = stack => String(stack).split(',')[0].trim().replace(/^['"]|['"]$/g, '')
const round = value => String(Math.round(value * 10) / 10)

// "--text-page-title" reads as "Page Title", "--text-2xs" as "2XS", MUI "body1" as "Body 1".
export function styleName(name) {
  const base = name.replace(/^--/, '').replace(/^(text|font-size|fontSize)(?:[-.]|$)/, '')
  if (!base) return name
  return scaleNames.test(base) ? base.toUpperCase() : title(words(base))
}

function familyStack(item) {
  const value = item.values?.light ?? item.value ?? Object.values(item.values ?? {})[0] ?? ''
  return Array.isArray(value) ? value.join(', ') : String(value)
}

const asSize = value => typeof value === 'number' ? value + 'px' : value == null ? '' : String(value)

// A text style's CSS fields from a CSS recipe, a Tailwind/CSS size with companions, or an MUI variant.
export function textStyle(item) {
  if (item.kind === 'recipe') {
    const fields = item.fields ?? {}
    const field = (css, mui) => fields[css]?.values?.light ?? fields[mui] ?? ''
    return { family: String(field('font-family', 'fontFamily')), size: asSize(field('font-size', 'fontSize')),
      weight: String(field('font-weight', 'fontWeight')), lineHeight: String(field('line-height', 'lineHeight')),
      letterSpacing: String(field('letter-spacing', 'letterSpacing')) }
  }
  const raw = item.values?.light ?? item.value
  const [size, extra] = Array.isArray(raw) ? raw : [raw]
  const options = typeof extra === 'string' ? { lineHeight: extra } : extra ?? {}
  const companion = name => item.companions?.[name]?.light ?? ''
  return { family: '', size: asSize(size), weight: String(companion('font-weight') || (options.fontWeight ?? '')),
    lineHeight: String(companion('line-height') || (options.lineHeight ?? '')),
    letterSpacing: String(companion('letter-spacing') || (options.letterSpacing ?? '')) }
}

// Line height in pixels for px/rem, unitless multipliers and simple calc(a / b) ratios.
function lineHeightPixels(value, size) {
  const direct = pixels(value)
  if (direct !== null) return direct
  const ratio = /^calc\(\s*([\d.]+)\s*\/\s*([\d.]+)\s*\)$/.exec(value)
  const factor = ratio ? Number(ratio[1]) / Number(ratio[2]) : /^[\d.]+$/.test(value) ? Number(value) : null
  return factor !== null && size !== null ? factor * size : null
}

export function styleMeta(style) {
  const size = pixels(style.size)
  const line = lineHeightPixels(style.lineHeight, size)
  const parts = [[size === null ? style.size : round(size) + 'px', line === null ? style.lineHeight : round(line) + 'px'].filter(Boolean).join(' / ')]
  if (style.weight) parts.push(style.weight)
  if (style.letterSpacing && !/^(0|0em|0px|normal)$/.test(style.letterSpacing)) parts.push(style.letterSpacing)
  return parts.filter(Boolean).join(' · ')
}

function flags(item) {
  const list = []
  if (item.verdictSource === 'item') list.push(chip(bucketLabels[item.bucket], 'ds-bucket-' + item.bucket))
  if (item.isNew) list.push(chip('New', 'ds-new'))
  return list
}

function tokenButton(item, ctx, className, label) {
  const button = ui.element('button', className)
  button.type = 'button'
  button.dataset.itemId = item.id
  button.title = item.name
  if (ctx.selectedId === item.id) button.dataset.selected = ''
  button.setAttribute('aria-label', 'Open feedback for ' + item.name + ' ' + label)
  button.onclick = () => ctx.onSelect({ type: 'item', id: item.id })
  return button
}

function panel(className, heading, count) {
  const element = ui.element('article', 'ds-type-panel ' + className)
  const head = ui.element('div', 'ds-panel-head')
  head.append(ui.element('h3', 'ds-category-title', heading), ui.element('span', 'ds-color-count', String(count)))
  element.append(head)
  return element
}

function familiesPanel(families, styles, ctx) {
  const element = panel('ds-families', 'Font families', families.length)
  const grid = ui.element('div', 'ds-family-grid')
  for (const item of families) {
    const stack = familyStack(item)
    const alias = /^var\(/.test(stack)
    const name = alias ? styleName(item.name.replace(/^--font-/, '')) : firstFont(stack)
    const weights = [...new Set(styles.filter(style => firstFont(style.style.family) === firstFont(stack) && style.style.weight)
      .map(style => style.style.weight))].sort((a, b) => Number(a) - Number(b))
    const meta = [item.name.replace(/^--/, ''), weights.length ? 'Weights ' + weights.join(' · ') : alias ? stack : ''].filter(Boolean).join(' · ')
    const tile = tokenButton(item, ctx, 'ds-family', stack)
    const sample = ui.element('span', 'ds-family-sample', familySample)
    if (!alias) sample.style.fontFamily = stack
    const text = ui.element('span', 'ds-family-text')
    text.append(ui.element('span', 'ds-family-name', name), ui.element('span', 'ds-family-meta', meta))
    tile.append(sample, text, ...flags(item))
    grid.append(tile)
  }
  element.append(grid)
  return element
}

function stylesPanel(styles, ctx) {
  const element = panel('ds-text-styles', 'Text styles', styles.length)
  const list = ui.element('div', 'ds-type-list')
  for (const { item, style, size } of styles) {
    const meta = styleMeta(style)
    const row = tokenButton(item, ctx, 'ds-type-row', meta)
    const label = ui.element('span', 'ds-type-label')
    label.append(ui.element('span', 'ds-type-name', styleName(item.name)), ui.element('span', 'ds-type-meta', meta))
    if (style.family) label.append(ui.element('span', 'ds-type-family', firstFont(style.family)))
    const hasPreviewStyle = size !== null || Boolean(style.weight) || Boolean(style.family && !/^var\(/.test(style.family))
    const sample = hasPreviewStyle
      ? ui.element('span', 'ds-type-sample', styleSample)
      : ui.element('span', 'ds-type-sample ds-type-unavailable', 'Set in code')
    if (hasPreviewStyle) {
      if (size !== null) sample.style.fontSize = Math.min(size, 96) + 'px'
      if (style.family && !/^var\(/.test(style.family)) sample.style.fontFamily = style.family
      if (style.weight) sample.style.fontWeight = style.weight
      // rem values resolve against the app's 16px root, not the workspace page's own root size.
      const line = lineHeightPixels(style.lineHeight, size)
      if (style.lineHeight) sample.style.lineHeight = line === null ? style.lineHeight : line + 'px'
      if (style.letterSpacing) sample.style.letterSpacing = pixels(style.letterSpacing) === null ? style.letterSpacing : pixels(style.letterSpacing) + 'px'
    }
    row.append(label, sample, ...flags(item))
    list.append(row)
  }
  element.append(list)
  return element
}

// Returns the Typography panels plus tokens that are neither families nor text styles (weights, line heights).
export function typographyPanels(tokens, ctx) {
  const families = tokens.filter(item => item.kind === 'family')
  const styles = tokens.filter(item => item.kind === 'recipe' || item.kind === 'size')
    .map(item => { const style = textStyle(item); return { item, style, size: pixels(style.size) } })
    .sort((a, b) => (b.size ?? -1) - (a.size ?? -1) || a.item.name.localeCompare(b.item.name))
  const panels = []
  if (families.length) panels.push(familiesPanel(families, styles, ctx))
  if (styles.length) panels.push(stylesPanel(styles, ctx))
  return { panels, rest: tokens.filter(item => !families.includes(item) && !styles.some(style => style.item === item)) }
}

export function spacingPanel(tokens, ctx) {
  const element = panel('ds-spacing', 'Spacing', tokens.length)
  const strip = ui.element('div', 'ds-space-strip')
  const rows = tokens.map(item => {
    const value = item.values?.light ?? item.value ?? Object.values(item.values ?? {})[0] ?? ''
    return { item, value: typeof value === 'number' ? value + 'px' : String(value), size: typeof value === 'number' ? value : pixels(value) }
  }).sort((a, b) => (a.size ?? Infinity) - (b.size ?? Infinity) || a.item.name.localeCompare(b.item.name))
  for (const { item, value, size } of rows) {
    const name = item.name.replace(/^--/, '')
    const amount = size === null ? value : round(size) + 'px'
    const step = tokenButton(item, ctx, 'ds-space', amount)
    const bar = ui.element('span', 'ds-space-bar')
    bar.style.width = size === null ? '0' : Math.min(160, Math.max(1, size)) + 'px'
    const label = ui.element('span', 'ds-space-label')
    label.append(ui.element('span', 'ds-space-value', amount), ui.element('span', 'ds-space-name', name))
    step.append(bar, label, ...flags(item))
    strip.append(step)
  }
  element.append(strip)
  return element
}
