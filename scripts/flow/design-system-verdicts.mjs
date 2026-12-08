// Decisions and feedback belong to the canvas. Inventory is always read from the app.
import { randomUUID } from 'node:crypto'
import { constants, closeSync, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { scanComponentUsage } from './component-usage.mjs'
import { componentDefinitions } from './design-system-definitions.mjs'
import { designSystemLayout } from './design-system-layout.mjs'
import { componentItemId, masterGroups, wrapperPrimitives } from './design-system-groups.mjs'
import { scanTokens } from './token-inventory.mjs'

const filename = 'design-system-verdicts.json'
export const handBuiltGroup = 'Possible hand-built'
const buckets = new Set(['use', 'phase-out', 'ignore', 'decide-later'])
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const dictionary = entries => Object.assign(Object.create(null), entries)

function readVerdicts(file) {
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { version: 1, sections: dictionary(), items: dictionary(), threads: dictionary() }
  }
  try {
    if (!fstatSync(fd).isFile()) throw Error('Expected a regular verdicts file')
    const doc = JSON.parse(readFileSync(fd, 'utf8'))
    if (doc?.version !== 1 || ![doc.sections, doc.items, doc.threads].every(record)) {
      throw Error('Invalid design-system verdicts file')
    }
    return { version: 1, sections: dictionary(doc.sections), items: dictionary(doc.items), threads: dictionary(doc.threads) }
  } finally { closeSync(fd) }
}

function update(canvasDir, change) {
  const file = join(canvasDir, filename)
  // An OS-backed SQLite transaction serializes writers across servers and releases
  // on process exit. Only the JSON file holds decisions; readers see whole revisions.
  const lock = new DatabaseSync(join(canvasDir, '.design-system-verdicts.lock'))
  try {
    lock.exec('PRAGMA busy_timeout = 2000; BEGIN IMMEDIATE')
    const doc = readVerdicts(file)
    const result = change(doc)
    const temp = file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify(doc, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      renameSync(temp, file)
    } finally { rmSync(temp, { force: true }) }
    return result
  } finally { lock.close() }
}

function text(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw Error('Expected a nonempty ' + label)
  return value.trim()
}

function appendComment(doc, targetId, input, badge, now) {
  const role = input.author?.role ?? input.author ?? 'human'
  if (!['human', 'agent'].includes(role)) throw Error('Expected human or agent author')
  const author = { role, name: text(input.author?.name ?? (role === 'human' ? 'Human' : 'Agent'), 'author name') }
  const thread = doc.threads[targetId] ??= []
  thread.push({ id: randomUUID(), author, text: text(input.text, 'comment'), createdAt: now, verdictBadge: badge })
  return thread
}

export async function addDesignSystemComment(canvasDir, payload) {
  const id = text(payload?.targetId, 'target ID')
  return update(canvasDir, doc => appendComment(doc, id, payload, null, new Date().toISOString()))
}

export async function setDesignSystemVerdict(canvasDir, payload) {
  const id = text(payload?.targetId, 'target ID')
  const { targetType, bucket, knownItems } = payload
  if (!['section', 'item'].includes(targetType) || !buckets.has(bucket)) throw Error('Expected a section or item and a valid bucket')
  const replaceWith = payload.replaceWith == null ? null : text(payload.replaceWith, 'replacement')
  if (replaceWith && bucket !== 'phase-out') throw Error('Only phase-out verdicts take a replacement')
  if (knownItems !== undefined && (targetType !== 'section' || !Array.isArray(knownItems) ||
      knownItems.some(key => typeof key !== 'string' || !key.trim()))) throw Error('Expected known item IDs for a section')
  return update(canvasDir, doc => {
    const reviewedAt = new Date().toISOString()
    const verdict = { bucket, replaceWith, reviewedAt }
    if (targetType === 'section') {
      verdict.knownItems = [...new Set(knownItems ?? doc.sections[id]?.knownItems ?? [])]
      doc.sections[id] = verdict
    } else {
      verdict.note = payload.note == null ? null : text(payload.note, 'note')
      doc.items[id] = verdict
    }
    if (payload.note != null) appendComment(doc, id, { author: payload.author, text: payload.note }, bucket, reviewedAt)
    return verdict
  })
}

function tokenItem(row) {
  const item = { ...row, type: 'token' }
  if (row.modes) {
    const entries = Object.entries(row.modes)
    item.values ??= Object.fromEntries(entries.map(([mode, token]) => [mode, token.value]))
    const first = entries[0]?.[1]
    if (first?.aliasOf && entries.every(([, t]) => t.aliasOf === first.aliasOf && t.aliasFile === first.aliasFile)) {
      item.aliasOf ??= first.aliasOf
    }
  } else if (row.value !== undefined) item.values ??= { default: row.value }
  return item
}

export function refreshSheetVerdicts(canvasDir, sheet) {
  const doc = readVerdicts(join(canvasDir, filename))
  const sections = sheet.sections.map(section => {
    const verdict = doc.sections[section.sourceGroup]
    const known = new Set(verdict?.knownItems)
    const items = section.items.map(item => {
      const own = doc.items[item.id]
      const effective = own ?? verdict
      return {
        ...item,
        bucket: effective?.bucket ?? 'decide-later',
        replaceWith: effective?.replaceWith ?? null,
        verdictSource: own ? 'item' : verdict ? 'section' : null,
        note: own?.note ?? null,
        reviewedAt: own?.reviewedAt ?? null,
        isNew: Boolean(verdict?.reviewedAt && !known.has(item.id)),
      }
    })
    return {
      ...section,
      bucket: verdict?.bucket ?? 'decide-later',
      replaceWith: verdict?.replaceWith ?? null,
      reviewedAt: verdict?.reviewedAt ?? null,
      items,
    }
  })
  return { ...sheet, sections, threads: doc.threads }
}

export async function buildDesignSystemSheet(canvasDir, appRoot) {
  const doc = readVerdicts(join(canvasDir, filename))
  const usage = scanComponentUsage(appRoot, { sheetEvidence: true })
  const { tokens, styling, themes, ramps, modes, unresolved } = scanTokens(appRoot)
  const sections = new Map()
  function add(sourceGroup, item) {
    const verdict = doc.sections[sourceGroup]
    if (!sections.has(sourceGroup)) {
      sections.set(sourceGroup, { sourceGroup, bucket: verdict?.bucket ?? 'decide-later',
        replaceWith: verdict?.replaceWith ?? null, reviewedAt: verdict?.reviewedAt ?? null,
        known: new Set(verdict?.knownItems), items: [] })
    }
    const section = sections.get(sourceGroup)
    const own = doc.items[item.id]
    const effective = own ?? verdict
    section.items.push({ ...item, sourceGroup, bucket: effective?.bucket ?? 'decide-later',
      replaceWith: effective?.replaceWith ?? null, verdictSource: own ? 'item' : verdict ? 'section' : null,
      note: own?.note ?? null, reviewedAt: own?.reviewedAt ?? null,
      isNew: Boolean(verdict?.reviewedAt && !section.known.has(item.id)) })
  }
  // Boards follow designer-level groups; each item keeps its exact package or folder as its source.
  const groupOf = masterGroups(usage.components)
  const definitionOf = componentDefinitions(appRoot)
  const wrappers = wrapperPrimitives(usage.components)
  const evidence = { files: new Map(), definitions: new Map() }
  for (const row of usage.components) {
    const { usageFiles, importPaths, exportName: _export, wrapperOwners: _owners, ...info } = row
    const id = componentItemId(row)
    evidence.files.set(id, usageFiles)
    if (row.source !== row.sourceGroup) {
      if (importPaths) info.importPaths = [...importPaths].sort()
      const def = definitionOf(row)
      if (def) {
        info.definitionSource = def.source
        info.definitionName = def.name
        evidence.definitions.set(def.source, def)
      }
      const refs = wrappers.get(def?.source ?? row.source) ?? []
      info.builtOn = refs.filter(({ owners }) => owners.has(def?.name ?? row.name)).map(({ ref }) => ref)
    }
    if (row.wrappedUses !== undefined) info.folded = row.directUses === 0 && row.wrappedUses > 0
    add(groupOf(row), { ...info, type: 'component', id })
  }
  for (const row of tokens) add(row.file, tokenItem(row))
  for (const row of usage.handBuilt) add(handBuiltGroup, {
    ...row, type: 'hand-built', id: 'hand-built:' + JSON.stringify([row.kind, row.name]),
  })
  return { sections: [...sections.values()].map(({ known: _known, ...section }) => section),
    duplicateNames: usage.duplicateNames, icons: usage.iconSummary, handBuilt: usage.handBuilt,
    ...designSystemLayout(sections.values(), evidence, wrappers),
    foundations: { themes, ramps, modes, unresolved }, styling, threads: doc.threads }
}

export async function designSystemGuidance(canvasDir, appRoot) {
  const { sections, threads } = await buildDesignSystemSheet(canvasDir, appRoot)
  const summary = { use: [], phaseOut: [], decideLater: [] }
  const latestHuman = id => threads[id]?.findLast(comment => comment.author.role === 'human')
  for (const { items, sourceGroup } of sections) {
    for (const { id, name, type, bucket, verdictSource, replaceWith, isNew } of items) {
      // Undecided hand-built controls are scan candidates, not guidance for agents.
      if (type === 'hand-built' && !verdictSource) continue
      const row = { id, name, type, sourceGroup, isNew }
      if (bucket === 'use') summary.use.push(row)
      if (bucket === 'decide-later') summary.decideLater.push(row)
      if (bucket === 'phase-out') {
        const itemNote = latestHuman(id)
        const sectionNote = verdictSource === 'section' && latestHuman(sourceGroup)
        const latest = sectionNote && (!itemNote || sectionNote.createdAt > itemNote.createdAt) ? sectionNote : itemNote
        summary.phaseOut.push({ ...row, replaceWith, latestHumanNote: latest?.text ?? null })
      }
    }
  }
  return summary
}
