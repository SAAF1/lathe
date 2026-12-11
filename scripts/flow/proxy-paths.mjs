// Paths a local dev server forwards to another backend. Synthetic capture
// blocks unmocked requests on these paths so they never reach a real API.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const codeConfigs = ['.proxyrc.js', '.proxyrc.cjs', '.proxyrc.mjs', '.proxyrc.ts',
  'src/setupProxy.js', 'src/setupProxy.cjs', 'src/setupProxy.mjs', 'src/setupProxy.ts']
const scripts = ['js', 'cjs', 'mjs', 'ts', 'mts', 'cts']
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const loopbackHosts = ['localhost', '127.0.0.1', '[::1]']
// Options that pick, rewrite or reroute the destination at run time; such a target cannot be read.
const dynamicOptions = ['router', 'socketPath', 'configure', 'bypass', 'agent']
const configCli = 'node scripts/flow/config-cli.mjs <repo>'
const probeScript = fileURLToPath(new URL('./vite-proxy-probe.mjs', import.meta.url))
const probeTimeoutMs = 6000

async function json(path) {
  try { return { value: JSON.parse(await readFile(path, 'utf8')) } } catch (error) {
    return error.code === 'ENOENT' ? null : { invalid: true }
  }
}

// A literal http(s)/ws(s) URL on localhost, 127.0.0.1 or [::1]. Anything else,
// including a name that only resolves to loopback, is not verified.
export function isLiteralLoopback(target) {
  const url = typeof target === 'string' ? URL.parse(target) : null
  return Boolean(url && ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && loopbackHosts.includes(url.hostname) && !url.username && !url.password)
}

// Every destination a proxy entry sends traffic to: target and http-proxy's
// forward copy. Null means the destination is dynamic or not a plain URL.
export function proxyDestinations(value) {
  if (typeof value === 'string') return [value]
  if (!object(value) || dynamicOptions.some(key => value[key] !== undefined)) return null
  const destinations = [value.target, value.forward].filter(item => item !== undefined)
  return destinations.length && destinations.every(item => typeof item === 'string') ? destinations : null
}

function contextRule(key, source, destinations) {
  const rule = key.startsWith('^') ? { pattern: new RegExp(key), source } : { prefix: key.startsWith('/') ? key : '/' + key, source }
  return { ...rule, key, loopback: Boolean(destinations?.every(isLiteralLoopback)) }
}

// Guardrail: see docs/decisions/vite-config-child-process.md
// Resolving a Vite config runs the app's plugins, whose timers and workers can hang this process. Read it in a
// timed child that returns only [{ key, destinations }]; any timeout, crash or odd output fails closed (null).
function viteProxyEntries(appRoot, timeoutMs = probeTimeoutMs) {
  return new Promise(resolve => {
    execFile(process.execPath, [probeScript, appRoot], { cwd: appRoot, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) return resolve({ entries: null, timedOut: Boolean(error.killed || error.signal === 'SIGKILL') })
        let result
        try { result = JSON.parse(stdout.trim().split('\n').at(-1)) } catch { return resolve({ entries: null, timedOut: false }) }
        if (!result?.ok || !result.vite || !Array.isArray(result.entries)) return resolve({ entries: null, timedOut: false })
        const valid = result.entries.every(entry => typeof entry?.key === 'string' && (entry.destinations === null ||
          (Array.isArray(entry.destinations) && entry.destinations.every(item => typeof item === 'string'))))
        resolve({ entries: valid ? result.entries : null, timedOut: false })
      })
  })
}

export function apiPrefixes(api) {
  const entries = typeof api === 'string' ? [api] : Array.isArray(api) ? api : object(api) ? Object.keys(api) : []
  if (entries.some(entry => typeof entry !== 'string' || !entry.startsWith('/')))
    throw Error('api entries must be same-origin path prefixes such as /api')
  return entries
}

// Pure-JSON configs are parsed into rules; code configs are only named.
export async function proxyConfigs(appRoot, { viteTimeoutMs = probeTimeoutMs } = {}) {
  const rules = []
  const code = codeConfigs.filter(file => existsSync(join(appRoot, file)))
  const timedOut = []
  const addEntries = (entries, source, file) => {
    for (const { key, destinations } of entries) {
      if (/[*?{!]/.test(key) && !key.startsWith('^')) code.push(file)
      else rules.push(contextRule(key, source, destinations))
    }
  }
  const addProxy = (proxy, source, file) =>
    addEntries(Object.entries(proxy).map(([key, value]) => ({ key, destinations: proxyDestinations(value) })), source, file)
  for (const file of ['.proxyrc.json', '.proxyrc']) {
    const parsed = await json(join(appRoot, file))
    if (!parsed) continue
    if (parsed.invalid || !object(parsed.value)) { code.push(file); continue }
    addProxy(parsed.value, file, file)
  }
  const proxy = (await json(join(appRoot, 'package.json')))?.value?.proxy
  if (typeof proxy === 'string') rules.push({ prefix: '/', fetchOnly: true, source: 'package.json proxy', loopback: isLiteralLoopback(proxy) })
  else if (object(proxy)) addProxy(proxy, 'package.json proxy', 'package.json')
  const viteConfig = scripts.map(ext => 'vite.config.' + ext).find(file => existsSync(join(appRoot, file)))
  if (viteConfig) {
    const probe = await viteProxyEntries(appRoot, viteTimeoutMs)
    if (probe.entries) addEntries(probe.entries, 'vite server.proxy', viteConfig)
    else {
      code.push(viteConfig)
      if (probe.timedOut) timedOut.push(viteConfig)
    }
  }
  for (const [name, pattern] of [['webpack.config', /\bproxy\b/], ['next.config', /\brewrites\b/]]) {
    for (const file of scripts.map(ext => name + '.' + ext)) {
      const text = await readFile(join(appRoot, file), 'utf8').catch(() => '')
      if (pattern.test(text)) code.push(file)
    }
  }
  return { rules, code: [...new Set(code)], timedOut: [...new Set(timedOut)] }
}

const overlaps = (rule, prefix) => rule.pattern ? rule.pattern.test(prefix) : rule.prefix.startsWith(prefix) || prefix.startsWith(rule.prefix)
const ruleName = rule => (rule.prefix ?? String(rule.pattern)) + ' (' + rule.source + ')'
const describeUnreadable = (code, timedOut) => timedOut.length && code.every(file => timedOut.includes(file))
  ? code.join(', ') + ' could not be read in time (timed out)' : code.join(', ') + ' configures the dev proxy in code'

// A private syntheticApi prefix lets requests through only when every dev-proxy
// rule that can carry them sends them to a literal loopback address. Anything
// unreadable or remote under an attested prefix stops the run instead.
function attestSyntheticApi(rules, code, syntheticApi, timedOut = []) {
  if (!syntheticApi.length) return
  if (code.length) {
    throw Error('syntheticApi refused: ' + describeUnreadable(code, timedOut) + ', so Inspector cannot check that ' +
      syntheticApi.join(', ') + ' goes to a local fake-data backend. Move those proxy entries to a JSON or Vite config with a literal ' +
      'http://localhost:<port> target, or remove the setting: ' + configCli + ' unset syntheticApi')
  }
  // A non-loopback regex proxy rule can match path + query in Vite (such as ^/api/reports\?export=.*),
  // which path-only overlap checks cannot rule out; refuse any non-loopback regex rule when syntheticApi is set.
  const unsafeRegex = rules.filter(rule => rule.pattern && !rule.loopback)
  if (unsafeRegex.length) {
    throw Error('syntheticApi refused: regex proxy rule ' + unsafeRegex.map(ruleName).join(', ') +
      ' points to a target that is not a literal localhost, 127.0.0.1 or [::1] address (or cannot be read). ' +
      'Remove that remote regex rule or remove syntheticApi: ' + configCli + ' unset syntheticApi')
  }
  for (const prefix of syntheticApi) {
    const unsafe = rules.filter(rule => overlaps(rule, prefix) && !rule.loopback)
    if (unsafe.length) {
      throw Error('syntheticApi refused: ' + prefix + ' is forwarded by ' + unsafe.map(ruleName).join(', ') +
        ' to a target that is not a literal localhost, 127.0.0.1 or [::1] address (or that Inspector cannot read). ' +
        'Synthetic data never lets a request reach a remote or unknown backend. Point that proxy entry at your local fake-data backend, ' +
        'or remove the setting: ' + configCli + ' unset syntheticApi')
    }
    for (const rule of rules) if (overlaps(rule, prefix)) rule.allow = [...(rule.allow ?? []), prefix]
  }
}

// Code configs cannot be read safely, so synthetic capture needs an explicit,
// non-empty api list beside them.
export async function forwardedPaths(appRoot, { api, syntheticApi = [], viteTimeoutMs } = {}) {
  const { rules, code, timedOut } = await proxyConfigs(appRoot, { viteTimeoutMs })
  const declared = api === undefined ? [] : apiPrefixes(api)
  for (const prefix of declared) rules.push({ prefix, source: 'api', loopback: false })
  if (code.length && !declared.length) {
    throw Error('Synthetic capture refused: ' + describeUnreadable(code, timedOut) + '. ' +
      'Add a non-empty api list of forwarded path prefixes to the local project config, for example: ' +
      `node scripts/flow/config-cli.mjs <repo> set api '["/api"]'`)
  }
  attestSyntheticApi(rules, code, syntheticApi, timedOut)
  // Vite proxy entries kept by the Vite canvas: wholly inside an attested prefix and loopback.
  const keepViteKeys = rules.filter(rule => rule.source === 'vite server.proxy' && rule.prefix &&
    rule.loopback && syntheticApi.some(prefix => rule.prefix.startsWith(prefix))).map(rule => rule.key)
  return { rules, code, keepViteKeys }
}

const ruleMatches = (rule, pathname, resourceType) => (!rule.fetchOnly || ['fetch', 'xhr', 'eventsource'].includes(resourceType)) &&
  // Dev proxies match a plain prefix, so /api also covers /api-v2.
  (rule.pattern ? rule.pattern.test(pathname) : pathname.startsWith(rule.prefix))

// The rule that blocks a request, or undefined. A request under an attested
// syntheticApi prefix passes only when every rule that matches it was verified.
export function forwardedRule(rules, pathname, resourceType) {
  const matches = rules.filter(rule => ruleMatches(rule, pathname, resourceType))
  const blocker = matches.find(rule => !rule.allow?.some(prefix => pathname.startsWith(prefix)))
  return blocker
}

// Synthetic mode only: the project's own Vite server stops forwarding to real
// backends. Explicitly attested loopback entries (keepViteKeys) stay only if
// their resolved target is still a literal loopback address with no dynamic hook.
export const withoutViteProxy = (keep = []) => ({
  name: 'localhost-inspector-synthetic-data',
  enforce: 'post',
  configResolved(config) {
    const kept = Object.entries(config.server.proxy ?? {}).filter(([key, value]) => {
      if (!keep.includes(key)) return false
      const destinations = proxyDestinations(value)
      return Boolean(destinations?.every(isLiteralLoopback))
    })
    config.server.proxy = kept.length ? Object.fromEntries(kept) : undefined
  },
})
