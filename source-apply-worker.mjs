import { access, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { declaresVariable, effectProperties, validEffectRecord, variableName } from './journal-values.mjs'
import { completedEditIds } from './journal-edits.mjs'
import { applyDirectSourceEdits, parseSourceLocation } from './source-direct-apply.mjs'
import { createFileSnapshot, finalizeFileSnapshot, recordAppliedSnapshot, removeSnapshot, restoreSnapshotFiles, verifySnapshotSyntax } from './source-snapshots.mjs'

import { buildFastApplyPrompt, readSourceFile } from './source-apply-prompt.mjs'
export { buildFastApplyPrompt }

const defaultModel = process.env.INSPECTOR_FAST_MODEL || 'claude-haiku-5-5'
const defaultTimeoutMs = Number(process.env.INSPECTOR_APPLY_TIMEOUT_MS || 45_000)
const ignoredSearchDirs = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', '.turbo', 'coverage', '.cache', 'out'])
const searchableSourceFile = /\.(tsx|jsx|ts|js|mjs|cjs|html|vue|svelte|mdx|css)$/i

async function capturePreRunSourceFiles(repoRoot, { maxFiles = 1200 } = {}) {
  const captured = new Map()
  let root
  try { root = await realpath(repoRoot) } catch { return captured }
  const srcDir = join(root, 'src')
  const startDir = await stat(srcDir).then(info => (info.isDirectory() ? srcDir : root), () => root)
  const queue = [startDir]
  while (queue.length && captured.size < maxFiles) {
    const dir = queue.shift()
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (captured.size >= maxFiles) break
      if (entry.isDirectory()) {
        if (!ignoredSearchDirs.has(entry.name) && !entry.name.startsWith('.')) queue.push(join(dir, entry.name))
        continue
      }
      if (!entry.isFile() || !searchableSourceFile.test(entry.name)) continue
      const fullPath = join(dir, entry.name)
      const info = await stat(fullPath).catch(() => null)
      if (!info || info.size > 512 * 1024) continue
      const content = await readFile(fullPath, 'utf8').catch(() => null)
      if (content === null) continue
      const rel = relative(root, fullPath).split(sep).join('/')
      if (rel && !rel.startsWith('..')) captured.set(rel, content)
    }
  }
  return captured
}
export async function resolveClaudeBinary() {
  if (process.env.INSPECTOR_CLI_BIN) return process.env.INSPECTOR_CLI_BIN
  for (const candidate of [join(homedir(), '.local', 'bin', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude']) {
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate
  }
  return 'claude'
}

function snapshotMetadataFor(edits) {
  return {
    label: edits.length === 1 ? `AI ${edits[0].property} edit` : `AI ${edits.length} edits`,
    mode: 'ai-cli',
    editIds: edits.map(edit => edit.id),
    changes: edits.map(edit => ({
      id: edit.id,
      element: edit.target?.slot || edit.target?.id || edit.target?.tag || 'Element',
      property: edit.property,
      before: edit.before,
      requested: edit.effectSourceValue ?? edit.requested,
    })),
  }
}

function verifiedSourceLine(id, evidence, files) {
  return Array.isArray(evidence) && evidence.some(item => {
    if (item?.id !== id || typeof item.source !== 'string' || !item.source.trim() || !Number.isSafeInteger(item.line)) return false
    return files.get(item.file)?.split('\n')[item.line - 1]?.trim() === item.source.trim()
  })
}

// Report-only runners can prove literal changes against their captured source.
function literalWorkerWrites(edits, files) {
  return edits.map(edit => {
    const location = parseSourceLocation(edit.sourceLocation ?? edit.target?.sourceLocation)
    return { file: location?.file ?? (files.length === 1 ? files[0] : undefined),
      line: location?.line, before: edit.before, after: edit.requested }
  })
}

function parseWorkerResult(stdout, ids) {
  const text = String(stdout ?? '').trim()
  const json = text.match(/(?:^```(?:json)?\s*|\n```(?:json)?\s*)(\{[\s\S]*?\})\s*```$/i)?.[1] ?? text
  let result
  try { result = JSON.parse(json) } catch { throw Error('Source worker returned invalid JSON.') }
  if (!Array.isArray(result?.appliedIds) || !Array.isArray(result.skipped) || !Array.isArray(result.files) ||
      result.files.some(file => typeof file !== 'string' || !file.trim()) ||
      (result.appliedIds.length && !result.files.length) ||
      result.skipped.some(item => typeof item?.reason !== 'string' || !item.reason.trim())) {
    throw Error('Source worker returned an incomplete apply report.')
  }
  const remaining = new Set(ids)
  for (const id of [...result.appliedIds, ...result.skipped.map(item => item.id)]) {
    if (!remaining.delete(id)) throw Error('Source worker reported an unknown or duplicate edit ID.')
  }
  if (remaining.size) throw Error('Source worker did not account for every edit.')
  return { appliedIds: result.appliedIds, skipped: result.skipped, files: result.files, alreadyPresent: result.alreadyPresent ?? [] }
}

// Successful Edit tool calls establish the bytes the CLI wrote. The final
// report supplies edit IDs and filenames, which alone cannot establish that.
async function runClaude(repoRoot, prompt, writes) {
  const cwd = await realpath(repoRoot)
  const tools = 'Read,Edit,Grep,Glob'
  // LATHE_DECIPHER keeps this worker's own prompt out of the voice drop-box hook.
  const child = spawn(await resolveClaudeBinary(), [
    '-p', prompt, '--model', defaultModel, '--no-session-persistence', '--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{}}', '--tools', tools, '--allowedTools', tools,
    '--permission-mode', 'acceptEdits', '--verbose', '--output-format', 'stream-json',
  ], { cwd, env: { ...process.env, LATHE_DECIPHER: '1' }, timeout: defaultTimeoutMs, stdio: ['ignore', 'pipe', 'pipe'] })
  const pending = new Map()
  let report
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048) })
  createInterface({ input: child.stdout }).on('line', line => {
    let event
    try { event = JSON.parse(line) } catch { return } // A timeout can truncate the final event.
    if (event?.type === 'result') report = event.result
    if (!Array.isArray(event?.message?.content)) return
    for (const item of event.message.content) {
      if (event.type === 'assistant' && item.type === 'tool_use' && item.name === 'Edit' && typeof item.input?.file_path === 'string') {
        const { file_path, old_string, new_string, replace_all } = item.input
        pending.set(item.id, { file: relative(cwd, resolve(cwd, file_path)), before: old_string, after: new_string, all: replace_all })
      }
      if (event.type === 'user' && item.type === 'tool_result' && pending.has(item.tool_use_id)) {
        if (!item.is_error) writes.push(pending.get(item.tool_use_id))
        pending.delete(item.tool_use_id)
      }
    }
  })
  return new Promise((done, fail) => {
    child.once('error', fail)
    child.once('close', (code, signal) => {
      if (code === 0 && !child.killed) return done(report)
      // A killed process can write the file before emitting its tool result.
      for (const write of pending.values()) writes.push({ ...write, pending: true })
      fail(Error(child.killed ? 'Source worker timed out.' : stderr.trim() || 'Source worker stopped: ' + (signal ?? code)))
    })
  })
}

function isAiFallbackEnabled(managerAllow, optionsAllow, bindingAllow) {
  if (process.env.INSPECTOR_NO_AI === '1') return false
  if (managerAllow === false || optionsAllow === false || bindingAllow === false) return false
  return true
}

function isTerminalFallback(item) {
  return item?.terminal === true || item?.reason === 'shared-ui-primitive' || item?.reason === 'protected-root'
    || item?.reason === 'inside-repeated-map' || String(item?.reason ?? '').startsWith('fast-refresh-unsafe-')
}

export async function runFastCliApply(repoRoot, edits, { stateDir, bindingId, cliRunner, allowAiFallback, protectedDirs = [] } = {}) {
  if (allowAiFallback === false || process.env.INSPECTOR_NO_AI === '1') {
    return {
      ok: false,
      error: 'AI fallback disabled',
      appliedIds: [],
      skipped: edits.map(edit => ({ id: edit.id, reason: 'ai-fallback-disabled' })),
      snapshotId: null,
      durationMs: 0,
    }
  }
  const startedAt = Date.now()
  const { prompt, hintedFiles, protectedEdits = [] } = await buildFastApplyPrompt(repoRoot, edits, { protectedDirs })
  const blockedIds = new Set(protectedEdits.map(item => item.id))
  const eligibleEdits = blockedIds.size ? edits.filter(edit => !blockedIds.has(edit.id)) : edits
  if (!eligibleEdits.length) {
    return { ok: true, appliedIds: [], skipped: protectedEdits, files: [], snapshotId: null, durationMs: Date.now() - startedAt }
  }
  const preRunFiles = stateDir && bindingId ? await capturePreRunSourceFiles(repoRoot) : new Map()
  const snapshot = hintedFiles.length && stateDir && bindingId
    ? await createFileSnapshot(stateDir, bindingId, repoRoot, hintedFiles, snapshotMetadataFor(eligibleEdits))
    : null

  const workerWrites = cliRunner ? undefined : []
  let failedSyntaxFiles = []
  let parsedAppliedEdits = null
  let parsedReportedFiles = null
  try {
    const stdout = cliRunner ? await cliRunner(repoRoot, prompt) : await runClaude(repoRoot, prompt, workerWrites)
    const parsed = parseWorkerResult(stdout, eligibleEdits.map(edit => edit.id))
    const reportedFiles = new Map()
    for (const path of parsed.files) {
      const { file, content } = await readSourceFile(repoRoot, path)
      reportedFiles.set(file, content)
    }
    parsedReportedFiles = new Set(reportedFiles.keys())
    const omittedFiles = [...new Set((workerWrites ?? []).filter(write => !write.pending && write.file && !reportedFiles.has(write.file)).map(write => write.file))]
    if (omittedFiles.length) {
      throw Error('Source worker modified file(s) omitted from its report: ' + omittedFiles.join(', '))
    }
    const appliedSet = new Set(parsed.appliedIds)
    const appliedEdits = eligibleEdits.filter(edit => appliedSet.has(edit.id))
    parsedAppliedEdits = appliedEdits
    for (const { pendingColor } of appliedEdits) {
      if (!pendingColor) continue
      const { content } = await readSourceFile(repoRoot, pendingColor.source)
      if (!variableName.test(pendingColor.name) || !declaresVariable(content.replace(/\/\*[\s\S]*?\*\//g, ''), pendingColor.name)) {
        throw Error('Source worker did not publish the pending color definition.')
      }
    }
    let snapshotId = snapshot?.id ?? null

    if (snapshot) {
      const check = await verifySnapshotSyntax(repoRoot, snapshot)
      if (!check.ok) { failedSyntaxFiles = check.failedFiles ?? []; throw Error(check.error) }
      const originals = new Map([...preRunFiles, ...snapshot.files.map(file => [file.path, file.content])])
      // A claimed write to a captured file has a before-image we can check.
      const unchanged = [...reportedFiles].every(([file, content]) => originals.get(file) === content)
      if (unchanged && !parsed.appliedIds.every(id => verifiedSourceLine(id, parsed.alreadyPresent, reportedFiles))) {
        throw Error('Source worker reported applied edits without a change or verified source line.')
      }
      if (!parsed.appliedIds.length || unchanged) {
        for (const original of snapshot.files) {
          const { content } = await readSourceFile(repoRoot, original.path)
          if (content !== original.content) throw Error('Source worker changed a file without reporting the change.')
        }
        await removeSnapshot(stateDir, bindingId, snapshot.id)
        snapshotId = null
      } else {
        const finalized = await finalizeFileSnapshot(stateDir, bindingId, repoRoot, snapshot.id, {
          ...snapshotMetadataFor(appliedEdits), extraFiles: parsed.files, preRunFiles,
          workerWrites: workerWrites ?? literalWorkerWrites(appliedEdits, [...reportedFiles.keys()]),
          traced: Boolean(workerWrites),
        })
        if (!finalized) throw Error('Source snapshot not found while finalizing the worker edit.')
      }
    } else if (parsed.appliedIds.length && stateDir && bindingId) {
      const recorded = await recordAppliedSnapshot(stateDir, bindingId, repoRoot, parsed.files, {
        ...snapshotMetadataFor(appliedEdits), preRunFiles,
        workerWrites: workerWrites ?? literalWorkerWrites(appliedEdits, [...reportedFiles.keys()]),
        traced: Boolean(workerWrites),
      })
      snapshotId = recorded.id
    }

    return { ok: true, appliedIds: parsed.appliedIds, skipped: [...protectedEdits, ...parsed.skipped], files: parsed.files, snapshotId, durationMs: Date.now() - startedAt }
  } catch (error) {
    let reason = error.message
    let reverted = false
    let recoverySnapshotId = null
    if (snapshot) {
      const rollbackEdits = parsedAppliedEdits ?? eligibleEdits
      try {
        let restored = []
        let fullyResolved = true
        try {
          restored = await restoreSnapshotFiles(repoRoot, snapshot, {
            workerWrites: workerWrites ?? literalWorkerWrites(rollbackEdits, snapshot.files.map(file => file.path)),
            reportOnly: !workerWrites,
          })
        } catch (traceError) {
          // For traced CLI runs, exact Edit receipts already match worker-written syntax errors;
          // never blindly overwrite bytes the trace cannot account for. Only fall back for
          // report-only runs on files that both failed syntax and were reported by the worker.
          const brokenSet = new Set(failedSyntaxFiles)
          const brokenEntries = !workerWrites
            ? snapshot.files.filter(file => brokenSet.has(file.path) && (!parsedReportedFiles || parsedReportedFiles.has(file.path)))
            : []
          if (!brokenEntries.length) throw traceError
          restored = await restoreSnapshotFiles(repoRoot, { ...snapshot, files: brokenEntries })
          const others = snapshot.files.filter(file => !brokenSet.has(file.path))
          if (others.length) {
            try {
              const otherRestored = await restoreSnapshotFiles(repoRoot, { ...snapshot, files: others }, {
                workerWrites: literalWorkerWrites(rollbackEdits, others.map(file => file.path)),
                reportOnly: true,
              })
              restored = [...restored, ...otherRestored]
            } catch (otherError) {
              fullyResolved = false
              recoverySnapshotId = snapshot.id
              reason += ' Reverted syntax error in ' + restored.join(', ') + ', but kept snapshot for remaining file(s): ' + otherError.message
            }
          }
        }
        reverted = restored.length > 0
        if (fullyResolved) {
          if (reverted) reason += ' Failed worker changes were reverted.'
          await removeSnapshot(stateDir, bindingId, snapshot.id)
        }
      } catch (recoveryError) {
        recoverySnapshotId = snapshot.id
        reason += ' Source recovery failed: ' + recoveryError.message
      }
    }
    const snapshotted = new Set((snapshot?.files ?? []).map(file => file.path))
    const untrackedEdited = [...new Set((workerWrites ?? []).map(write => write.file).filter(file => file && !snapshotted.has(file)))]
    if (untrackedEdited.length) {
      reason += ' Unsnapshotted file(s) were also modified by the worker: ' + untrackedEdited.join(', ') + '.'
    }
    return { ok: false, error: reason, appliedIds: [], reverted, recoverySnapshotId,
      skipped: [...protectedEdits, ...eligibleEdits.map(edit => ({ id: edit.id, reason }))], snapshotId: null, durationMs: Date.now() - startedAt }
  }
}

// A runner's success message cannot establish that later changes survived Undo.
// Preserve the snapshot and surface the conflict when deterministic reversal fails.
export { popAndRestoreSnapshot as undoSnapshotWithAiFallback } from './source-snapshots.mjs'

export function createSourceApplyManager({ stateDir, onApplied, cliRunner, allowAiFallback } = {}) {
  const jobs = new Map()

  async function startApply(binding, edits, options = {}) {
    if (!edits.length) return { status: 'idle', directAppliedIds: [], queuedCount: 0, snapshotIds: [] }
    if (edits.some(edit => effectProperties.includes(edit.property) && !validEffectRecord(edit))) {
      throw Error('This Effects operation contains an unsupported declaration.')
    }
    if (jobs.get(binding.id)?.status === 'applying') {
      throw Error('A background source apply is already running for this project')
    }

    // Legacy callers can select a sibling by record ID. Journal groups are
    // keyed by their first record, and selecting that key loads all siblings.
    const submitted = new Set(edits.map(edit => edit.id))
    if (edits.some(edit => edit.group && !submitted.has(edit.group))) {
      throw Error('Select the complete grouped operation before applying it to source.')
    }
    const startedAt = Date.now()
    const direct = await applyDirectSourceEdits(binding.source, edits, {
      stateDir,
      bindingId: binding.id,
      protectedDirs: binding.protectedDirs,
      requireFastRefreshSafe: options.requireFastRefreshSafe ?? binding.requireFastRefreshSafe ?? true,
    })
    const directAppliedIds = direct.applied.map(edit => edit.id)
    const terminalSkips = direct.fallback.filter(isTerminalFallback)
    const aiCandidates = direct.fallback.filter(item => !isTerminalFallback(item))
    const aiEnabled = isAiFallbackEnabled(allowAiFallback, options.allowAiFallback, binding.allowAiFallback)
    const snapshotIds = direct.snapshotId ? [direct.snapshotId] : []

    const directCompleted = completedEditIds(edits, directAppliedIds)
    if (directCompleted.length && onApplied) {
      await onApplied(binding, directCompleted, { mode: 'direct', snapshotId: direct.snapshotId })
    }

    const terminalEntries = terminalSkips.map(({ edit, reason }) => ({ id: edit.id, reason }))
    if (!aiEnabled || !aiCandidates.length) {
      const skipped = [
        ...terminalEntries,
        ...aiCandidates.map(({ edit, reason }) => ({
          id: edit.id,
          reason: aiEnabled ? reason : `${reason} (ai-fallback-disabled)`,
        })),
      ]
      const done = {
        jobId: randomUUID(), status: 'applied', directAppliedIds, aiAppliedIds: [],
        appliedIds: directCompleted, skipped, snapshotIds, durationMs: Date.now() - startedAt, error: null,
      }
      jobs.set(binding.id, done)
      return done
    }

    const remaining = aiCandidates.map(item => item.edit)
    const distinctQueued = new Set(remaining.map(edit => edit.group ?? edit.id)).size
    const job = {
      jobId: randomUUID(), status: 'applying', directAppliedIds, aiAppliedIds: [],
      appliedIds: directCompleted, queuedCount: distinctQueued, skipped: [...terminalEntries], snapshotIds,
      durationMs: Date.now() - startedAt, error: null,
    }
    jobs.set(binding.id, job)

    void runFastCliApply(binding.source, remaining, {
      stateDir, bindingId: binding.id, cliRunner, allowAiFallback: aiEnabled, protectedDirs: binding.protectedDirs,
    })
      .then(async result => {
        if (result.snapshotId) job.snapshotIds.push(result.snapshotId)
        job.aiAppliedIds = result.appliedIds ?? []
        job.appliedIds = completedEditIds(edits, [...directAppliedIds, ...job.aiAppliedIds])
        job.skipped = [...terminalEntries, ...(result.skipped ?? [])]
        job.durationMs = Date.now() - startedAt
        if (result.recoverySnapshotId) job.recoverySnapshotId = result.recoverySnapshotId
        const retired = new Set(directCompleted)
        const newlyCompleted = job.appliedIds.filter(id => !retired.has(id))
        if (newlyCompleted.length && onApplied) {
          await onApplied(binding, newlyCompleted, { mode: 'ai-cli', snapshotId: result.snapshotId })
        }
        job.status = result.ok ? 'applied' : 'error'
        job.error = result.ok ? null : result.error
      })
      .catch(error => {
        job.status = 'error'
        job.error = error.message
        job.durationMs = Date.now() - startedAt
      })

    return { ...job }
  }

  function getStatus(bindingId) {
    return jobs.get(bindingId) ?? { status: 'idle', appliedIds: [], snapshotIds: [], skipped: [], error: null }
  }

  return { startApply, getStatus }
}
