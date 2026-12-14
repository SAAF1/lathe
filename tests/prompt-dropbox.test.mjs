import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runClaudeDecipher } from '../scripts/flow/prompt-decipher.mjs'
import { checkVoiceDecipher } from '../scripts/flow/prompt-decipher-io.mjs'
import {
  claudeHookStatus, createCanvasHeartbeat, defaultClaudeSettingsPath, installClaudeHook,
  promptInboxPaths, sweepStaleInbox, uninstallClaudeHook, voiceFeedbackStartupLine,
} from '../scripts/flow/prompt-dropbox.mjs'
import { drainPendingPrompts } from '../scripts/flow/prompt-watcher.mjs'
import { recordVariantFocus } from '../scripts/flow/variant-feedback.mjs'
import { makeTempCanvas } from './support/prompt-canvas.mjs'

test('installClaudeHook preserves existing settings and generated hook.sh enforces active-canvas and recursion gates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lathe-dropbox-hook-'))
  try {
    const stateDir = join(root, 'state')
    const settingsPath = join(root, 'settings.json')
    await writeFile(settingsPath, JSON.stringify({
      theme: 'auto',
      hooks: { UserPromptSubmit: [{ matcher: 'custom', hooks: [{ type: 'command', command: '/bin/true' }] }] },
    }, null, 2))

    const installed = await installClaudeHook({ stateDir, settingsPath })
    assert.equal(installed.ok, true)
    await installClaudeHook({ stateDir, settingsPath }) // idempotent

    const settings = JSON.parse(await readFile(settingsPath, 'utf8'))
    assert.equal(settings.theme, 'auto')
    assert.equal(settings.hooks.UserPromptSubmit.length, 2)

    const paths = promptInboxPaths(stateDir)
    const sample = JSON.stringify({ prompt_id: 'p1', cwd: root, prompt: 'Tighten Amber header' }) + '\n'

    // 1. No active canvas heartbeat -> writes nothing.
    const closed = spawnSync('/bin/sh', [paths.hookScript], { input: sample, encoding: 'utf8' })
    assert.equal(closed.status, 0)
    assert.equal(closed.stdout, '')
    assert.equal((await readdir(paths.pendingDir)).length, 0)

    // 2. Active canvas heartbeat + LATHE_DECIPHER=1 -> recursion guard skips writing.
    const hb = createCanvasHeartbeat(join(root, 'canvas'), { stateDir, appRoot: root, repoRoot: root })
    await hb.refresh()
    const guarded = spawnSync('/bin/sh', [paths.hookScript], {
      input: sample, encoding: 'utf8', env: { ...process.env, LATHE_DECIPHER: '1' },
    })
    assert.equal(guarded.status, 0)
    assert.equal((await readdir(paths.pendingDir)).length, 0)

    // 3. Active canvas heartbeat without recursion guard -> drops one 0600 file.
    const captured = spawnSync('/bin/sh', [paths.hookScript], { input: sample, encoding: 'utf8' })
    assert.equal(captured.status, 0)
    assert.equal(captured.stdout, '')
    const pending = await readdir(paths.pendingDir)
    assert.equal(pending.length, 1)
    const filePath = join(paths.pendingDir, pending[0])
    assert.equal((await stat(filePath)).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(await readFile(filePath, 'utf8')).prompt, 'Tighten Amber header')

    const status = await claudeHookStatus({ stateDir, settingsPath })
    assert.equal(status.installed, true)
    assert.equal(status.activeCanvases, 1)
    assert.equal(status.pendingCount, 1)

    await hb.remove()
    const removed = await uninstallClaudeHook({ stateDir, settingsPath })
    assert.equal(removed.removed, true)
    const after = JSON.parse(await readFile(settingsPath, 'utf8'))
    assert.equal(after.hooks.UserPromptSubmit.length, 1)
    assert.equal(after.hooks.UserPromptSubmit[0].matcher, 'custom')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('drainPendingPrompts atomically claims files across concurrent callers and preserves other-project files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lathe-drain-'))
  try {
    const stateDir = join(root, 'state')
    const repoA = join(root, 'repo-a')
    const repoB = join(root, 'repo-b')
    await mkdir(repoA, { recursive: true })
    await mkdir(repoB, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repoA })
    execFileSync('git', ['init', '-q'], { cwd: repoB })

    const canvasA = await makeTempCanvas(root)
    await recordVariantFocus(canvasA, 'var-a')
    const paths = promptInboxPaths(stateDir)
    await mkdir(paths.pendingDir, { recursive: true })
    await mkdir(paths.claimedDir, { recursive: true })

    await writeFile(join(paths.pendingDir, '01-a.json'), JSON.stringify({
      prompt_id: 'pa1', cwd: repoA, prompt: 'Keep Compact Header cleaner',
    }))
    await writeFile(join(paths.pendingDir, '02-b.json'), JSON.stringify({
      prompt_id: 'pb1', cwd: repoB, prompt: 'Review repo B screen',
    }))

    const [r1, r2] = await Promise.all([
      drainPendingPrompts({ canvasDir: canvasA, appRoot: repoA, stateDir, allowAi: false }),
      drainPendingPrompts({ canvasDir: canvasA, appRoot: repoA, stateDir, allowAi: false }),
    ])
    const combined = [...r1, ...r2]
    assert.equal(combined.length, 1)
    assert.equal(combined[0].status, 'raw-saved')

    // Repo B's fresh file must still be untouched in pending/ for Repo B's canvas.
    const remaining = await readdir(paths.pendingDir)
    assert.deepEqual(remaining, ['02-b.json'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a second idle canvas on the same repo leaves the prompt for the canvas with gestures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lathe-drain-multi-'))
  try {
    const stateDir = join(root, 'state')
    const repo = join(root, 'repo')
    await mkdir(repo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo })
    const active = await makeTempCanvas(join(root, 'active'))
    const idle = await makeTempCanvas(join(root, 'idle'))
    await recordVariantFocus(active, 'var-a')
    for (const canvas of [active, idle]) await createCanvasHeartbeat(canvas, { stateDir, appRoot: repo, repoRoot: repo }).refresh()
    const paths = promptInboxPaths(stateDir)
    await mkdir(paths.pendingDir, { recursive: true })
    await mkdir(paths.claimedDir, { recursive: true })
    await writeFile(join(paths.pendingDir, '01.json'), JSON.stringify({ prompt_id: 'pm1', cwd: repo, prompt: 'This header is loud.' }))

    assert.deepEqual(await drainPendingPrompts({ canvasDir: idle, appRoot: repo, stateDir, allowAi: false }), [])
    assert.deepEqual(await readdir(paths.pendingDir), ['01.json'])
    const [claimed] = await drainPendingPrompts({ canvasDir: active, appRoot: repo, stateDir, allowAi: false })
    assert.equal(claimed.status, 'raw-saved')
    assert.deepEqual(await readdir(paths.pendingDir), [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sweepStaleInbox removes dead or old heartbeats and abandoned claimed files only', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lathe-sweep-'))
  try {
    const stateDir = join(root, 'state')
    const paths = promptInboxPaths(stateDir)
    await mkdir(paths.activeDir, { recursive: true })
    await mkdir(paths.claimedDir, { recursive: true })
    const now = Date.now()
    const beat = (pid, ageMs) => JSON.stringify({ canvasDir: root, pid, updatedAt: new Date(now - ageMs).toISOString() })
    await writeFile(join(paths.activeDir, 'live.json'), beat(process.pid, 10_000))
    await writeFile(join(paths.activeDir, 'old.json'), beat(process.pid, 3 * 60_000))
    await writeFile(join(paths.activeDir, 'dead.json'), beat(2 ** 31 - 2, 1_000))
    await writeFile(join(paths.claimedDir, 'fresh.json'), '{}')
    await writeFile(join(paths.claimedDir, 'abandoned.json'), '{}')
    const old = new Date(now - 11 * 60_000)
    await utimes(join(paths.claimedDir, 'abandoned.json'), old, old)

    assert.deepEqual(await sweepStaleInbox(stateDir, { now }), { active: 2, claimed: 1 })
    assert.deepEqual(await readdir(paths.activeDir), ['live.json'])
    assert.deepEqual(await readdir(paths.claimedDir), ['fresh.json'])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the decipher CLI runs with LATHE_DECIPHER and receives the prompt over stdin', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lathe-cli-'))
  const previous = process.env.INSPECTOR_CLI_BIN
  t.after(async () => {
    if (previous === undefined) delete process.env.INSPECTOR_CLI_BIN
    else process.env.INSPECTOR_CLI_BIN = previous
    await rm(root, { recursive: true, force: true })
  })
  const bin = join(root, 'fake-claude.cjs')
  await writeFile(bin, `#!${process.execPath}
let input = ''
process.stdin.on('data', chunk => { input += chunk }).on('end', () => {
  if (process.env.LATHE_DECIPHER !== '1' || process.argv.some(arg => arg.includes('Huge dictation'))) process.exit(3)
  console.log(JSON.stringify({ result: String(input.length) }))
})
`, { mode: 0o700 })
  process.env.INSPECTOR_CLI_BIN = bin
  const prompt = 'Huge dictation '.repeat(20_000)
  assert.equal(JSON.parse(await runClaudeDecipher(prompt)).result, String(prompt.length))
})

test('defaultClaudeSettingsPath honors CLAUDE_CONFIG_DIR, startup line reports caveats, and checkVoiceDecipher surfaces CLI errors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lathe-voice-check-'))
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
  const prevSettings = process.env.LATHE_CLAUDE_SETTINGS
  t.after(async () => {
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir
    if (prevSettings === undefined) delete process.env.LATHE_CLAUDE_SETTINGS
    else process.env.LATHE_CLAUDE_SETTINGS = prevSettings
    await rm(root, { recursive: true, force: true })
  })
  delete process.env.LATHE_CLAUDE_SETTINGS
  process.env.CLAUDE_CONFIG_DIR = join(root, 'work-claude')
  assert.equal(defaultClaudeSettingsPath(), join(root, 'work-claude', 'settings.json'))

  assert.equal(voiceFeedbackStartupLine({ status: { installed: true, hookExists: true }, allowAi: true, temporary: false }), '[lathe] Voice feedback: ready.')
  const warn = voiceFeedbackStartupLine({ status: { installed: false, hookExists: false }, allowAi: false, temporary: true })
  assert.match(warn, /npm run voice:setup/)
  assert.match(warn, /INSPECTOR_NO_AI=1/)
  assert.match(warn, /temporary canvas/)

  const stateDir = join(root, 'state')
  const settingsPath = join(root, 'settings.json')
  await installClaudeHook({ stateDir, settingsPath })

  const ok = await checkVoiceDecipher({
    stateDir, settingsPath,
    decipherRunner: async () => JSON.stringify({ result: '{"relevant":false,"notes":[],"unplaced":[]}' }),
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.cliOk, true)

  const fail = await checkVoiceDecipher({
    stateDir, settingsPath,
    decipherRunner: async () => {
      const error = Error('Prompt decipher exited with code 1.')
      error.stderr = 'Error: model not allowed on enterprise gateway'
      throw error
    },
  })
  assert.equal(fail.ok, false)
  assert.equal(fail.cliOk, false)
  assert.match(fail.stderrTail, /enterprise gateway/)
})
