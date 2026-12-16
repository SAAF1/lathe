import { execFile, fork, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { listenerPids, singleListener } from '../../local-listener.mjs'
import { setTimeout as delay } from 'node:timers/promises'
export { enclosingProxyRepo } from './repo-config.mjs'
import { privateRepoState } from './repo-config.mjs'
import { validateMap } from './map-validate.mjs'
import { flowPath } from './flow-path.mjs'
import { prepareEmptyCanvas, prepareStreamingCanvas, spawnStreamingMap, watchStreamingMap } from './stream-canvas.mjs'

const exec = promisify(execFile)
const helper = fileURLToPath(new URL('../../local-helper.mjs', import.meta.url))
const proxy = fileURLToPath(new URL('./proxy-host.mjs', import.meta.url))
export const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"

// An intentional launch refusal: open.mjs prints { ok: false, code, message, fix, intentional: true } on stderr.
export const guardrail = (code, message, fix) => Object.assign(Error(message), { code, fix, intentional: true })

// What a launched host can edit, for agents reading the ready line.
export function capabilities(mode, directSourceWrite) {
  return mode === 'proxy' || mode === 'proxy-canvas' ? { componentProps: true, directSourceWrite }
    : { componentProps: false, directSourceWrite, reason: mode + ' has no source lookup; use proxy for React 19 or third-party component props' }
}

export function proxyCommand(url, app, repo) {
  return 'npm run open -- ' + url + ' --app ' + (app ? quote(app) : '<dir>') +
    (repo && repo !== app ? ' --repo ' + quote(repo) : '')
}

export async function listenerRoot(url) {
  try {
    const { cwd } = await singleListener(url.port || '80')
    if (cwd === '/' || cwd === await realpath(homedir()) ||
        !['package.json', '.git', 'index.html'].some(name => existsSync(join(cwd, name)))) {
      throw Error('The listening process working directory does not identify a project: ' + cwd)
    }
    return cwd
  } catch (error) {
    throw Error(error.message + '\nSpecify the app folder with ' + proxyCommand(url.origin, null))
  }
}

export async function launchProxy(url, { entry, state, config, values, port, noAi = false }) {
  const { appRoot, repoRoot } = entry
  const publicUrl = new URL(config.url || 'http://127.0.0.1:' + port)
  publicUrl.port = String(port)
  if (Number(url.port || 80) === port) throw Error('The upstream and public proxy must use different ports')
  if (values['page-only'] && (values.canvas || values.stream))
    throw Error('--page-only cannot be combined with --canvas or --stream.')
  // Guardrail: see docs/decisions/sandbox-declarative.md
  if (values['page-only'] && config.sandbox) throw guardrail('SANDBOX_NEEDS_CANVAS', 'Sandbox mode runs only in the Proxy-Canvas; --page-only would forward API calls unstubbed.',
    'Open without --page-only, or remove sandbox: node scripts/flow/config-cli.mjs <repo> unset sandbox')
  // Guardrail: see docs/decisions/stable-default-port.md
  if ((await listenerPids(port)).length) throw guardrail('PORT_IN_USE', 'Port ' + port + ' is already in use. Choose another --port.',
    'Stop the process on port ' + port + ' or pass --port <free port>. Inspector never picks a random port.')
  const { canvasProject, linkedCanvas } = await import('./canvas.mjs')
  let canvas = values['page-only'] ? null : (values.canvas ?? await linkedCanvas(appRoot))
  let temporaryCanvas = null
  let streaming = false
  if (canvas) {
    if (values.stream && !existsSync(join(canvas, 'map.json'))) {
      await mkdir(canvas, { recursive: true })
      canvas = await realpath(canvas)
      await prepareStreamingCanvas(appRoot, publicUrl.origin, canvas)
      streaming = true
    } else {
      canvas = await realpath(canvas)
      if (!await canvasProject(canvas)) throw Error('Proxy-Canvas requires an initialized canvas')
      validateMap(JSON.parse(await readFile(join(canvas, 'map.json'), 'utf8')))
    }
  }
  await mkdir(state, { recursive: true, mode: 0o700 })
  const flags = noAi ? ['--no-ai'] : []
  const target = url.port || '80'
  // An older monorepo launch used the app folder as its private key. Never
  // silently fork an existing journal when switching the entry point to its repo.
  const legacy = privateRepoState(appRoot)
  if (legacy !== state && existsSync(join(legacy, 'bindings.json'))) {
    const bindingOrigin = 'http://127.0.0.1:' + target
    const bindings = JSON.parse(await readFile(join(legacy, 'bindings.json'), 'utf8'))
    if (bindings[bindingOrigin]?.source === appRoot) throw Error('This app already has an upstream journal in ' + legacy +
      '. Open the app directory to use it, or reconcile it with the repo state in ' + state + ' before connecting.')
  }
  // The helper serializes its own writes. Two helper processes for this binding
  // would each be able to accept the same revision. OS locks clear on exit.
  const { DatabaseSync } = await import('node:sqlite')
  const lock = new DatabaseSync(join(state, 'upstream-' + target + '.lock'))
  try { lock.exec('BEGIN IMMEDIATE') } catch (error) {
    lock.close()
    if (error.errcode !== 5) throw error
    throw guardrail('PROXY_ALREADY_RUNNING', 'A proxy already owns the helper for upstream port ' + target + '. Use its public URL or stop it before reopening.',
      'Use the running proxy\'s public URL, or stop that open command first.')
  }
  const children = new Map()
  const controller = new AbortController()
  let appProcess, appClosed, mapper, mapperClosed
  let failure
  const stopped = new Promise(done => controller.signal.addEventListener('abort', done, { once: true }))
  function stop() {
    if (controller.signal.aborted) return
    controller.abort()
    mapper?.kill('SIGTERM')
    if (appProcess?.pid) {
      appProcess.stderr?.destroy()
      try { process.kill(-appProcess.pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') throw error }
    }
    for (const child of children.keys()) child.kill('SIGTERM')
  }
  async function start(file, args, env) {
    const child = fork(file, args, { env, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const closed = new Promise(done => {
      child.once('error', error => { failure ??= error; stop() })
      child.once('close', (code, signal) => {
        children.delete(child)
        if (!controller.signal.aborted) {
          failure = Error((file === helper ? 'Helper' : 'Proxy') + ' exited unexpectedly (' + (signal ?? code) + ')')
          stop()
        }
        done()
      })
    })
    children.set(child, closed)
    const listening = await Promise.race([new Promise(done => child.once('message', done)), stopped])
    controller.signal.throwIfAborted()
    return listening
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop)
  try {
    if (!canvas && (values.stream || !values['page-only'])) {
      // Guardrail: see docs/decisions/proxy-canvas-default.md
      // No saved canvas: open the workspace on a temporary canvas (sketches and feedback end with this run, edits
      // stay in the helper journal). The app's own page stays at / for sign-in pages that refuse frames.
      temporaryCanvas = await mkdtemp(join(tmpdir(), 'inspector-proxy-canvas-'))
      canvas = await realpath(temporaryCanvas)
      if (values.stream) {
        await prepareStreamingCanvas(appRoot, publicUrl.origin, canvas)
        streaming = true
      } else await prepareEmptyCanvas(canvas, { projectName: basename(appRoot), origin: publicUrl.origin })
    }
    if (config.start && !(await listenerPids(target)).length) {
      controller.signal.throwIfAborted()
      let startStderr = ''
      appProcess = spawn(config.start, { shell: true, detached: true, cwd: appRoot,
        env: { ...process.env, PORT: target }, stdio: ['ignore', 'ignore', 'pipe'] })
      appProcess.stderr?.setEncoding('utf8')
      appProcess.stderr?.on('data', chunk => { startStderr = (startStderr + chunk).slice(-2000) })
      appClosed = new Promise(done => {
        appProcess.once('error', () => { failure = Error('Could not launch the configured start command'); stop() })
        appProcess.once('close', () => {
          if (!controller.signal.aborted) {
            const detail = startStderr.trim().split(/\r?\n/).slice(-5).join('\n')
            failure = Error('The configured start command exited' + (detail ? ':\n' + detail : ''))
            stop()
          }
          done()
        })
      })
      const deadline = Date.now() + 45000
      while (!controller.signal.aborted) {
        if ((await listenerPids(target)).length) break
        if (Date.now() >= deadline) throw Error('The start command did not listen on upstream port ' + target + ' within 45 seconds')
        await delay(200)
      }
    }
    controller.signal.throwIfAborted()
    const bind = [helper, state, 'bind', target, appRoot, ...(repoRoot !== appRoot ? ['--repo', repoRoot] : []), ...(noAi ? ['--no-ai'] : [])]
    // Distinct upstreams in one repo share bindings.json during setup.
    const registry = new DatabaseSync(join(state, 'bindings.lock'))
    try {
      registry.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE')
      await exec(process.execPath, bind, { signal: controller.signal }).catch(error => {
        if (!controller.signal.aborted) throw Error(error.stderr?.trim() || error.message)
      })
    } finally { registry.close() }
    controller.signal.throwIfAborted()
    const listening = await start(helper, [state, 'serve', ...flags], { ...process.env, INSPECTOR_HELPER_PORT: '0' })
    // Guardrail: see docs/decisions/direct-write-opt-in.md
    const allowDirectWrite = Boolean(values['allow-direct-write'])
    const helperPort = String(listening.port)
    const host = canvas ? await start(fileURLToPath(new URL('./serve.mjs', import.meta.url)),
      ['--proxy', appRoot, String(port), canvas], { ...process.env, INSPECTOR_PROXY_URL: publicUrl.origin,
        INSPECTOR_UPSTREAM_PORT: target, INSPECTOR_CANVAS_HELPER_STATE: state, INSPECTOR_HELPER_PORT: helperPort,
        INSPECTOR_NO_AI: noAi ? '1' : '0', INSPECTOR_ALLOW_DIRECT_WRITE: allowDirectWrite ? '1' : '0',
        INSPECTOR_TEMPORARY_CANVAS: temporaryCanvas ? '1' : '0',
        INSPECTOR_SKIP_CAPTURE: '1', INSPECTOR_STORYBOOK_URLS: JSON.stringify(config.storybook ?? null),
        INSPECTOR_COMPONENTS_URL: config.componentsUrl ?? '' })
      : await start(proxy, ['--target', target, '--state', state, '--helper-port', helperPort,
        '--listen', String(port), '--listen-host', publicUrl.hostname, ...(allowDirectWrite ? ['--allow-direct-write'] : []), ...(noAi ? ['--no-ai'] : [])])
    if (streaming) {
      mapper = spawnStreamingMap(appRoot, url.origin, canvas, { data: values.data, bootstrapUrl: values['bootstrap-url'] })
      mapperClosed = watchStreamingMap(mapper, canvas, () => controller.signal.aborted)
    }
    const mode = canvas ? 'proxy-canvas' : 'proxy'
    console.log(JSON.stringify({ ok: true, mode,
      url: canvas ? host.origin + flowPath : host.origin, ...(canvas && { canvas }),
      ...(temporaryCanvas ? { temporary: true, pageUrl: host.origin + '/' } : {}), port, targetUrl: url.origin, appRoot,
      reused: false, editingPosture: { aiFallback: noAi ? 'disabled' : 'allowed', directSourceWrite: allowDirectWrite ? 'allowed' : 'disabled' },
      capabilities: capabilities(mode, allowDirectWrite) }))
    await stopped
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally {
    stop()
    await Promise.all([...children.values(), appClosed, mapperClosed])
    lock.close()
    if (temporaryCanvas) await rm(temporaryCanvas, { recursive: true, force: true })
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, stop)
  }
  if (failure) throw failure
}
