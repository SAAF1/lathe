import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path'
import { loopbackUrl } from './canvas-probe.mjs'
import { detectProjectEntry, resolveWebAppRoot } from './setup.mjs'

export const slots = ['app', 'url', 'upstream', 'start', 'storybook', 'componentsUrl', 'build', 'api', 'data', 'scenarios', 'signIn', 'syntheticApi', 'sandbox']
// Only the person running the capture can attest that the app serves synthetic
// data. Backend paths and saved sign-in sessions describe one machine's setup.
// syntheticApi attests that some forwarded paths reach a local fake-data backend.
// sandbox: "declarative" (fake API answers from a private stub file) is one person's local choice too.
export const privateSlots = ['data', 'scenarios', 'api', 'signIn', 'syntheticApi', 'sandbox']
const secretKey = /(?:secret|password|passwd|token|credential|authorization|cookie|api[-_]?key|private[-_]?key|pairing[-_]?key)/i
// Bearer headers, JWTs, and long opaque strings are credentials, not settings.
const secretValue = /^(?:bearer|basic)\s+\S|^eyJ[\w-]{8,}\.[\w-]{8,}\.|^(?:sk|pk|ghp|gho|xox[abp])[-_][\w-]{12,}|^(?=\S*\d)(?=\S*[a-z])[\w+=-]{40,}$/i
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

// Private config is plain JSON on disk too: keep credentials out of both files.
export function rejectSecrets(value, key = '', file = 'the project config') {
  if (secretKey.test(key)) throw Error('Secret-like keys are forbidden in ' + file + ' (' + key + ')')
  if (typeof value === 'string' && secretValue.test(value.trim())) throw Error('Secret-like values are forbidden in ' + file)
  if (value && typeof value === 'object') for (const [name, item] of Object.entries(value)) rejectSecrets(item, name, file)
}

function inspectCommitted(value, key = '') {
  if (secretKey.test(key)) throw Error('Secret-like keys are forbidden in inspector.config.json')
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
    throw Error('data and scenarios are private attestations (as is syntheticApi), and api, signIn and sandbox are private settings. Set them with node scripts/flow/config-cli.mjs <repo> set, or with --data, never in inspector.config.json')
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
  if ('componentsUrl' in config && (!nonempty(config.componentsUrl) || !loopbackUrl(config.componentsUrl)))
    throw Error('Expected componentsUrl as a loopback URL of a page that shows your components')
  if ('signIn' in config) validateSignIn(config.signIn)
  if ('api' in config && !(typeof config.api === 'string' || object(config.api) ||
      (Array.isArray(config.api) && config.api.every(item => typeof item === 'string')))) throw Error('Expected api string, string array, or object')
  if ('data' in config && config.data !== 'synthetic') throw Error("Expected data: 'synthetic'")
  if ('sandbox' in config && config.sandbox !== 'declarative') throw Error("Expected sandbox: 'declarative'")
  if ('scenarios' in config && (!object(config.scenarios) || Object.entries(config.scenarios).some(([name, scenario]) =>
    !/^[a-z0-9][a-z0-9-]{0,31}$/.test(name) || name === 'default' || !object(scenario) || Object.keys(scenario).some(key => !['query', 'localStorage'].includes(key)) ||
    Object.values(scenario).some(values => !object(values) || Object.values(values).some(value => typeof value !== 'string')))))
    throw Error('Expected scenarios { name: { query?, localStorage? } } with string values')
  if ('scenarios' in config && config.data !== 'synthetic') throw Error("scenarios require data: 'synthetic'")
  if ('syntheticApi' in config) validateSyntheticApi(config)
}

// Path prefixes such as /api that the dev proxy sends to a local backend seeded
// only with fake data. Proxy targets are checked separately, before each run.
function validateSyntheticApi(config) {
  const prefixes = config.syntheticApi
  // Whitespace, control characters, traversal, fragments, encoded chars and pattern syntax are never part of a plain path prefix.
  if (!Array.isArray(prefixes) || !prefixes.length || prefixes.some(prefix => typeof prefix !== 'string' ||
      !/^\/[^\s\p{Cc}*?^$\\#%]+$/u.test(prefix) || prefix.includes('//') || prefix.split('/').includes('..')))
    throw Error('Expected syntheticApi as a non-empty array of path prefixes such as ["/api"]')
  if (config.data !== 'synthetic') throw Error("syntheticApi requires data: 'synthetic'. Set data first: node scripts/flow/config-cli.mjs <repo> set data synthetic")
}

// A saved session file stays inside the private project folder; a bootstrap
// page is a loopback sign-in URL. Either one is used only with synthetic data.
function validateSignIn(signIn) {
  const keys = object(signIn) ? Object.keys(signIn) : []
  if (keys.length !== 1 || !['storageState', 'bootstrapUrl'].includes(keys[0]))
    throw Error('Expected signIn { storageState: "storage-state.json" } or { bootstrapUrl: "http://localhost:<port>/..." }')
  if (keys[0] === 'bootstrapUrl') loopbackUrl(signIn.bootstrapUrl)
  else if (!nonempty(signIn.storageState) || !inside(signIn.storageState) || !signIn.storageState.endsWith('.json'))
    throw Error('signIn.storageState must be a .json file name inside the private project folder')
}

export function validatePrivateConfig(config) {
  validate(config)
  const file = 'the private project config'
  const { scenarios = {}, ...settings } = config
  rejectSecrets(settings, '', file)
  // Scenario storage keys are the app's own names (such as cookie-consent); their values still cannot be credentials.
  for (const scenario of Object.values(scenarios)) {
    for (const values of Object.values(scenario)) for (const value of Object.values(values)) rejectSecrets(value, '', file)
  }
}

export const readConfigFile = configFile

// Private files hold one person's settings and sessions: owner-only, replaced whole.
export async function writePrivateFile(path, text) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + process.pid + '-' + Date.now() + '.tmp'
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: 'wx' })
    await rename(temporary, path)
  } finally { await rm(temporary, { force: true }) }
}

export async function updatePrivateConfig(root, update) {
  const file = join(privateRepoState(root), 'config.json')
  const config = update({ ...await configFile(file) })
  validatePrivateConfig(config)
  await writePrivateFile(file, JSON.stringify(config, null, 2) + '\n')
  return { file, config }
}

// Each slot's value and where it came from, without running or approving commands.
export async function repoSettings(directory, cli = {}) {
  const root = await realpath(directory)
  const privateFile = join(privateRepoState(root), 'config.json')
  const [committed, local, detected] = await Promise.all([configFile(join(root, 'inspector.config.json')), configFile(privateFile), resolveWebAppRoot(root)])
  validate(committed, true)
  validate(local)
  const flags = Object.fromEntries(slots.filter(key => cli[key] !== undefined).map(key => [key, cli[key]]))
  validate(flags)
  const pick = key => key in flags ? { value: flags[key], source: 'flag' } : key in local ? { value: local[key], source: 'private' } :
    key in committed ? { value: committed[key], source: 'committed' } : null
  const unique = !detected.isMonorepo || detected.candidates.length === 1
  const app = pick('app') ?? (unique ? { value: detected.appRelative, source: 'detected' } : null)
  const appRoot = app && await realpath(resolve(root, app.value)).catch(() => null)
  if (appRoot && !inside(relative(root, appRoot))) throw Error('app must resolve inside the opened repo')
  return { root, privateFile, detected, app, appRoot, pick }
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
  const signIn = merged.signIn && { ...merged.signIn,
    ...(merged.signIn.storageState ? { storageStatePath: join(privateRepoState(root), merged.signIn.storageState) } : {}) }
  return { root, data: merged.data ?? null, scenarios: merged.scenarios ?? {}, api: merged.api, syntheticApi: merged.syntheticApi ?? [], signIn: signIn ?? null,
    sandbox: merged.sandbox ?? null }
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
    if (!await approvedOnce(state, [key, app, config[key]], cli['approve-commands'])) {
      throw Error('Review the committed ' + key + ' command in inspector.config.json, then repeat the same npm run open command with --approve-commands.')
    }
  }
  return { config, entry, state, root }
}

// Committed, executable content (start and build commands, replay recipes) runs only after the
// person approved these exact contents once on this machine; any change asks again.
export async function approvedOnce(state, parts, approve = false) {
  const fingerprint = digest(JSON.stringify(parts))
  const approval = join(state, 'approved-' + fingerprint)
  if (approve) {
    await mkdir(state, { recursive: true, mode: 0o700 })
    await writeFile(approval, fingerprint, { mode: 0o600 })
    return true
  }
  return await readFile(approval, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error }) === fingerprint
}
