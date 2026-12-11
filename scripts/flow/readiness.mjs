// One fixed six-line readiness check: what Inspector found, what is set, and
// what a person (or a setup helper) still needs to supply.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { KITCHEN_SINK_PATH, readKitchenSink } from './kitchen-sink.mjs'
import { proxyCommand, quote } from './open-proxy.mjs'
import { forwardedPaths, proxyConfigs } from './proxy-paths.mjs'
import { repoSettings } from './repo-config.mjs'
import { detectProjectEntry } from './setup.mjs'

const configCli = 'node scripts/flow/config-cli.mjs'
const sourceNote = { flag: 'from the command line', private: 'from your private config', committed: 'from inspector.config.json' }
const row = (key, label, status, value, note) => ({ key, label, status, value: value ?? null, note })
const shown = value => typeof value === 'string' ? value : JSON.stringify(value)
const readJson = path => readFile(path, 'utf8').then(JSON.parse).catch(() => null)

async function hasStorybook(dirs) {
  for (const dir of dirs) {
    if (existsSync(join(dir, '.storybook'))) return '.storybook folder'
    const pkg = await readJson(join(dir, 'package.json'))
    const deps = Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies })
    if (deps.some(name => name === 'storybook' || name.startsWith('@storybook/'))) return 'Storybook package'
  }
  return null
}

const mockWorker = appRoot => ['public', 'static', '.'].map(dir => join(dir, 'mockServiceWorker.js'))
  .find(file => existsSync(join(appRoot, file)))?.replace(/^\.\//, '')

function appRow(settings) {
  const { app, appRoot, detected } = settings
  if (app?.source === 'detected') return row('app', 'App folder', 'Auto', app.value === '.' ? 'The opened folder' : app.value, detected.isMonorepo ? 'the only web app found' : null)
  if (app) {
    if (appRoot && !existsSync(appRoot)) return row('app', 'App folder', 'Needed', app.value, 'folder does not exist. Pick a valid folder: ' + configCli + ' <repo> set app <dir>')
    return row('app', 'App folder', 'Set', app.value, sourceNote[app.source])
  }
  const candidates = detected.candidates.map(candidate => candidate.path)
  return row('app', 'App folder', 'Needed', null, (candidates.length ? 'several web apps found (' + candidates.join(', ') + ')' : 'no web app found') +
    '. Pick one: ' + configCli + ' <repo> set app <dir>')
}

function startRow(settings, entry) {
  const start = settings.pick('start'), upstream = settings.pick('upstream')
  if (entry?.reactViteHost && upstream) return row('start', 'Start command', 'Needed', 'upstream ' + upstream.value,
    'upstream is only for proxied apps. Remove it: ' + configCli + ' <repo> unset upstream')
  if (start) {
    if (entry && !entry.reactViteHost && !upstream) {
      return row('start', 'Start command', 'Needed', start.value,
        'start is set, but a proxied app also needs an upstream port: ' + configCli + ' <repo> set upstream <port>')
    }
    return row('start', 'Start command', 'Set', start.value, sourceNote[start.source])
  }
  if (!entry) return row('start', 'Start command', 'Optional', null, 'checked once the app folder is chosen')
  if (entry.reactViteHost) return row('start', 'Start command', 'Auto', 'Vite dev server', "Inspector runs your app's own Vite dev server itself")
  if (upstream) return row('start', 'Start command', 'Optional', null, 'Inspector attaches to the app already running on port ' + upstream.value +
    '. Set start only if Inspector should launch it')
  return row('start', 'Start command', 'Needed', null, 'detected ' + entry.bundler + '. Start the app yourself and attach with npm run open -- http://localhost:<port>, ' +
    'or save how to start it: ' + configCli + ' <repo> set start "npm run dev", then set upstream <port>')
}

function urlRow(settings, entry, port) {
  const url = settings.pick('url')
  if (url && entry?.reactViteHost) return row('url', 'Web address', 'Needed', url.value, 'url is only for proxied apps. Remove it: ' + configCli + ' <repo> unset url')
  if (url) return row('url', 'Web address', 'Set', url.value, sourceNote[url.source])
  return row('url', 'Web address', 'Auto', 'http://127.0.0.1:' + port, entry?.reactViteHost ? 'the Vite canvas address' :
    "set url to your app's usual localhost address if your browser login cookies live there")
}

async function dataRow(settings, appRoot) {
  const data = settings.pick('data'), api = settings.pick('api'), signIn = settings.pick('signIn')
  const proxies = appRoot ? await proxyConfigs(appRoot).catch(() => ({ rules: [], code: [] })) : { rules: [], code: [] }
  const apiNote = proxies.code.length && !api ? proxies.code.join(', ') + ' forwards backend calls in code. List those paths: ' +
    configCli + ` <repo> set api '["/api"]'` : null
  if ((data || signIn) && apiNote) return row('data', 'Fake data', 'Needed', data?.value ?? null, 'fake-data capture is refused until then: ' + apiNote)
  const syntheticApi = settings.pick('syntheticApi')
  if (data && syntheticApi && appRoot) {
    // The same proxy-target check every synthetic run makes before it starts.
    const refused = await forwardedPaths(appRoot, { api: api?.value, syntheticApi: syntheticApi.value }).then(() => null, error => error.message)
    if (refused) return row('data', 'Fake data', 'Needed', data.value, refused)
  }
  if (data) return row('data', 'Fake data', 'Set', data.value, sourceNote[data.source] + (signIn ? '; saved sign-in is used for capture' : '') +
    (syntheticApi ? '; ' + syntheticApi.value.join(', ') + ' may reach your local fake-data backend' : ''))
  if (signIn) return row('data', 'Fake data', 'Needed', null, 'a saved sign-in is used only with fake data. If this app shows only fake data: ' + configCli + ' <repo> set data synthetic')
  const worker = appRoot && mockWorker(appRoot)
  const enable = 'Turn it on once you know the data is fake: ' + configCli + ' <repo> set data synthetic'
  if (worker) return row('data', 'Fake data', 'Auto', worker, 'Mock Service Worker found. ' + enable)
  if (proxies.rules.length && !proxies.code.length) return row('data', 'Fake data', 'Optional', proxies.rules.map(rule => rule.prefix ?? String(rule.pattern)).join(', '),
    'backend paths read from ' + [...new Set(proxies.rules.map(rule => rule.source))].join(', ') + '; unmocked calls are blocked when synthetic data is on. ' + enable)
  return row('data', 'Fake data', 'Optional', null, 'not needed for a public app; needed before capturing screens behind sign-in' +
    (apiNote ? '. First: ' + apiNote : ''))
}

async function componentsRow(settings, root, appRoot) {
  const storybook = settings.pick('storybook'), componentsUrl = settings.pick('componentsUrl')
  if (storybook || componentsUrl) {
    const set = [storybook && 'storybook ' + shown(storybook.value), componentsUrl && 'componentsUrl ' + componentsUrl.value].filter(Boolean)
    return row('components', 'Components', 'Set', set.join('; '), sourceNote[(storybook ?? componentsUrl).source])
  }
  const found = await hasStorybook([...new Set([appRoot, root].filter(Boolean))])
  if (found) return row('components', 'Components', 'Auto', 'Storybook', found + ' found. Run Storybook and set its address for live component photos: ' +
    configCli + ' <repo> set storybook http://localhost:6006')
  const setUrl = configCli + ' <repo> set componentsUrl http://localhost:<port>' + KITCHEN_SINK_PATH
  if (await readKitchenSink(appRoot)) return row('components', 'Components', 'Optional', 'lathe-kitchen-sink.html',
    'a generated component sheet was found. Serve it with your app and set its address: ' + setUrl)
  return row('components', 'Components', 'Optional', null, 'without Storybook or a components page (componentsUrl), component photos come only from your source code and captured screens. ' +
    'Generate a live sheet with node scripts/flow/kitchen-sink.mjs <repo> (or show your components on a page of your own), then: ' + setUrl)
}

function buildRow(settings, entry) {
  const build = settings.pick('build')
  if (build) return row('build', 'Variant build', 'Set', shown(build.value), sourceNote[build.source])
  if (['vite', 'vite-plus'].includes(entry?.bundler)) return row('build', 'Variant build', 'Auto', 'Vite', 'Vite builds clickable offline Variants')
  return row('build', 'Variant build', 'Optional', null, 'needed only for clickable offline Variants on non-Vite apps; screenshot comparison works without it')
}

// The launch command an agent can run once nothing is Needed. A proxied app with no saved upstream attaches by URL.
function recommendedCommand(ok, settings, entry) {
  if (!ok || !entry) return null
  if (entry.reactViteHost || settings.pick('upstream')) return 'npm run open -- ' + quote(settings.root)
  return proxyCommand('http://localhost:<port>', settings.appRoot, settings.root)
}

export async function inspectReadiness(directory, cli = {}) {
  const settings = await repoSettings(directory, cli)
  const { root, appRoot } = settings
  const entry = appRoot ? await detectProjectEntry(root, appRoot, settings.detected) : null
  const checklist = [appRow(settings), startRow(settings, entry), urlRow(settings, entry, cli.port ?? 5485),
    await dataRow(settings, appRoot), await componentsRow(settings, root, appRoot), buildRow(settings, entry)]
  const ok = checklist.every(item => item.status !== 'Needed')
  return { ok, repo: root, app: settings.app?.value ?? null, bundler: entry?.bundler ?? null,
    mode: entry ? (entry.reactViteHost ? 'vite' : 'proxy') : null, privateConfig: settings.privateFile,
    recommendedCommand: recommendedCommand(ok, settings, entry), checklist }
}

const sentence = text => text.charAt(0).toUpperCase() + text.slice(1)

export function formatReadiness({ checklist }) {
  return checklist.map((item, index) => `${index + 1}. ${item.label}: ${item.status} — ` +
    [item.value && shown(item.value), item.note && sentence(item.note)].filter(Boolean).join('. ')).join('\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: { json: { type: 'boolean' }, app: { type: 'string' } } })
    if (positionals.length !== 1) throw Error('Usage: node scripts/flow/readiness.mjs <repo> [--app <dir>] [--json]')
    const result = await inspectReadiness(positionals[0], values.app ? { app: values.app } : {})
    console.log(values.json ? JSON.stringify(result, null, 2) : formatReadiness(result))
    if (!result.ok) process.exitCode = 2
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
