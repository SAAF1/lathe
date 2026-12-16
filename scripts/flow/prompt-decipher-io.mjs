// Disk and process I/O for the prompt decipher: bookmark state, private
// transcripts, the canvas target index, and the one-shot Claude CLI call.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveClaudeBinary } from '../../source-apply-worker.mjs'
import { listVariantContexts } from './context-docs.mjs'
import { resolveScreenStore, SCREEN_PREFIX } from './official-screen-marks.mjs'
import { parseDecipherJson } from './prompt-decipher-format.mjs'
import { claudeHookStatus } from './prompt-dropbox.mjs'
import { listScreenFeedback, readVariantMarks } from './variant-marks.mjs'

const STATE_FILE = 'voice-capture-state.json'
const TRANSCRIPTS_DIR = 'voice-transcripts'
const MAX_PROCESSED_IDS = 500
const missing = error => { if (error.code !== 'ENOENT') throw error }

async function writeJsonAtomic(file, data) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const info = await lstat(file).catch(missing)
  if (info && (info.isSymbolicLink() || !info.isFile())) throw Error(`Expected regular file: ${file}`)
  const temp = `${file}.${randomUUID()}`
  try {
    await writeFile(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

const emptyState = () => ({ version: 1, lastEventId: null, lastEventAt: null, processedPromptIds: [] })

export async function readVoiceCaptureState(canvasDir) {
  const raw = await readFile(join(canvasDir, STATE_FILE), 'utf8').catch(missing)
  if (!raw) return emptyState()
  try {
    const parsed = JSON.parse(raw)
    return {
      version: 1,
      lastEventId: typeof parsed?.lastEventId === 'string' ? parsed.lastEventId : null,
      lastEventAt: typeof parsed?.lastEventAt === 'string' ? parsed.lastEventAt : null,
      processedPromptIds: Array.isArray(parsed?.processedPromptIds) ? parsed.processedPromptIds.filter(id => typeof id === 'string') : [],
    }
  } catch {
    return emptyState()
  }
}

export async function saveVoiceCaptureState(canvasDir, state) {
  const trimmed = {
    version: 1,
    lastEventId: state.lastEventId ?? null,
    lastEventAt: state.lastEventAt ?? null,
    processedPromptIds: state.processedPromptIds.slice(-MAX_PROCESSED_IDS),
  }
  await writeJsonAtomic(join(canvasDir, STATE_FILE), trimmed)
  return trimmed
}

// Transcripts hold verbatim speech, so the folder ignores itself in any repo.
export async function saveVoiceTranscript(canvasDir, record) {
  const dir = join(canvasDir, TRANSCRIPTS_DIR)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(join(dir, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  await writeJsonAtomic(join(dir, `${record.at.replace(/[:.]/g, '-')}-${record.id.slice(0, 8)}.json`), record)
}

export async function listVoiceTranscripts(canvasDir, { limit = 20 } = {}) {
  const dir = join(canvasDir, TRANSCRIPTS_DIR)
  const names = (await readdir(dir).catch(() => [])).filter(name => name.endsWith('.json') && !name.startsWith('.')).sort().reverse()
  const records = []
  for (const name of names.slice(0, limit)) {
    try { records.push(JSON.parse(await readFile(join(dir, name), 'utf8'))) } catch { /* Ignore corrupt record. */ }
  }
  return records
}

// `gestureIds` adds official screens a gesture touched before any feedback was saved on them.
export async function loadCanvasTargetIndex(canvasDir, { gestureIds = [] } = {}) {
  const [contexts, screens, rawSketches] = await Promise.all([
    listVariantContexts(canvasDir).catch(() => ({ items: [] })),
    listScreenFeedback(canvasDir).catch(() => []),
    readFile(join(canvasDir, 'sketches.json'), 'utf8').catch(() => null),
  ])
  const variants = new Map()
  const marksByVariant = new Map()
  for (const item of contexts.items ?? []) {
    if (item.kind === 'flow') continue
    variants.set(item.id, { id: item.id, label: item.label, section: item.section })
    const doc = await readVariantMarks(canvasDir, item.id).catch(() => null)
    marksByVariant.set(item.id, { marks: doc?.marks ?? [], comments: doc?.comments ?? [] })
  }
  // Official mapped screens are targets too, named by label and route.
  for (const screen of screens) {
    variants.set(screen.id, { id: screen.id, label: screen.label, section: null, route: screen.route, official: true,
      ...(screen.detached && { detached: true }) })
    marksByVariant.set(screen.id, { marks: screen.marks ?? [], comments: screen.comments ?? [] })
  }
  for (const id of new Set(gestureIds)) {
    if (variants.has(id) || typeof id !== 'string' || !id.startsWith(SCREEN_PREFIX)) continue
    const store = await resolveScreenStore(canvasDir, id).catch(() => null)
    if (!store) continue
    variants.set(id, { id, label: store.entry.label, section: null, route: store.entry.route, official: true })
    marksByVariant.set(id, { marks: [], comments: [] })
  }
  const sketches = new Map()
  if (rawSketches) {
    try {
      for (const obj of JSON.parse(rawSketches)?.objects ?? []) {
        if (obj?.id) sketches.set(obj.id, { id: obj.id, kind: obj.kind, callsign: obj.callsign ?? null, text: obj.text ?? null })
      }
    } catch { /* Ignore unreadable sketches.json. */ }
  }
  return { variants, marksByVariant, sketches }
}

// The prompt goes over stdin, so long dictations never hit argv limits.
// LATHE_DECIPHER keeps this call from re-entering the drop-box hook.
export async function runClaudeDecipher(promptText, { timeoutMs = 45_000, model = process.env.INSPECTOR_FAST_MODEL || 'haiku' } = {}) {
  const bin = await resolveClaudeBinary()
  const child = spawn(bin, [
    '-p', '--model', model, '--no-session-persistence',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', '', '--output-format', 'json',
  ], {
    cwd: tmpdir(),
    env: { ...process.env, LATHE_DECIPHER: '1' },
    timeout: timeoutMs,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048) })
  child.stdin.on('error', () => {}) // A child that exits early closes the pipe; close reports why.
  child.stdin.end(promptText)
  return new Promise((done, fail) => {
    child.once('error', fail)
    child.once('close', (code, signal) => {
      if (code === 0 && !child.killed) return done(stdout)
      const error = Error(child.killed ? 'Prompt decipher timed out.' : `Prompt decipher exited with ${signal ?? 'code ' + code}.`)
      error.stderr = stderr
      fail(error)
    })
  })
}

// One short line for logs and records: never prompt text or CLI output.
export function sanitizeDecipherError(error) {
  if (error?.code === 'ENOENT') return 'Claude CLI not found.'
  if (error instanceof SyntaxError || /relevant field/.test(error?.message ?? '')) return 'Decipher returned invalid JSON.'
  const message = String(error?.message ?? '')
  return /^Prompt decipher (timed out|exited with [\w ]+)\.$/.test(message) ? message : 'Prompt decipher failed.'
}

const CHECK_PROMPT = 'Reply with ONLY this exact JSON and no other text: {"relevant":false,"notes":[],"unplaced":[]}'

// Proves the installed hook and the live Claude CLI (binary, auth, flags, model)
// using fixed synthetic text so returning the CLI's stderr tail never leaks user speech.
export async function checkVoiceDecipher({ stateDir, settingsPath, decipherRunner = runClaudeDecipher } = {}) {
  const status = await claudeHookStatus({ stateDir, settingsPath })
  const cliBin = await resolveClaudeBinary()
  const model = process.env.INSPECTOR_FAST_MODEL || 'haiku'
  const result = {
    ok: false,
    installed: status.installed,
    hookExists: status.hookExists,
    settingsPath: status.settingsPath,
    cliBin,
    model,
    cliOk: false,
  }
  try {
    parseDecipherJson(await decipherRunner(CHECK_PROMPT, { model, timeoutMs: 30_000 }))
    result.cliOk = true
  } catch (error) {
    result.error = sanitizeDecipherError(error)
    const stderrTail = String(error?.stderr ?? '').trim().slice(-400)
    if (stderrTail) result.stderrTail = stderrTail
    result.hint = error?.code === 'ENOENT'
      ? 'Install Claude Code CLI and sign in, or set INSPECTOR_CLI_BIN.'
      : 'Verify `claude` is signed in and accepts the configured model (override with INSPECTOR_FAST_MODEL / INSPECTOR_DEEP_MODEL if needed).'
  }
  if (!result.installed || !result.hookExists) {
    result.hint = result.hint
      ? `${result.hint} Also run npm run voice:setup to install the hook.`
      : 'Hook is not installed. Run npm run voice:setup.'
  }
  result.ok = Boolean(result.installed && result.hookExists && result.cliOk)
  return result
}
