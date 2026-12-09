import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path'
import { loopbackUrl } from './canvas-probe.mjs'
import { detectProjectEntry, resolveWebAppRoot } from './setup.mjs'

const slots = ['app', 'url', 'upstream', 'start', 'storybook', 'build', 'api', 'data', 'scenarios']
// Only the person running the capture can attest that the app serves synthetic data.
const privateSlots = ['data', 'scenarios']
const digest = value => createHash('sha256').update(value).digest('hex')
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nonempty = value => typeof value === 'string' && value.trim().length > 0
const inside = path => !isAbsolute(path) && !win32.isAbsolute(path) && !path.split(/[\\/]/).includes('..') && !path.startsWith('~')

async function configFile(path) {
  let bytes
  try { bytes = await readFile(path, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
  try { return JSON.parse(bytes) } catch { throw Error('Invalid JSON in ' + path) }
}

function publicUrl(value) {
  const url = loopbackUrl(value)
  if (url.pathname !== '/' || url.search || url.hash || !url.port ||
      !['localhost', '127.0.0.1'].includes(url.hostname)) throw Error('url requires a plain HTTP localhost or 127.0.0.1 origin with a port')
  return url.origin
}

function inspectCommitted(value, key = '') {
  if (/(?:secret|password|passwd|token|credential|authorization|cookie|api[-_]?key|private[-_]?key|pairing[-_]?key)/i.test(key))
    throw Error('Secret-like keys are forbidden in inspector.config.json')
  if (value && typeof value === 'object') {
    for (const [name, item] of Object.entries(value)) inspectCommitted(item, name)
  } else if (typeof value === 'string') {
    if (/^[\w+.-]+:\/\//.test(value)) loopbackUrl(value)
    else if (!inside(value)) throw Error('Committed config paths must be repo-relative')
  }
}

function checkCommandLiterals(command) {
  if (typeof command !== 'string') return
  // Commands are executable code. Check literal paths/URLs here; authorization
  // is bound separately to the exact command and its working directory.
  for (const word of command.split(/[\s'"=;&|]+/).filter(Boolean)) {
    if (/^[\w+.-]+:\/\//.test(word)) loopbackUrl(word)
    else if (!inside(word)) throw Error('Committed command paths must be repo-relative')
  }
}

function validate(config, committed = false) {
  if (!object(config) || Object.keys(config).some(key => !slots.includes(key))) throw Error('Expected only supported repo config slots')
  if (committed && privateSlots.some(key => key in config))
    throw Error('data and scenarios are private attestations. Set them in the local project config or with --data, never in inspector.config.json')
  if (committed) {
    const { start, build, ...data } = config
    inspectCommitted(data)
    checkCommandLiterals(start)
    checkCommandLiterals(build?.command)
    if (build) inspectCommitted(build.output)
  }
  if ('app' in config && (!nonempty(config.app) || (committed && !inside(config.app)))) throw Error('Expected an app directory')
  if ('url' in config) publicUrl(config.url)
  if ('upstream' in config && (!['number', 'string'].includes(typeof config.upstream) || !/^\d{1,5}$/.test(config.upstream) || +config.upstream < 1024 || +config.upstream > 65535 || +config.upstream === 5188))
    throw Error('Expected an upstream development port (1024–65535, excluding 5188)')
  if ('start' in config && !nonempty(config.start)) throw Error('Expected a start command')
  if ('build' in config && (!object(config.build) || !nonempty(config.build.command) || !nonempty(config.build.output) ||
      !inside(config.build.output) || Object.keys(config.build).some(key => !['command', 'output'].includes(key)))) throw Error('Expected build { command, output } with a relative output')
  if ('storybook' in config) {
    for (const url of [].concat(config.storybook)) {
      if (!nonempty(url)) throw Error('Expected a loopback Storybook URL or array of URLs')
      loopbackUrl(url)
    }
  }
  if ('api' in config && !(typeof config.api === 'string' || object(config.api) ||
      (Array.isArray(config.api) && config.api.every(item => typeof item === 'string')))) throw Error('Expected api string, string array, or object')
  if ('data' in config && config.data !== 'synthetic') throw Error("Expected data: 'synthetic'")
  if ('scenarios' in config && (!object(config.scenarios) || Object.entries(config.scenarios).some(([name, scenario]) =>
    !/^[a-z0-9][a-z0-9-]{0,31}$/.test(name) || name === 'default' || !object(scenario) || Object.keys(scenario).some(key => !['query', 'localStorage'].includes(key)) ||
    Object.values(scenario).some(values => !object(values) || Object.values(values).some(value => typeof value !== 'string')))))
    throw Error('Expected scenarios { name: { query?, localStorage? } } with string values')
  if ('scenarios' in config && config.data !== 'synthetic') throw Error("scenarios require data: 'synthetic'")
}

// Synthetic capture settings come from the private config or an explicit override
// only. The committed config is still validated, so it cannot carry data.
export async function captureDataSettings(directory, cli = {}) {
  const root = await enclosingProxyRepo(directory)
  const [committed, local] = await Promise.all([configFile(join(root, 'inspector.config.json')), configFile(join(privateRepoState(root), 'config.json'))])
  validate(committed, true)
  const override = Object.fromEntries(['data', 'scenarios', 'api'].filter(key => cli[key] !== undefined).map(key => [key, cli[key]]))
  const merged = { ...local, ...override }
  validate(merged)
  return { root, data: merged.data ?? null, scenarios: merged.scenarios ?? {}, api: merged.api }
}

export function privateRepoState(root) {
  return join(process.env.INSPECTOR_STATE_DIR || join(homedir(), '.localhost-inspector'), 'projects', digest(root).slice(0, 16))
}

// Start from an app supplied to a command and recover the opened repo's state.
export async function enclosingProxyRepo(directory) {
  const app = await realpath(directory)
  for (let dir = app; ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'inspector.config.json')) || existsSync(join(privateRepoState(dir), 'config.json')) ||
        existsSync(join(dir, '.git'))) return dir
    if (dirname(dir) === dir) return app
  }
}

export async function loadRepoConfig(directory, cli = {}, { publication = false, proxy = false, detectedApp } = {}) {
  const root = await realpath(directory)
  const state = privateRepoState(root)
  const [committed, local, detected] = await Promise.all([
    configFile(join(root, 'inspector.config.json')), configFile(join(state, 'config.json')), resolveWebAppRoot(root),
  ])
  validate(committed, true)
  validate(local)
  const overrides = Object.fromEntries(slots.filter(key => cli[key] !== undefined).map(key => [key, cli[key]]))
  validate(overrides)
  const auto = detectedApp ? { app: detectedApp } : detected.isMonorepo && detected.candidates.length !== 1 ? {} : { app: detected.appRelative }
  const config = { ...auto, ...committed, ...local, ...overrides }
  if (!config.app) {
    throw Error(JSON.stringify({ ok: false, missing: ['app'], message: 'Multiple web apps or no unique app', detected: { candidates: detected.candidates.map(row => row.path) },
      hint: 'Supply --app <dir> --repo ' + root }))
  }
  const app = await realpath(resolve(root, config.app))
  if (!inside(relative(root, app))) throw Error('app must resolve inside the opened repo')
  const entry = await detectProjectEntry(root, app, detected)
  if (config.url) config.url = publicUrl(config.url)
  if (config.upstream) config.upstream = Number(config.upstream)
  // The in-process React Vite host and Vite Variant builds never run committed
  // start/build commands; proxy launches and non-Vite builds enforce approval.
  const inProcess = publication ? ['vite', 'vite-plus'].includes(entry.bundler) : entry.reactViteHost
  const commands = inProcess && !proxy ? [] : publication ? ['build'] : ['start', 'build']
  for (const key of commands) {
    if (!(key in committed) || key in overrides || key in local) continue
    const fingerprint = digest(JSON.stringify([key, app, config[key]]))
    const approval = join(state, 'approved-' + fingerprint)
    if (cli['approve-commands']) {
      await mkdir(state, { recursive: true, mode: 0o700 })
      await writeFile(approval, fingerprint, { mode: 0o600 })
    } else if (await readFile(approval, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error }) !== fingerprint) {
      throw Error('Review the committed ' + key + ' command in inspector.config.json, then repeat the same npm run open command with --approve-commands.')
    }
  }
  return { config, entry, state, root }
}
