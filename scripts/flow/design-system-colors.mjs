// The Colors foundation: base ramps as strips, one "Base color → Semantic tokens" card per mode,
// and the chart palette. Each row groups every semantic token that resolves to the same base color.
import { bucketLabels, tokenValue } from './design-system-cards.mjs'

const ui = window.LocalhostInspector
const rampStep = /^(.+?)[-._](A?\d{2,3})$/
const chart = /^chart/i

// "--color-primary-foreground" reads as "primary-foreground" on a section already titled Colors.
export const colorName = name => name.replace(/^--/, '').replace(/^colou?r[-.]/i, '')

function rampOf(item) {
  if (item.ramp) return [item.ramp, String(item.step)]
  const match = rampStep.exec(colorName(item.name))
  return match && [match[1], match[2]]
}

const stepOrder = step => Number(String(step).replace(/^A/, '')) + (String(step).startsWith('A') ? 1000 : 0)

export function groupColors(items, knownModes = []) {
  const ramps = new Map(), semantic = [], charts = []
  for (const item of items) {
    const ramp = rampOf(item)
    if (ramp) {
      if (!ramps.has(ramp[0])) ramps.set(ramp[0], [])
      ramps.get(ramp[0]).push({ item, step: ramp[1] })
    } else (chart.test(colorName(item.name)) ? charts : semantic).push(item)
  }
  for (const steps of ramps.values()) steps.sort((a, b) => stepOrder(a.step) - stepOrder(b.step))
  const present = new Set([...semantic, ...charts].flatMap(item => Object.keys(item.values ?? {})))
  const modes = [...knownModes.filter(mode => present.has(mode)), ...[...present].filter(mode => !knownModes.includes(mode))]
  return { ramps: [...ramps], semantic, charts, modes }
}

// Resolved CSS colors (hex, oklch, rgb with alpha) as "#rrggbb" or "#rrggbb / 10%", read back from a 1px canvas.
// CSS.supports accepts any var() and a canvas silently keeps its previous fill for values it cannot parse, so an
// unresolved token would otherwise inherit the last painted swatch. Such values return null and stay unresolved.
// Canvas readback premultiplies RGB by alpha, so a translucent color is repainted opaque with relative color
// syntax to read its exact RGB; the alpha still comes from the first paint.
const hexes = new Map()
let paint, relativeColor
const readPixel = value => {
  paint.clearRect(0, 0, 1, 1)
  paint.fillStyle = value
  paint.fillRect(0, 0, 1, 1)
  return paint.getImageData(0, 0, 1, 1).data
}
const canvasAccepts = value => ['#010203', '#040506'].some(sentinel => {
  paint.fillStyle = sentinel
  paint.fillStyle = value
  return paint.fillStyle !== sentinel
})
export function hexOf(value) {
  if (!value) return null
  if (hexes.has(value)) return hexes.get(value)
  let hex = null
  if (!/var\(|--alpha\(/.test(value) && globalThis.CSS?.supports('color', value)) {
    paint ??= Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })
    if (canvasAccepts(value)) {
      let [r, g, b, a] = readPixel(value)
      relativeColor ??= Boolean(globalThis.CSS.supports('color', 'rgb(from red r g b / 1)'))
      const opaque = 'rgb(from ' + value + ' r g b / 1)'
      if (a < 255 && relativeColor && canvasAccepts(opaque)) {
        const exact = readPixel(opaque)
        if (exact[3] === 255) [r, g, b] = exact
      }
      hex = '#' + [r, g, b].map(n => n.toString(16).padStart(2, '0')).join('') + (a < 255 ? ' / ' + Math.round(a / 2.55) + '%' : '')
    }
  }
  hexes.set(value, hex)
  return hex
}

const valueIn = (item, mode) => item.values?.[mode] ?? (item.modes?.[mode]?.value)

function selectable(element, item, ctx) {
  element.type = 'button'
  element.dataset.itemId = item.id
  if (ctx.selectedId === item.id) element.dataset.selected = ''
  if (item.verdictSource === 'item') element.dataset.bucket = item.bucket
  if (item.isNew) element.dataset.new = ''
  element.setAttribute('aria-label', 'Open feedback for ' + item.name + ' ' + tokenValue(item))
  element.title = [item.name, item.verdictSource === 'item' && bucketLabels[item.bucket], item.isNew && 'New'].filter(Boolean).join(' · ')
  element.onclick = () => ctx.onSelect({ type: 'item', id: item.id })
  return element
}

function card(title, className) {
  const element = ui.element('article', 'ds-color-card ' + className)
  element.dataset.category = 'color'
  element.append(ui.element('h3', 'ds-color-card-title', title))
  return element
}

function rampsCard(ramps, ctx) {
  const element = card('Base ramps', 'ds-ramps-card')
  const list = ui.element('div', 'ds-ramps')
  for (const [family, steps] of ramps) {
    const row = ui.element('div', 'ds-ramp')
    row.append(ui.element('span', 'ds-ramp-name', family))
    const strip = ui.element('div', 'ds-ramp-strip')
    for (const { item, step } of steps) {
      const cell = selectable(ui.element('button', 'ds-ramp-step'), item, ctx)
      cell.style.background = tokenValue(item)
      cell.append(ui.element('span', 'ds-ramp-label', step))
      strip.append(cell)
    }
    row.append(strip)
    list.append(row)
  }
  element.append(list)
  return element
}

// Base labels come from the project's own ramps (including cross-file MUI ramps):
// an alias to a ramp step, or a step with the same color.
function baseNamer(ramps, foundationRamps = []) {
  const byHex = new Map(), byName = new Map()
  for (const [family, steps] of ramps) for (const { item, step } of steps) {
    const label = family + '-' + step
    byName.set(item.name, label)
    byName.set(colorName(item.name), label)
    const hex = hexOf(tokenValue(item))
    if (hex && !byHex.has(hex)) byHex.set(hex, label)
  }
  for (const ramp of foundationRamps) {
    for (const [step, value] of Object.entries(ramp.steps ?? {})) {
      const label = ramp.name + '-' + step
      const full = ramp.name + '.' + step
      if (!byName.has(full)) byName.set(full, label)
      if (!byName.has(label)) byName.set(label, label)
      const hex = hexOf(value)
      if (hex && !byHex.has(hex)) byHex.set(hex, label)
    }
  }
  return (item, mode, hex) => {
    const alias = item.modeAliases?.[mode] ?? item.modes?.[mode]?.aliasOf ?? item.aliasOf
    return (alias && (byName.get(alias) ?? byName.get(colorName(alias)))) ?? (hex && byHex.get(hex)) ?? null
  }
}

function modeCard(mode, tokens, nameOf, ctx) {
  const element = card(mode[0].toUpperCase() + mode.slice(1), 'ds-semantic-card')
  element.dataset.mode = mode
  const head = ui.element('div', 'ds-color-head')
  head.append(ui.element('span', '', 'Base color'), ui.element('span', '', 'Semantic tokens'))
  element.append(head)
  const rows = new Map()
  for (const item of tokens) {
    const value = valueIn(item, mode)
    if (!value) continue
    const hex = hexOf(value)
    const key = hex ?? value.trim().toLowerCase()
    if (!rows.has(key)) rows.set(key, { value, hex, name: nameOf(item, mode, hex), tokens: [] })
    rows.get(key).tokens.push(item)
  }
  for (const row of [...rows.values()].sort((a, b) => b.tokens.length - a.tokens.length)) {
    const line = ui.element('div', 'ds-color-row')
    const base = ui.element('div', 'ds-base')
    const swatch = ui.element('span', 'ds-base-swatch')
    swatch.style.background = row.value
    const text = ui.element('span', 'ds-base-text')
    const raw = row.hex && row.value.trim().toLowerCase() !== row.hex ? row.value : null
    // A value the sheet cannot compute (a var() to an unknown variable) keeps its own row, marked Unresolved.
    if (!row.hex && !row.name) line.dataset.unresolved = ''
    text.append(ui.element('span', 'ds-base-name', row.name ?? row.hex ?? row.value),
      ui.element('span', 'ds-base-value', row.name ? row.hex ?? row.value : raw ?? (row.hex ? '' : 'Unresolved')))
    text.title = row.value
    base.append(swatch, text)
    const pills = ui.element('div', 'ds-semantic-pills')
    pills.append(...row.tokens.map(item => selectable(ui.element('button', 'ds-semantic-pill', colorName(item.name)), item, ctx)))
    line.append(base, pills)
    element.append(line)
  }
  return element
}

function chartsCard(charts, modes, ctx) {
  const element = card('Chart palette', 'ds-chart-card')
  for (const mode of modes.length ? modes : ['light']) {
    const strip = ui.element('div', 'ds-chart-strip')
    strip.dataset.mode = mode
    if (modes.length > 1) strip.append(ui.element('span', 'ds-chart-mode', mode[0].toUpperCase() + mode.slice(1)))
    for (const item of charts) {
      const value = valueIn(item, mode) ?? tokenValue(item)
      const cell = selectable(ui.element('button', 'ds-chart-swatch'), item, ctx)
      const block = ui.element('span', 'ds-chart-block')
      block.style.background = value
      cell.append(block, ui.element('span', 'ds-chart-name', colorName(item.name)))
      strip.append(cell)
    }
    element.append(strip)
  }
  return element
}

// The cards of one Colors sub-section, left to right: ramps, one card per mode, then charts.
export function colorCards(items, ctx, knownModes) {
  const { ramps, semantic, charts, modes } = groupColors(items, knownModes)
  const cards = []
  if (ramps.length) cards.push(rampsCard(ramps, ctx))
  const nameOf = baseNamer(ramps, ctx.allRamps)
  if (semantic.length) for (const mode of modes) cards.push(modeCard(mode, semantic, nameOf, ctx))
  if (charts.length) cards.push(chartsCard(charts, modes, ctx))
  return cards
}
