import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { probeCanvas, loopbackUrl } from './canvas-probe.mjs'
import { validateMap } from './map-validate.mjs'
import { capabilities, enclosingProxyRepo, guardrail, launchProxy, listenerRoot, proxyCommand, quote } from './open-proxy.mjs'
import { formatReadiness, inspectReadiness } from './readiness.mjs'
import { loadRepoConfig } from './repo-config.mjs'
import { signInOnce } from './sign-in.mjs'
import { prepareEmptyCanvas, prepareStreamingCanvas, spawnStreamingMap, watchStreamingMap } from './stream-canvas.mjs'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const hash = path => createHash('sha256').update(path).digest('hex')
// The repo a failed launch was configuring, for the readiness readout after its error.
let checkedRepo = null
// directSourceWrite is null when reusing a running server whose launch flags are unknown.
function ready(host, canvas, reused, directSourceWrite = null) {
  console.log(JSON.stringify({ ok: true, mode: host.mode, url: host.url,
    port: Number(new URL(host.url).port || 80), canvas, reused, editingPosture: host.editingPosture,
    capabilities: capabilities(host.mode, directSourceWrite) }))
}

function networkCause(error) {
  const cause = error.cause ?? error
  return cause.errors?.find(item => item.code !== 'ECONNREFUSED') ?? cause.errors?.[0] ?? cause
}

export function probeError(error, host) {
  const cause = networkCause(error)
  if (cause.code === 'ECONNREFUSED') return 'Nothing is listening on ' + host + '. Start the app and check its port.'
  if (['EACCES', 'EPERM'].includes(cause.code)) return 'Cannot connect to ' + host + '. A sandbox or firewall may be blocking the localhost port.'
  if (['TimeoutError', 'AbortError'].includes(cause.name) || cause.code === 'ETIMEDOUT') return 'Timed out waiting for ' + host + ' to respond.'
  if (/^HPE_|^UND_ERR_SOCKET$|^ECONNRESET$/.test(cause.code) || cause.message === 'bad port') return host + ' did not return a usable HTTP response. Check the app URL and port.'
  return 'Could not connect to ' + host + ': ' + [cause.code, cause.message].filter(Boolean).join(' ')
}

async function openUrl(target, values) {
  const url = loopbackUrl(target)
  const signal = AbortSignal.timeout(5000)
  let lastError
  // Keep the supplied origin for the canvas identity check. A local app may
  // listen on just one address family, even when the user typed 127.0.0.1.
  const port = url.port || '80'
  const origins = new Set([url.origin, 'http://127.0.0.1:' + port, 'http://[::1]:' + port])
  for (const origin of origins) {
    try {
      const host = await probeCanvas(origin, signal)
      signal.throwIfAborted()
      if (host) {
        if ((values.canvas && host.canvasId !== hash(await realpath(values.canvas))) ||
            (values.app && host.project !== hash(await realpath(resolve(values.repo || '.', values.app)))))
          throw guardrail('DIFFERENT_PROJECT_ON_PORT', 'The running canvas belongs to a different project or canvas.',
            'Stop the server on ' + url.host + ' or open this project on another --port.')
        return ready(host, null, true)
      }
      lastError = null
      break
    } catch (error) {
      if (error?.intentional) throw error
      lastError = error
      if (networkCause(error).code !== 'ECONNREFUSED') break
    }
  }
  if (values.upstream !== undefined && Number(values.upstream) !== Number(port))
    throw Error('The positional upstream URL and --upstream must name the same port')
  const canStart = lastError && networkCause(lastError).code === 'ECONNREFUSED' && (values.repo || values.app)
  if (lastError && !canStart) throw Error(probeError(lastError, url.host))
  const inferredApp = values.repo || values.app ? undefined : await listenerRoot(url)
  const root = values.repo ?? await enclosingProxyRepo(values.app ?? inferredApp)
  const app = values.app ? (values.repo ? values.app : resolve(values.app)) : undefined
  const detectedApp = inferredApp && inferredApp !== root ? inferredApp : undefined
  const loaded = await loadRepoConfig(root, { ...values, app, upstream: port }, { proxy: true, detectedApp })
  if (lastError && !loaded.config.start) throw Error(probeError(lastError, url.host))
  return openProxy(url, loaded, values)
}

function openProxy(url, loaded, values) {
  const port = listenPort({ port: values.port ?? (loaded.config.url && new URL(loaded.config.url).port) })
  return launchProxy(url, { ...loaded, values, port, noAi: disableAi(values) })
}

const startupTimeoutMs = 45000

// Separates a canvas server that crashed from one that never answered, and points at Proxy Canvas,
// which attaches to the app started the usual way instead of running it inside the Inspector's Vite host.
export function startupFailure({ port, code = null, signal = null, appRoot, repoRoot }) {
  const exited = code !== null || signal !== null
  const problem = exited
    ? 'The canvas server exited during startup (' + (signal ? 'signal ' + signal : 'exit code ' + code) + '). Its error output is above.'
    : 'The canvas server timed out after ' + startupTimeoutMs / 1000 + ' seconds without becoming ready on port ' + port + '.'
  return problem + '\nYou can still use Proxy Canvas: start your app the way you normally do, then attach to it with\n  ' +
    proxyCommand('http://localhost:<port>', appRoot, repoRoot)
}

function listenPort(values) {
  const port = Number(values.port ?? 5485)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Supply a port between 1 and 65535')
  return port
}

// Guardrail: see docs/decisions/ai-on-by-default.md
const disableAi = values => Boolean(values['no-ai']) || process.env.INSPECTOR_NO_AI === '1'

function installCommand(entry) {
  const { repoRoot } = entry
  const manager = entry.packageManager?.split('@')[0] ??
    (existsSync(join(repoRoot, 'pnpm-lock.yaml')) ? 'pnpm' : existsSync(join(repoRoot, 'yarn.lock')) ? 'yarn' : 'npm')
  const command = manager === 'npm' && existsSync(join(repoRoot, 'package-lock.json')) ? 'npm ci' : manager + ' install'
  return 'cd ' + quote(repoRoot) + ' && ' + command
}

async function run() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    url: { type: 'string' }, upstream: { type: 'string' }, start: { type: 'string' },
    storybook: { type: 'string', multiple: true }, build: { type: 'string' }, api: { type: 'string' }, data: { type: 'string' },
    'approve-commands': { type: 'boolean' }, 'allow-direct-write': { type: 'boolean' }, stream: { type: 'boolean' },
    'bootstrap-url': { type: 'string' }, check: { type: 'boolean' }, json: { type: 'boolean' },
    'sign-in': { type: 'string' }, headless: { type: 'boolean' }, 'page-only': { type: 'boolean' },
    app: { type: 'string' }, repo: { type: 'string' }, canvas: { type: 'string' }, port: { type: 'string' }, 'no-ai': { type: 'boolean' },
  } })
  if (positionals.length !== 1) throw Error('Usage: open <app-dir | url> [--app <dir>] [--repo <dir>] [--canvas <dir>] [--port <port>] [--stream] [--page-only] [--allow-direct-write] | open <repo> --check [--json] | open <repo> --sign-in <url> --data synthetic')
  if (values.build) values.build = JSON.parse(values.build)
  if (/^\s*[\[{]/.test(values.api ?? '')) values.api = JSON.parse(values.api)
  // --data synthetic is an explicit override; child servers and captures inherit it.
  if (values.data !== undefined && values.data !== 'synthetic') throw Error("Expected --data synthetic")
  if (values.data) process.env.INSPECTOR_DATA = values.data
  const [target] = positionals
  if (values.check || values['sign-in']) {
    if (/^\w+:\/\//.test(target)) throw Error('--check and --sign-in take the repo folder, not a URL')
    if (values['sign-in']) return signInOnce(values.repo ?? target, values['sign-in'], { data: values.data, headless: values.headless })
    const result = await inspectReadiness(values.repo ?? target, { app: values.app, port: values.port })
    console.log(values.json ? JSON.stringify(result, null, 2) : formatReadiness(result))
    if (!result.ok) process.exitCode = 2
    return
  }
  const url = /^\w+:\/\//.test(target)
  checkedRepo = values.repo ?? (url ? null : target)
  if (url) return openUrl(target, values)
  const root = await realpath(target)
  if (root === resolve(repo) || (existsSync(join(root, 'scripts/flow/serve.mjs')) &&
    existsSync(join(root, 'extension/manifest.json')))) throw Error('To open the Inspector study run npm run open -- designs/shadcn-admin, or npm run preview:study to rebuild previews.')
  const repoRoot = values.repo ? await realpath(values.repo) : root
  const loaded = await loadRepoConfig(repoRoot, { ...values, app: values.app ?? (repoRoot === root ? undefined : root) })
  const { config, entry } = loaded
  // Guardrail: see docs/decisions/sandbox-declarative.md
  if (config.sandbox && entry.reactViteHost) throw guardrail('SANDBOX_NEEDS_PROXY', 'Sandbox mode runs only in the Proxy-Canvas, which answers API calls from stubs.',
    'Start the app yourself and open its loopback URL: ' + proxyCommand('http://localhost:<port>', entry.appRoot, entry.repoRoot))
  // Only a React app with its own vite.config.* runs inside the Inspector's Vite host.
  if (!entry.reactViteHost) {
    const vite = ['vite', 'vite-plus'].includes(entry.bundler)
    if (!config.upstream) throw Error(JSON.stringify({ ok: false, missing: ['upstream'],
      detected: { app: entry.appRelative, bundler: entry.bundler },
      message: 'Detected bundler: ' + entry.bundler + (vite ? ' (not a React app with its own vite.config)' : '') +
        '. Set upstream or attach with ' + proxyCommand('http://localhost:<port>', entry.appRoot, entry.repoRoot) }))
    return openProxy(new URL('http://127.0.0.1:' + config.upstream), loaded, values)
  }
  if (config.url || config.upstream) throw Error('url and upstream are proxy-mode slots. To proxy a running app, pass its loopback URL.')
  if (values['page-only']) throw Error('--page-only applies only to proxy mode (a loopback URL or configured proxy repo).')
  if (!entry.hasNodeModules) throw Error('Missing node_modules. Run ' + installCommand(entry))
  const port = listenPort(values)
  const origin = 'http://127.0.0.1:' + port
  const { linkedCanvas } = await import('./canvas.mjs')
  const project = await realpath(entry.appRoot)
  let canvas = values.canvas ?? (project === join(repo, 'designs/shadcn-admin') ? join(repo, 'designs/canvas') : await linkedCanvas(project))
  let streamIntoExisting = false
  if (canvas) {
    if (values.stream && !existsSync(join(canvas, 'map.json'))) {
      await mkdir(canvas, { recursive: true })
      canvas = await realpath(canvas)
      await prepareStreamingCanvas(project, origin, canvas)
      streamIntoExisting = true
    } else {
      canvas = await realpath(canvas)
      validateMap(JSON.parse(await readFile(join(canvas, 'map.json'), 'utf8')))
    }
  }
  const noAi = disableAi(values)
  const existing = await probeCanvas(origin).catch(error => {
    if (networkCause(error).code !== 'ECONNREFUSED') throw Error(probeError(error, new URL(origin).host))
    return undefined
  })
  if (existing !== undefined) {
    if (existing?.project !== hash(project) || (canvas && existing.canvasId !== hash(canvas)))
      throw guardrail('DIFFERENT_PROJECT_ON_PORT', 'Port ' + port + ' is serving a different project or canvas. Choose another --port.',
        'Stop the server on port ' + port + ' or pass --port <free port>.')
    return ready(existing, canvas ?? null, true)
  }
  let temporary, child, mapper, closed, mapperClosed, stopping = false
  let streaming = streamIntoExisting
  const stop = () => { stopping = true; mapper?.kill('SIGTERM'); child?.kill('SIGTERM') }
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, stop)
  try {
    if (!canvas) {
      temporary = await mkdtemp(join(tmpdir(), 'inspector-open-'))
      canvas = await realpath(temporary)
      if (values.stream) {
        await prepareStreamingCanvas(project, origin, canvas)
        streaming = true
      } else {
        await prepareEmptyCanvas(canvas, { projectName: basename(project), origin })
      }
    }
    if (stopping) return
    child = spawn(process.execPath, [join(repo, 'scripts/flow/serve.mjs'), '--source', project, String(port), canvas], {
      stdio: ['ignore', 2, 2], env: { ...process.env, INSPECTOR_NO_AI: noAi ? '1' : '0',
        INSPECTOR_ALLOW_DIRECT_WRITE: values['allow-direct-write'] ? '1' : '0',
        INSPECTOR_TEMPORARY_CANVAS: temporary ? '1' : '0',
        INSPECTOR_SKIP_CAPTURE: '1', INSPECTOR_STORYBOOK_URLS: JSON.stringify(config.storybook ?? null),
        INSPECTOR_COMPONENTS_URL: config.componentsUrl ?? '' },
    })
    closed = new Promise((done, fail) => { child.once('error', fail); child.once('close', done) })
    const deadline = Date.now() + startupTimeoutMs
    while (!stopping && child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
      const host = await probeCanvas(origin).catch(() => null)
      if (host?.project === hash(project) && host.canvasId === hash(canvas)) {
        if (streaming) {
          mapper = spawnStreamingMap(project, origin, canvas, { data: values.data, bootstrapUrl: values['bootstrap-url'] })
          mapperClosed = watchStreamingMap(mapper, canvas, () => stopping)
        }
        // Vite canvas variantJournal supports direct source writes whenever sourceRoot is set.
        ready(host, canvas, false, true)
        const code = await closed
        if (!stopping && code !== 0) throw Error('Canvas server exited unexpectedly')
        return
      }
      await Promise.race([delay(160), closed])
    }
    if (!stopping) throw Error(startupFailure({ port, code: child.exitCode, signal: child.signalCode, appRoot: project, repoRoot: entry.repoRoot }))
  } finally {
    stop()
    if (mapperClosed) await mapperClosed
    if (closed) await closed
    if (temporary) await rm(temporary, { recursive: true, force: true })
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, stop)
  }
}

// Missing or ambiguous config keeps its one JSON line first on stderr; the
// plain-English checklist follows it for the person reading the terminal.
async function explainMissing(error) {
  let missing
  try { missing = JSON.parse(error.message).missing } catch { return }
  if (!missing || !checkedRepo) return
  const result = await inspectReadiness(checkedRepo).catch(() => null)
  if (result) console.error('\nReadiness for ' + result.repo + ':\n' + formatReadiness(result))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await run() } catch (error) {
    // Intentional refusals lead with one JSON line an agent can act on; the plain message follows.
    if (error.intentional) console.error(JSON.stringify({ ok: false, code: error.code, message: error.message, fix: error.fix, intentional: true }))
    console.error(error.message)
    process.exitCode = 1
    await explainMissing(error)
  }
}
