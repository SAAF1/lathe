import { lstatSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { canvasVariants } from './canvas.mjs'
import { getVariantContext } from './context-docs.mjs'
import { parseSectionMarkdown, readQueueState, SECTION_LIMITS, SECTIONS_DIR } from './section-docs.mjs'
import { listScreenFeedback, readSnapshotDigests, readVariantMarks } from './variant-marks.mjs'

async function orientations(directory) {
  const dir = join(directory, SECTIONS_DIR)
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  const docs = await Promise.all(entries.filter(e => e.isFile() && e.name.endsWith('.md')).map(async e => {
    try {
      const file = join(dir, e.name)
      const info = lstatSync(file)
      if (info.isFile() && info.size <= SECTION_LIMITS.maxBytes) return parseSectionMarkdown(await readFile(file, 'utf8'))
    } catch { /* The existing orientations list skips unreadable documents. */ }
    return null
  }))
  return docs.filter(Boolean)
}

function contextRow({ doc, route: _route, ...row }) {
  return { ...row, question: doc?.question ?? null, decisionNeeded: doc?.decisionNeeded ?? null,
    derivedFrom: doc?.derivedFrom ?? null, docRevision: doc?.docRevision ?? null }
}

function marksStamp(directory, id) {
  const [owner, step] = id.split('~')
  const path = join(directory, 'variants', owner, ...(step ? ['steps', step] : []), 'marks.json')
  const info = lstatSync(path, { throwIfNoEntry: false })
  return info && [info.ino, info.size, info.ctimeMs, info.mtimeMs].join(':')
}

function normalizedSectionKey(raw) {
  if (raw === null) return null
  try {
    const pair = JSON.parse(raw.replace(/^section:(?=\[)/, ''))
    if (Array.isArray(pair) && pair.length === 2 && pair.every(part => typeof part === 'string')) return JSON.stringify(pair)
  } catch { /* A plain display name can also select a section. */ }
  return null
}

export function lazyReviewContext(directory, getRows) {
  // Only retain aggregates for files already read on demand. A legacy marks file
  // has no separate count. Null reports that explicitly until its section opens.
  const known = new Map()
  return async function read(rawKey) {
    const anchoredKey = normalizedSectionKey(rawKey)
    const sectionKey = anchoredKey ?? rawKey
    const membership = sectionKey === null ? getRows() : canvasVariants(directory)
    const [rows, docs, queue] = await Promise.all([membership, orientations(directory), readQueueState(directory)])
    const labels = new Map()
    if (rows.some(row => !row.section)) {
      const map = JSON.parse(await readFile(join(directory, 'map.json'), 'utf8'))
      for (const frame of map.frames ?? []) labels.set(frame.id, frame.label)
    }
    const byName = new Map(docs.map(doc => [doc.section, { ...doc, variantCount: 0 }]))
    const counts = new Map()
    const matching = new Set()
    const callsigns = new Set()
    const stamps = new Map()
    for (const row of rows) {
      const name = row.section || (labels.get(row.anchor) || 'Screen') + ' variants'
      const key = JSON.stringify([row.anchor, name])
      if (!byName.has(name)) byName.set(name, { section: name, variantCount: 0 })
      byName.get(name).variantCount++
      if (sectionKey !== null) {
        if (sectionKey !== (anchoredKey ? key : name)) continue
        if (row.id.includes('~')) matching.add(row.id.split('~')[0])
        matching.add(row.id)
        stamps.set(row.id, marksStamp(directory, row.id))
        continue
      }
      const cached = known.get(row.id)
      if (cached && marksStamp(directory, row.id) !== cached.stamp) known.delete(row.id)
      const summary = known.get(row.id)
      const prior = counts.get(key)
      counts.set(key, prior === null || !summary ? null : (prior ?? 0) + summary.count)
      for (const name of summary?.callsigns ?? []) callsigns.add(name)
    }
    for (const [name, state] of Object.entries(queue.sections)) {
      if (name.startsWith('[')) continue
      const section = byName.get(name) ?? { section: name, variantCount: 0 }
      section.settledAt = state?.settledAt ?? null
      byName.set(name, section)
    }
    const sections = [...byName.values()].sort((a, b) => a.section.localeCompare(b.section))
    const base = { sections, queueState: queue.sections }
    if (sectionKey === null) {
      // Official-screen feedback is small and shows on the map at once, so the summary carries it whole.
      const screens = await listScreenFeedback(directory)
      for (const screen of screens) for (const mark of screen.marks) if (mark.callsign) callsigns.add(mark.callsign)
      return { ...base, summaryOnly: true, variants: [], screens, variantCount: rows.length,
        markCountsBySection: Object.fromEntries(counts), usedCallsigns: [...callsigns] }
    }

    const snapshotMap = await readSnapshotDigests(directory)
    async function hydrate(id) {
      const item = contextRow(await getVariantContext(directory, id))
      if (item.kind === 'flow') return item
      const { marks, disposition, comments } = await readVariantMarks(directory, id, { snapshotMap })
      const names = marks.map(mark => mark.callsign).filter(Boolean)
      for (const name of names) callsigns.add(name)
      if (stamps.get(id) === marksStamp(directory, id)) {
        known.set(id, { stamp: stamps.get(id), count: marks.length, callsigns: names })
      }
      return { ...item, marks, comments, disposition }
    }
    const ids = [...matching]
    const variants = []
    for (let i = 0; i < ids.length; i += 32) {
      variants.push(...await Promise.all(ids.slice(i, i + 32).map(hydrate)))
    }
    return { ...base, sectionKey, variants, usedCallsigns: [...callsigns] }
  }
}
