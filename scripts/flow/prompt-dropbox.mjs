import { createHash, randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const HOOK_MARKER = 'prompt-inbox/hook.sh'
const ACTIVE_TTL_MS = 60_000
const missing = error => { if (error.code !== 'ENOENT') throw error }

export function promptInboxRoot(stateDir) {
  const base = stateDir || process.env.INSPECTOR_STATE_DIR || join(homedir(), '.localhost-inspector')
  return join(base, 'prompt-inbox')
}

export function promptInboxPaths(stateDir) {
  const root = promptInboxRoot(stateDir)
  return {
    root,
    activeDir: join(root, 'active'),
    pendingDir: join(root, 'pending'),
    claimedDir: join(root, 'claimed'),
    hookScript: join(root, 'hook.sh'),
  }
}

export function defaultClaudeSettingsPath() {
  if (process.env.LATHE_CLAUDE_SETTINGS) return process.env.LATHE_CLAUDE_SETTINGS
  return join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

export function buildHookScript(paths) {
  return [
    '#!/bin/sh',
    '# Managed by Lathe (Localhost Inspector). Exits 0 silently so it never blocks Claude Code.',
    '[ -n "$LATHE_DECIPHER" ] && exit 0',
    `ACTIVE=${shellQuote(paths.activeDir)}`,
    `PENDING=${shellQuote(paths.pendingDir)}`,
    'FRESH=$(/usr/bin/find "$ACTIVE" -maxdepth 1 -name \'*.json\' -mmin -1 2>/dev/null | /usr/bin/head -n 1)',
    '[ -n "$FRESH" ] || exit 0',
    'umask 077',
    '/bin/mkdir -p "$PENDING" 2>/dev/null || exit 0',
    'TS=$(/bin/date -u +%Y%m%dT%H%M%SZ 2>/dev/null || echo 0)',
    'TMP=$(/usr/bin/mktemp "$PENDING/.${TS}-XXXXXX" 2>/dev/null) || exit 0',
    'OUT="$PENDING/${TS}-${TMP##*-}.json"',
    '/bin/cat > "$TMP" 2>/dev/null && /bin/mv -f "$TMP" "$OUT" 2>/dev/null || /bin/rm -f "$TMP" 2>/dev/null',
    'exit 0',
    '',
  ].join('\n')
}

async function writeAtomic(file, text, mode = 0o600) {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const info = await lstat(file).catch(missing)
  if (info && (info.isSymbolicLink() || !info.isFile())) throw Error(`Expected regular file: ${file}`)
  const temp = `${file}.${randomUUID()}`
  try {
    await writeFile(temp, text, { flag: 'wx', mode })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true }).catch(() => {})
  }
}

export async function ensureInboxDirs(stateDir) {
  const paths = promptInboxPaths(stateDir)
  for (const dir of [paths.root, paths.activeDir, paths.pendingDir, paths.claimedDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  }
  await writeAtomic(paths.hookScript, buildHookScript(paths), 0o700)
  await chmod(paths.hookScript, 0o700)
  return paths
}

export function createCanvasHeartbeat(canvasDir, { stateDir, appRoot, repoRoot, pid = process.pid } = {}) {
  const paths = promptInboxPaths(stateDir)
  const id = createHash('sha256').update(canvasDir).digest('hex').slice(0, 16)
  const file = join(paths.activeDir, `${id}.json`)

  async function refresh() {
    await mkdir(paths.activeDir, { recursive: true, mode: 0o700 })
    const record = {
      version: 1,
      canvasDir,
      appRoot: appRoot ?? null,
      repoRoot: repoRoot ?? null,
      pid,
      updatedAt: new Date().toISOString(),
    }
    await writeAtomic(file, JSON.stringify(record) + '\n', 0o600)
  }

  async function remove() {
    await rm(file, { force: true }).catch(() => {})
  }

  return { file, refresh, remove }
}

export async function listFreshActiveCanvases(stateDir, { maxAgeMs = ACTIVE_TTL_MS, now = Date.now() } = {}) {
  const { activeDir } = promptInboxPaths(stateDir)
  const entries = await readdir(activeDir).catch(() => [])
  const fresh = []
  for (const name of entries) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue
    try {
      const parsed = JSON.parse(await readFile(join(activeDir, name), 'utf8'))
      const age = now - Date.parse(parsed?.updatedAt ?? '')
      if (Number.isFinite(age) && age >= -5000 && age <= maxAgeMs && typeof parsed.canvasDir === 'string') {
        fresh.push(parsed)
      }
    } catch { /* Ignore stale or partial heartbeat files. */ }
  }
  return fresh
}

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
}

// Removes heartbeats left by crashed or killed servers, which would otherwise
// keep the hook capturing prompts, and claimed files a crash never released.
export async function sweepStaleInbox(stateDir, { now = Date.now(), heartbeatMaxAgeMs = 2 * 60_000, claimedMaxAgeMs = 10 * 60_000 } = {}) {
  const { activeDir, claimedDir } = promptInboxPaths(stateDir)
  const removed = { active: 0, claimed: 0 }
  for (const name of await readdir(activeDir).catch(() => [])) {
    if (!name.endsWith('.json')) continue
    const file = join(activeDir, name)
    let record = null
    try { record = JSON.parse(await readFile(file, 'utf8')) } catch { /* Partial heartbeat: judge by age below. */ }
    const age = now - Date.parse(record?.updatedAt ?? '')
    if (!(age <= heartbeatMaxAgeMs) || !processAlive(record?.pid)) {
      await rm(file, { force: true }).catch(() => {})
      removed.active++
    }
  }
  for (const name of await readdir(claimedDir).catch(() => [])) {
    const file = join(claimedDir, name)
    const info = await lstat(file).catch(() => null)
    if (info && now - info.mtimeMs > claimedMaxAgeMs) {
      await rm(file, { force: true }).catch(() => {})
      removed.claimed++
    }
  }
  return removed
}

function isLatheHookEntry(entry, hookScript) {
  const list = Array.isArray(entry?.hooks) ? entry.hooks : []
  return list.length === 1 && typeof list[0]?.command === 'string' &&
    (list[0].command.includes(hookScript) || list[0].command.includes(HOOK_MARKER))
}

async function readSettings(settingsPath) {
  const raw = await readFile(settingsPath, 'utf8').catch(missing)
  if (raw === undefined) return {}
  let parsed
  try { parsed = JSON.parse(raw) } catch { throw Error(`Settings file contains invalid JSON: ${settingsPath}`) }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Error(`Expected a JSON object in ${settingsPath}`)
  }
  return parsed
}

export async function installClaudeHook({ stateDir, settingsPath = defaultClaudeSettingsPath() } = {}) {
  const paths = await ensureInboxDirs(stateDir)
  const settings = await readSettings(settingsPath)
  const hooks = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
    ? { ...settings.hooks }
    : {}
  const existing = Array.isArray(hooks.UserPromptSubmit) ? hooks.UserPromptSubmit : []
  const kept = existing.filter(entry => !isLatheHookEntry(entry, paths.hookScript))
  const entry = {
    matcher: '',
    hooks: [{ type: 'command', command: `/bin/sh ${shellQuote(paths.hookScript)}`, timeout: 5 }],
  }
  hooks.UserPromptSubmit = [...kept, entry]
  await writeAtomic(settingsPath, JSON.stringify({ ...settings, hooks }, null, 2) + '\n', 0o600)
  return { ok: true, installed: true, settingsPath, hookScript: paths.hookScript, inboxDir: paths.root }
}

export async function uninstallClaudeHook({ stateDir, settingsPath = defaultClaudeSettingsPath() } = {}) {
  const paths = promptInboxPaths(stateDir)
  const settings = await readSettings(settingsPath)
  const existing = Array.isArray(settings.hooks?.UserPromptSubmit) ? settings.hooks.UserPromptSubmit : []
  const kept = existing.filter(entry => !isLatheHookEntry(entry, paths.hookScript))
  const removed = existing.length - kept.length
  if (removed > 0) {
    const nextHooks = { ...settings.hooks }
    if (kept.length) nextHooks.UserPromptSubmit = kept
    else delete nextHooks.UserPromptSubmit
    const next = { ...settings }
    if (Object.keys(nextHooks).length) next.hooks = nextHooks
    else delete next.hooks
    await writeAtomic(settingsPath, JSON.stringify(next, null, 2) + '\n', 0o600)
  }
  return { ok: true, removed: removed > 0, settingsPath }
}

export async function claudeHookStatus({ stateDir, settingsPath = defaultClaudeSettingsPath() } = {}) {
  const paths = promptInboxPaths(stateDir)
  const settings = await readSettings(settingsPath).catch(() => ({}))
  const existing = Array.isArray(settings.hooks?.UserPromptSubmit) ? settings.hooks.UserPromptSubmit : []
  const installed = existing.some(entry => isLatheHookEntry(entry, paths.hookScript))
  const hookExists = Boolean(await lstat(paths.hookScript).catch(() => null))
  const activeCanvases = await listFreshActiveCanvases(stateDir)
  const pending = (await readdir(paths.pendingDir).catch(() => [])).filter(name => name.endsWith('.json') && !name.startsWith('.'))
  return {
    installed,
    hookExists,
    hookScript: paths.hookScript,
    settingsPath,
    inboxDir: paths.root,
    activeCanvases: activeCanvases.length,
    pendingCount: pending.length,
  }
}

export function voiceFeedbackStartupLine({ status, allowAi = true, temporary = false } = {}) {
  const notes = []
  if (!status?.installed || !status?.hookExists) notes.push('hook not installed — run npm run voice:setup')
  if (!allowAi) notes.push('AI off (INSPECTOR_NO_AI=1) — prompts saved raw')
  if (temporary) notes.push('temporary canvas — notes are deleted on exit')
  return notes.length ? `[lathe] Voice feedback: ${notes.join('; ')}.` : '[lathe] Voice feedback: ready.'
}
