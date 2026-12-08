import { execFile, fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { listenerPids, singleListener } from '../../local-listener.mjs'
import { candidateList, resolveWebAppRoot } from './setup.mjs'

const exec = promisify(execFile)
const helper = fileURLToPath(new URL('../../local-helper.mjs', import.meta.url))
const proxy = fileURLToPath(new URL('./proxy-host.mjs', import.meta.url))
export const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"

export function proxyCommand(url, app, repo) {
  return 'npm run open -- ' + url + ' --app ' + (app ? quote(app) : '<dir>') +
    (repo && repo !== app ? ' --repo ' + quote(repo) : '')
}

async function projectFor(url, app, repo) {
  const repoRoot = repo && await realpath(repo)
  if (app) return { appRoot: await realpath(app), repoRoot }
  let cwd
  try {
    cwd = (await singleListener(url.port || '80')).cwd
    if (cwd === '/' || cwd === await realpath(homedir()) ||
        !['package.json', '.git', 'index.html'].some(name => existsSync(join(cwd, name)))) {
      throw Error('The listening process working directory does not identify a project: ' + cwd)
    }
  } catch (error) {
    throw Error(error.message + '\nSpecify the app folder with ' + proxyCommand(url.origin, null, repoRoot))
  }
  const entry = await resolveWebAppRoot(cwd)
  if (entry.isMonorepo && entry.candidates.length !== 1) {
    const reason = entry.candidates.length ? candidateList(entry) : 'Could not identify a web app in ' + cwd
    throw Error(reason + '\nSpecify the app folder with ' + proxyCommand(url.origin, null, repoRoot ?? cwd))
  }
  const appRoot = await realpath(entry.appRoot)
  return { appRoot, repoRoot: repoRoot ?? (cwd !== appRoot ? cwd : undefined) }
}

export async function launchProxy(url, { app, repo, port, noAi }) {
  const { appRoot, repoRoot } = await projectFor(url, app, repo)
  if ((await listenerPids(port)).length) throw Error('Port ' + port + ' is already in use. Choose another --port.')
  const id = createHash('sha256').update(appRoot).digest('hex').slice(0, 16)
  const state = join(process.env.INSPECTOR_STATE_DIR || join(homedir(), '.localhost-inspector'), 'projects', id)
  await mkdir(state, { recursive: true, mode: 0o700 })
  const flags = noAi ? ['--no-ai'] : []
  const target = url.port || '80'
  const children = new Map()
  const controller = new AbortController()
  let failure
  const stopped = new Promise(done => controller.signal.addEventListener('abort', done, { once: true }))
  function stop() {
    if (controller.signal.aborted) return
    controller.abort()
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
    const bind = [helper, state, 'bind', target, appRoot, ...(repoRoot ? ['--repo', repoRoot] : []), noAi ? '--no-ai' : '--allow-ai']
    await exec(process.execPath, bind, { signal: controller.signal }).catch(error => {
      if (!controller.signal.aborted) throw Error(error.stderr?.trim() || error.message)
    })
    controller.signal.throwIfAborted()
    const listening = await start(helper, [state, 'serve', ...flags], { ...process.env, INSPECTOR_HELPER_PORT: '0' })
    const host = await start(proxy, ['--target', target, '--state', state, '--helper-port', String(listening.port),
      '--listen', String(port), '--listen-host', '127.0.0.1', ...flags])
    console.log(JSON.stringify({ ok: true, mode: 'proxy', url: host.origin, port, targetUrl: url.origin, appRoot,
      reused: false, editingPosture: { aiFallback: noAi ? 'disabled' : 'allowed', directSourceWrite: 'disabled' } }))
    await stopped
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally {
    stop()
    await Promise.all(children.values())
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, stop)
  }
  if (failure) throw failure
}
