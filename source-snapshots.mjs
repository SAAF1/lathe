import { randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse } from '@babel/parser'

const maxSnapshots = 50

async function safeRepoFile(repoRoot, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath || isAbsolute(relativePath)) {
    throw Error('Expected a relative path inside the repository')
  }
  const root = await realpath(repoRoot)
  const target = resolve(root, relativePath)
  const rel = relative(root, target)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw Error('Path escapes connected repository: ' + relativePath)
  }
  const real = await realpath(target).catch(error => (error.code === 'ENOENT' ? target : Promise.reject(error)))
  const realRel = relative(root, real)
  if (!realRel || realRel === '..' || realRel.startsWith('..' + sep) || isAbsolute(realRel)) {
    throw Error('Path escapes connected repository: ' + relativePath)
  }
  return { absolute: real, relative: realRel.split(sep).join('/') }
}

const snapshotsFile = (stateDir, bindingId) => join(stateDir, bindingId + '-snapshots.json')

async function readSourceContents(path) {
  try { return await readFile(path, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

async function readSnapshots(stateDir, bindingId) {
  return readFile(snapshotsFile(stateDir, bindingId), 'utf8')
    .then(JSON.parse)
    .catch(error => {
      if (error.code === 'ENOENT') return []
      throw error
    })
}

async function writeSnapshots(stateDir, bindingId, snapshots) {
  const applied = snapshots.filter(isApplied)
  const expired = new Set(applied.slice(0, Math.max(0, applied.length - maxSnapshots)))
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const file = snapshotsFile(stateDir, bindingId)
  const temp = file + '.' + randomUUID() + '.tmp'
  await writeFile(temp, JSON.stringify(snapshots.filter(item => !expired.has(item)), null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  await rename(temp, file)
}

const snapshotWrites = new Map()

function updateSnapshots(stateDir, bindingId, update) {
  const key = resolve(snapshotsFile(stateDir, bindingId))
  const previous = snapshotWrites.get(key) ?? Promise.resolve()
  const run = async () => {
    const snapshots = await readSnapshots(stateDir, bindingId)
    const result = await update(snapshots)
    if (result) await writeSnapshots(stateDir, bindingId, snapshots)
    return result
  }
  const next = previous.then(run, run)
  snapshotWrites.set(key, next)
  return next.finally(() => {
    if (snapshotWrites.get(key) === next) snapshotWrites.delete(key)
  })
}

function appendSnapshot(stateDir, bindingId, snapshot) {
  return updateSnapshots(stateDir, bindingId, snapshots => {
    snapshots.push(snapshot)
    return snapshot
  })
}

export async function createFileSnapshot(stateDir, bindingId, repoRoot, relativePaths, metadata = {}) {
  const unique = [...new Set(relativePaths)]
  const files = []
  for (const path of unique) {
    const resolved = await safeRepoFile(repoRoot, path)
    const content = await readSourceContents(resolved.absolute)
    files.push({ path: resolved.relative, existed: content !== null, content })
  }
  const snapshot = {
    state: 'pending',
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    label: metadata.label ?? 'Source edit',
    mode: metadata.mode ?? 'direct',
    editIds: Array.isArray(metadata.editIds) ? metadata.editIds : [],
    changes: Array.isArray(metadata.changes) ? metadata.changes : [],
    files,
  }
  return appendSnapshot(stateDir, bindingId, snapshot)
}

// Guardrail: see docs/decisions/ai-backup-traced-undo.md
function extraFileEntry(resolved, preRun, afterContent, updates = {}) {
  const hadBefore = preRun?.has(resolved.relative) ?? false
  const entry = {
    path: resolved.relative,
    existed: hadBefore ? true : afterContent !== null,
    content: hadBefore ? preRun.get(resolved.relative) : null,
    afterContent,
    untracked: !hadBefore,
  }
  if (hadBefore) {
    if (updates.workerWrites) {
      const expected = replayWorkerWrites(entry, updates.workerWrites)
      if (updates.traced && expected !== undefined && expected !== entry.content) entry.afterContent = expected
      entry.workerVerified = expected === entry.afterContent
    } else {
      entry.workerVerified = false
    }
  }
  return entry
}

export async function recordAppliedSnapshot(stateDir, bindingId, repoRoot, relativePaths = [], metadata = {}) {
  const unique = [...new Set(Array.isArray(relativePaths) ? relativePaths : [])]
  const preRun = metadata.preRunFiles instanceof Map ? metadata.preRunFiles : null
  const files = []
  for (const path of unique) {
    let resolved
    try { resolved = await safeRepoFile(repoRoot, path) } catch { continue }
    const afterContent = await readSourceContents(resolved.absolute)
    files.push(extraFileEntry(resolved, preRun, afterContent, metadata))
  }
  const snapshot = {
    state: 'applied',
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    label: metadata.label ?? 'Source edit',
    mode: metadata.mode ?? 'ai-cli',
    editIds: Array.isArray(metadata.editIds) ? metadata.editIds : [],
    changes: Array.isArray(metadata.changes) ? metadata.changes : [],
    files,
  }
  return appendSnapshot(stateDir, bindingId, snapshot)
}

export async function removeSnapshot(stateDir, bindingId, snapshotId) {
  return updateSnapshots(stateDir, bindingId, snapshots => {
    const index = snapshots.findIndex(item => item.id === snapshotId)
    if (index < 0) return false
    snapshots.splice(index, 1)
    return true
  })
}

export async function finalizeFileSnapshot(stateDir, bindingId, repoRoot, snapshotId, updates = {}) {
  return updateSnapshots(stateDir, bindingId, snapshots =>
    finalizeFiles(repoRoot, snapshots.find(item => item.id === snapshotId), updates))
}

async function finalizeFiles(repoRoot, snapshot, updates) {
  if (!snapshot) return null
  if (typeof updates.label === 'string') snapshot.label = updates.label
  if (Array.isArray(updates.editIds)) snapshot.editIds = updates.editIds
  if (Array.isArray(updates.changes)) snapshot.changes = updates.changes
  const tracked = new Set(snapshot.files.map(entry => entry.path))
  for (const entry of snapshot.files) {
    const resolved = await safeRepoFile(repoRoot, entry.path)
    entry.afterContent = await readSourceContents(resolved.absolute)
    if (updates.workerWrites) {
      const expected = replayWorkerWrites(entry, updates.workerWrites)
      // An Edit trace gives us an independent after-image, even if a developer
      // changed the live file during the run. Undo will compare against that image.
      if (updates.traced && expected !== undefined && expected !== entry.content) entry.afterContent = expected
      entry.workerVerified = expected === entry.afterContent
    }
  }
  if (Array.isArray(updates.extraFiles)) {
    const preRun = updates.preRunFiles instanceof Map ? updates.preRunFiles : null
    for (const path of updates.extraFiles) {
      let resolved
      try { resolved = await safeRepoFile(repoRoot, path) } catch { continue }
      if (tracked.has(resolved.relative)) continue
      tracked.add(resolved.relative)
      const afterContent = await readSourceContents(resolved.absolute)
      snapshot.files.push(extraFileEntry(resolved, preRun, afterContent, updates))
    }
  }
  snapshot.state = 'applied'
  return snapshot
}

function isApplied(snapshot) {
  if (snapshot.state) return snapshot.state === 'applied'
  // Older finalized records have an after-image, including null for deleted files.
  return snapshot.files.every(file => Object.hasOwn(file, 'afterContent'))
}

function replayWorkerWrites(entry, writes) {
  let content = entry.content
  for (const { file, before, after, all, line } of writes) {
    if (file !== entry.path) continue
    if (content === null && before === '' && typeof after === 'string') { content = after; continue }
    if (typeof content !== 'string' || typeof before !== 'string' || !before || typeof after !== 'string') return undefined
    const crlf = content.includes('\r\n')
    const matchBefore = !content.includes(before) && crlf ? before.replace(/\r?\n/g, '\r\n') : before
    const matchAfter = crlf && !after.includes('\r\n') ? after.replace(/\r?\n/g, '\r\n') : after
    const at = content.indexOf(matchBefore)
    if (at < 0 || (!all && at !== content.lastIndexOf(matchBefore))) return undefined
    if (line && content.slice(0, at).split('\n').length !== line) return undefined
    content = all
      ? content.split(matchBefore).join(matchAfter)
      : content.slice(0, at) + matchAfter + content.slice(at + matchBefore.length)
  }
  return content
}

function uniqueLineBlock(lines, block) {
  if (!block.length) return -1
  let found = -1
  for (let i = lines.indexOf(block[0]); i !== -1; i = lines.indexOf(block[0], i + 1)) {
    if (!block.every((line, offset) => lines[i + offset] === line)) continue
    if (found !== -1) return -1
    found = i
  }
  return found
}

function trySurgicalReverse(before, after, current) {
  if (current === after) return { ok: true, content: before }
  if (before == null || after == null || current == null) return { ok: false }
  const bLines = before.split('\n')
  const aLines = after.split('\n')
  let prefix = 0
  while (prefix < bLines.length && prefix < aLines.length && bLines[prefix] === aLines[prefix]) prefix++
  let suffix = 0
  while (
    suffix < bLines.length - prefix &&
    suffix < aLines.length - prefix &&
    bLines[bLines.length - 1 - suffix] === aLines[aLines.length - 1 - suffix]
  ) suffix++
  const end = aLines.length - suffix
  const cLines = current.split('\n')
  const changed = aLines.slice(prefix, end)
  let start = Math.max(0, prefix - 2)
  // A terminal newline doesn't provide an extra line of identifying context.
  const last = suffix && aLines.at(-1) === '' ? aLines.length - 1 : aLines.length
  let stop = Math.min(end + 2, last)
  // An immediately adjacent edit can invalidate one side. A unique hunk still
  // at the same file boundary has the entire unchanged prefix or suffix as proof.
  if (changed.length && uniqueLineBlock(aLines, changed) === prefix) {
    if (prefix && aLines.slice(0, end).every((line, i) => cLines[i] === line)) {
      start = 0
      stop = end
    } else if (suffix && aLines.slice(prefix).every((line, i) => cLines.at(i - (aLines.length - prefix)) === line)) {
      start = prefix
      stop = aLines.length
    }
  }
  const anchor = aLines.slice(start, stop)
  if (!anchor.some(line => line.trim())) return { ok: false }
  const at = uniqueLineBlock(cLines, anchor)
  if (at < 0 || uniqueLineBlock(aLines, anchor) !== start) return { ok: false }
  const target = at + prefix - start
  const original = bLines.slice(prefix, bLines.length - suffix)
  return { ok: true, content: cLines.slice(0, target).concat(original, cLines.slice(target + changed.length)).join('\n') }
}

function failedWorkerAfter(entry, current, writes, reportOnly) {
  if (writes.some(write => write.pending && write.file === entry.path)) {
    const confirmed = replayWorkerWrites(entry, writes.filter(write => !write.pending))
    if (current === confirmed) return confirmed
  }
  if (reportOnly && typeof entry.content === 'string' && typeof current === 'string') {
    // The runner may have stopped halfway through a literal substitution. All
    // bytes outside that one original value must still match before rolling back.
    const hintedLines = new Set()
    for (const { file, before, line } of writes) {
      if (file !== entry.path) continue
      const i = typeof before === 'string' && before ? entry.content.indexOf(before) : -1
      if (i < 0 || (line && entry.content.slice(0, i).split('\n').length !== line)) {
        hintedLines.add(line)
        continue
      }
      if (i !== entry.content.lastIndexOf(before)) continue
      const left = entry.content.slice(0, i)
      const right = entry.content.slice(i + before.length)
      if (current.length >= left.length + right.length && current.startsWith(left) && current.endsWith(right)) return current
    }
    // A rendered value such as 16px may be authored as a utility. With no
    // Edit trace, require every changed line to be an explicit source hint.
    const previous = entry.content.split('\n')
    const next = current.split('\n')
    if (previous.length === next.length && previous.every((line, i) => line === next[i] || hintedLines.has(i + 1))) return current
  }
  return replayWorkerWrites(entry, writes)
}

export async function restoreSnapshotFiles(repoRoot, snapshot, { safe = false, workerWrites, reportOnly } = {}) {
  if (!Array.isArray(snapshot.files) || !snapshot.files.length) {
    throw Error('Cannot undo this edit because no original source files were captured.')
  }
  const restored = []
  const planned = []
  for (const entry of snapshot.files) {
    if (entry.untracked) {
      throw Error('Cannot undo ' + entry.path + ' because its original contents were not captured before editing.')
    }
    const resolved = await safeRepoFile(repoRoot, entry.path)
    const current = await readSourceContents(resolved.absolute)
    if (!safe && current === entry.content) continue
    if (safe && entry.content === entry.afterContent) continue
    if (safe && snapshot.mode === 'ai-cli' && entry.workerVerified !== true) {
      // Legacy pre-upgrade snapshots (no workerVerified field) remain safely undoable while the file still matches its recorded after-image.
      const legacyExact = entry.workerVerified === undefined && current === entry.afterContent
      const literalWrites = (snapshot.changes ?? []).map(change => ({ file: entry.path, before: change.before, after: change.requested }))
      if (!legacyExact && (entry.workerVerified === false || snapshot.files.length !== 1 || replayWorkerWrites(entry, literalWrites) !== entry.afterContent)) {
        throw Error('Cannot safely undo ' + entry.path + ' because the worker could not account for every change made during the run.')
      }
    }
    let content = entry.content
    if (safe || workerWrites) {
      const after = workerWrites ? failedWorkerAfter(entry, current, workerWrites, reportOnly) : entry.afterContent
      if (workerWrites && (after === undefined || after === entry.content)) {
        throw Error('Cannot safely roll back ' + entry.path + ' because its changes do not match the worker edits.')
      }
      const reversed = trySurgicalReverse(entry.content, after, current)
      if (!reversed.ok) {
        const action = safe ? 'undo' : 'roll back'
        throw Error('Cannot safely ' + action + ' ' + entry.path + ' because the recorded change no longer matches the source.')
      }
      content = reversed.content
    }
    planned.push({ resolved, existed: entry.existed, content })
  }
  for (const item of planned) {
    if (item.existed) {
      await mkdir(dirname(item.resolved.absolute), { recursive: true })
      await writeFile(item.resolved.absolute, item.content, 'utf8')
    } else {
      await unlink(item.resolved.absolute).catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
    }
    restored.push(item.resolved.relative)
  }
  return restored
}

export async function popAndRestoreSnapshot(stateDir, bindingId, repoRoot, snapshotId) {
  return updateSnapshots(stateDir, bindingId, async snapshots => {
    if (!snapshots.length) throw Error('No source snapshot available to undo')
    const index = snapshots.findLastIndex(item => isApplied(item) && (!snapshotId || item.id === snapshotId))
    if (index < 0) throw Error('Source snapshot not found')
    const snapshot = snapshots[index]
    const restoredFiles = await restoreSnapshotFiles(repoRoot, snapshot, { safe: true })
    snapshots.splice(index, 1)
    return {
      id: snapshot.id,
      label: snapshot.label,
      mode: snapshot.mode,
      editIds: snapshot.editIds,
      restoredFiles,
      remainingSnapshots: snapshots.filter(isApplied).length,
    }
  })
}

export async function listSnapshots(stateDir, bindingId) {
  const snapshots = await readSnapshots(stateDir, bindingId)
  return snapshots.filter(isApplied).map(({ id, createdAt, label, mode, editIds, changes, files }) => ({
    id, createdAt, label, mode, editIds, changes: Array.isArray(changes) ? changes : [], files: files.map(file => file.path),
  }))
}

export function verifySyntax(filePath, content) {
  if (/\.[cm]?[jt]sx?$/i.test(filePath)) {
    try {
      parse(content, {
        sourceType: 'unambiguous',
        plugins: ['jsx', 'typescript', 'decorators-legacy', 'importAttributes'],
      })
      return { ok: true }
    } catch (error) {
      return { ok: false, error: 'Syntax error in ' + filePath + ': ' + error.message }
    }
  }
  if (/\.css$/i.test(filePath)) {
    const stripped = content.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(["'])(?:\\.|(?!\1).)*\1/g, '')
    let depth = 0
    for (const char of stripped) {
      if (char === '{') depth++
      else if (char === '}') depth--
      if (depth < 0) return { ok: false, error: 'Unbalanced braces in ' + filePath }
    }
    if (depth !== 0) return { ok: false, error: 'Unclosed block in ' + filePath }
  }
  return { ok: true }
}

export async function verifySnapshotSyntax(repoRoot, snapshot) {
  const failed = []
  for (const entry of snapshot.files) {
    const resolved = await safeRepoFile(repoRoot, entry.path)
    const content = await readSourceContents(resolved.absolute)
    if (content === null) continue
    const check = verifySyntax(entry.path, content)
    if (!check.ok) failed.push({ file: entry.path, error: check.error })
  }
  if (failed.length) return { ok: false, error: failed[0].error, failedFiles: failed.map(item => item.file) }
  return { ok: true }
}

export async function verifyAndGuardSnapshot(repoRoot, snapshot) {
  const check = await verifySnapshotSyntax(repoRoot, snapshot)
  if (check.ok) return check
  await restoreSnapshotFiles(repoRoot, snapshot)
  return { ...check, reverted: true }
}
