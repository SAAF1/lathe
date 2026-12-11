import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { journalValidators } from '../../journal-records.mjs'
import { applyJournalOperation, journalOperationTypes, journalSnapshot, requireRevision } from '../../journal-operations.mjs'
import { validRoute } from '../../journal-values.mjs'
import { createSourceApplyManager, undoSnapshotWithAiFallback } from '../../source-apply-worker.mjs'
import { listSnapshots } from '../../source-snapshots.mjs'
import { variantCatalogs } from './variant-catalogs.mjs'

// Separate preview instances use separate stores. Conditional database updates
// also protect a canvas opened from two independent server processes.
function useDatabase(file, action) {
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA busy_timeout = 2000; CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY CHECK(id = 1), revision INTEGER NOT NULL, body TEXT NOT NULL)')
    return action(db)
  } finally { db.close() }
}

export function variantJournal(directory, id, {
  seed = 'edits.json',
  catalogs = variantCatalogs(directory),
  onEdit,
  sourceRoot,
  allowAiFallback = process.env.INSPECTOR_NO_AI !== '1',
  cliRunner,
  protectedDirs,
} = {}) {
  const file = join(directory, 'edits.sqlite')
  const routeKey = route => route.split('#').map(part => {
    const i = part.indexOf('?')
    if (i < 0) return part
    return part.slice(0, i) + '?~' + createHash('sha256').update(id + '\0' + part.slice(i + 1)).digest('hex')
  }).join('#')
  const validators = journalValidators(routeKey)

  async function read() {
    let data
    if (existsSync(file)) data = useDatabase(file, db => db.prepare('SELECT body FROM journal WHERE id = 1').get()?.body)
    if (!data) {
      try { data = await readFile(join(directory, seed), 'utf8') }
      catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    const journal = data ? JSON.parse(data) : { version: 1, revision: 0, edits: [] }
    if (journal.version !== 1 || !Number.isSafeInteger(journal.revision) || !Array.isArray(journal.edits)) throw Error('Unknown saved variant journal')
    return journal
  }

  async function retireApplied(appliedIds) {
    if (!appliedIds.length) return
    const retired = new Set(appliedIds)
    const seeded = await read()
    let changed = false
    useDatabase(file, db => {
      const row = db.prepare('SELECT revision, body FROM journal WHERE id = 1').get()
      const journal = row ? JSON.parse(row.body) : seeded
      const before = journal.edits.length
      journal.edits = journal.edits.filter(edit => !retired.has(edit.id) && !retired.has(edit.group))
      if (journal.edits.length === before) return
      journal.revision++
      if (row) {
        db.prepare('UPDATE journal SET revision = ?, body = ? WHERE id = 1').run(journal.revision, JSON.stringify(journal))
      } else {
        db.prepare('INSERT OR REPLACE INTO journal VALUES (1, ?, ?)').run(journal.revision, JSON.stringify(journal))
      }
      changed = true
    })
    if (changed) onEdit?.()
  }

  const sourceApply = sourceRoot ? createSourceApplyManager({
    stateDir: directory,
    onApplied: (_binding, appliedIds) => retireApplied(appliedIds),
    cliRunner,
    allowAiFallback,
  }) : null

  return {
    async status() {
      const journal = await read()
      const hasEdits = Boolean(journal.edits.length || journal.textStyleDefinitions?.length)
      const fingerprint = hasEdits || journal.revision
        ? createHash('sha256').update(JSON.stringify(journal)).digest('hex') : null
      return { hasEdits, revision: journal.revision, fingerprint }
    },
    async hasEdits() {
      const journal = await read()
      return Boolean(journal.edits.length || journal.textStyleDefinitions?.length)
    },
    async handle(message) {
      if (!message || typeof message.type !== 'string') throw Error('Expected an Inspector operation')
      if (message.type === 'ping') return true
      if (message.type === 'check') return { id, visualEvidence: false }
      if (message.type === 'applyStatus') {
        if (!sourceApply) return { status: 'idle', supported: false, appliedIds: [], snapshots: [], skipped: [], error: null }
        return { ...sourceApply.getStatus(id), supported: true, snapshots: await listSnapshots(directory, id) }
      }
      if (message.type === 'undoSourceSnapshot') {
        if (!sourceApply) throw Error('Undo source is only available on live source frames.')
        if (sourceApply.getStatus(id)?.status === 'applying') {
          throw Error('A background source apply is already running for this project')
        }
        const result = await undoSnapshotWithAiFallback(directory, id, sourceRoot, message.snapshotId)
        return { ...result, snapshots: await listSnapshots(directory, id) }
      }
      if (message.type.endsWith('Catalog')) return catalogs.get(message.type)
      // Component prop lookups and writes live in the local helper (Proxy-Canvas), not in canvas journals.
      if (message.type === 'locateSource') return { located: false, reason: 'unsupported-host' }
      if (message.type === 'inspectComponentCallSite') return { ok: false, reason: 'unsupported-host' }
      if (!['applyToSource', 'load'].includes(message.type) && !journalOperationTypes.has(message.type)) {
        throw Object.assign(Error(`${message.type.slice(0, 60)} is not supported by this canvas host.`), { code: 'UNSUPPORTED_OPERATION' })
      }
      const journal = await read()
      if (message.type === 'applyToSource') {
        if (!sourceApply) throw Error('Direct source apply is only available on live source frames (not pre-built static variants).')
        const filter = Array.isArray(message.editIds) && message.editIds.length ? new Set(message.editIds) : null
        const pending = journal.edits.filter(edit => !edit.undone && (!filter || filter.has(edit.id) || filter.has(edit.group)))
        const aiOpt = message.allowAiFallback === false ? false : undefined
        const job = await sourceApply.startApply(
          { id, source: sourceRoot, ...(protectedDirs ? { protectedDirs } : {}) },
          pending,
          { allowAiFallback: aiOpt },
        )
        const updated = await read()
        return { ...job, revision: updated.revision, snapshots: await listSnapshots(directory, id) }
      }
      if (message.type === 'load') {
        if (!validRoute(message.route)) throw Error('Expected a route')
        return journalSnapshot(message, journal, routeKey, await catalogs.button())
      }
      requireRevision(message, journal)
      const baseline = JSON.stringify(journal)
      const { changed, value } = await applyJournalOperation(message, journal, { validators, journalRoute: routeKey,
        readCatalog: catalogs.read, readButtonSize: catalogs.button })
      if (changed) useDatabase(file, db => {
        db.prepare('INSERT OR IGNORE INTO journal VALUES (1, ?, ?)').run(message.expectedRevision, baseline)
        const result = db.prepare('UPDATE journal SET revision = ?, body = ? WHERE id = 1 AND revision = ?')
          .run(journal.revision, JSON.stringify(journal), message.expectedRevision)
        if (!result.changes) throw Object.assign(Error('Saved previews changed in another tab. Reload the page and try again.'), { code: 'STALE_JOURNAL' })
      })
      if (changed) onEdit?.()
      return value
    },
  }
}

export async function handleVariantInspector(request, response, address, journal) {
  function reply(status, body) {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    response.end(JSON.stringify(body))
  }
  if (request.method !== 'POST' || request.headers.origin !== address.origin ||
      request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    reply(403, { ok: false, error: 'Expected a same-origin Inspector request' })
    return
  }
  try {
    const chunks = []
    let size = 0
    for await (const chunk of request) {
      size += chunk.length
      if (size > 64000) { reply(413, { ok: false, error: 'Edit request too large' }); return }
      chunks.push(chunk)
    }
    const value = await journal.handle(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    reply(200, { ok: true, value })
  } catch (error) {
    const unsupported = error.code === 'UNSUPPORTED_OPERATION'
    reply(unsupported ? 400 : 409, { ok: false, error: error.message,
      code: error.code === 'STALE_JOURNAL' || unsupported ? error.code : 'WRITE_REJECTED' })
  }
}

export { variantJournal as createVariantJournal }
