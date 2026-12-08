// Disk measurement, exact ratio sampling, and edit/sketch/context/marks builders.
import { createHash, randomUUID } from 'node:crypto'
import { readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { serializeContextMarkdown } from '../flow/context-format.mjs'

// Evenly selects exactly Math.round(total * ratio) indices across [0, total)
// with an optional phase offset so notes, edits, and marks overlap realistically.
export function pickExactFlags(total, ratio, phase = 0) {
  const flags = new Array(total).fill(false)
  const count = Math.max(0, Math.min(total, Math.round(total * ratio)))
  if (count <= 0 || total <= 0) return flags
  for (let i = 0; i < total; i++) {
    if (Math.floor(((i + 1) * count) / total) > Math.floor((i * count) / total)) {
      flags[(i + phase) % total] = true
    }
  }
  return flags
}

export async function measureTree(root) {
  let fileCount = 0
  let totalBytes = 0
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) {
        fileCount++
        totalBytes += (await stat(full)).size
      }
    }
  }
  await walk(root)
  return { fileCount, totalBytes }
}

export function writeVariantEditDb(storeDir, route) {
  const journal = {
    version: 1,
    revision: 1,
    edits: [{
      id: randomUUID(),
      route,
      target: { tag: 'button', id: 'primary-action', slot: null, key: 'primary-cta' },
      property: 'border-radius',
      before: '10px',
      requested: '18px',
      observed: '18px',
      restore: 'unique',
    }],
  }
  const body = JSON.stringify(journal)
  const db = new DatabaseSync(join(storeDir, 'edits.sqlite'))
  try {
    db.exec('CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL, body TEXT NOT NULL)')
    db.prepare('INSERT OR REPLACE INTO journal (id, revision, body) VALUES (1, ?, ?)').run(journal.revision, body)
  } finally {
    db.close()
  }
  const fingerprint = createHash('sha256').update(body).digest('hex')
  return { revision: 1, hasEdits: true, fingerprint }
}

export function buildSketches(count, reviewSectionKeys) {
  const objects = []
  for (let i = 0; i < count; i++) {
    const kind = i % 3 === 0 ? 'rectangle' : i % 3 === 1 ? 'text' : 'arrow'
    const base = {
      id: randomUUID(),
      kind,
      x: -400 + (i % 15) * 260,
      y: -300 + Math.floor(i / 15) * 180,
      paint: { color: i % 2 ? '#2563eb' : '#0f172a', opacity: 100, visible: true },
      ...(reviewSectionKeys.length ? { sectionKey: reviewSectionKeys[i % reviewSectionKeys.length] } : {}),
    }
    if (kind === 'text') {
      objects.push({ ...base, text: `Design note ${i + 1}`, fontSize: 16, fontWeight: 500 })
    } else if (kind === 'arrow') {
      objects.push({ ...base, weight: 2, dx: 120, dy: 40 })
    } else {
      objects.push({ ...base, width: 180, height: 110, stroke: '#94a3b8', weight: 2, radius: 8 })
    }
  }
  return { version: 1, revision: 200, objects }
}

export async function writeVariantReviewFiles(storeDir, item, index, sharpDigest) {
  const nowIso = new Date().toISOString()
  const contextMd = serializeContextMarkdown({
    id: item.id, kind: item.stepKey ? 'step' : 'variant', anchor: item.anchor,
    docRevision: 1, created: nowIso, updated: nowIso,
    question: `Does ${item.label} balance density and readability?`,
    decisionNeeded: 'Pick spacing tier before promoting to source.',
    sections: {
      Why: [`Explores compact KPI rhythm for ${item.section}.`],
      'Ruled out': ['Three-column sticky header crowded tablet widths.'],
      'Revisit if': ['Card density requirements change for enterprise accounts.'],
      Callouts: ['Primary CTA uses accent token.'],
    },
  })
  const marksDoc = {
    version: 1, revision: 1, disposition: index % 3 === 0 ? 'contender' : null,
    marks: [{
      id: randomUUID(), source: 'user', kind: 'reaction', shape: 'box', reaction: 'focus',
      rect: [0.18, 0.12, 0.24, 0.14], snapshotDigest: sharpDigest,
      callsign: `B${index + 1}`, label: 'KPI density', note: 'Check visual rhythm here.',
      createdAt: nowIso, updatedAt: nowIso,
    }],
    comments: [],
  }
  await Promise.all([
    writeFile(join(storeDir, 'context.md'), contextMd),
    writeFile(join(storeDir, 'marks.json'), JSON.stringify(marksDoc)),
  ])
}
