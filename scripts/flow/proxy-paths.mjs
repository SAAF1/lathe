// Paths a local dev server forwards to another backend. Synthetic capture
// blocks unmocked requests on these paths so they never reach a real API.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadVite } from './load-vite.mjs'

const codeConfigs = ['.proxyrc.js', '.proxyrc.cjs', '.proxyrc.mjs', '.proxyrc.ts',
  'src/setupProxy.js', 'src/setupProxy.cjs', 'src/setupProxy.mjs', 'src/setupProxy.ts']
const scripts = ['js', 'cjs', 'mjs', 'ts', 'mts', 'cts']
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)

async function json(path) {
  try { return { value: JSON.parse(await readFile(path, 'utf8')) } } catch (error) {
    return error.code === 'ENOENT' ? null : { invalid: true }
  }
}

function contextRule(key, source) {
  return key.startsWith('^') ? { pattern: new RegExp(key), source } : { prefix: key.startsWith('/') ? key : '/' + key, source }
}

async function viteProxyKeys(appRoot) {
  const vite = await loadVite(appRoot, { required: false })
  if (!vite) return null
  const config = await vite.resolveConfig({ root: appRoot, logLevel: 'silent' }, 'serve')
  return Object.keys(config.server?.proxy ?? {})
}

export function apiPrefixes(api) {
  const entries = typeof api === 'string' ? [api] : Array.isArray(api) ? api : object(api) ? Object.keys(api) : []
  if (entries.some(entry => typeof entry !== 'string' || !entry.startsWith('/')))
    throw Error('api entries must be same-origin path prefixes such as /api')
  return entries
}

// Pure-JSON configs are parsed into rules; code configs are only named.
export async function proxyConfigs(appRoot) {
  const rules = []
  const code = codeConfigs.filter(file => existsSync(join(appRoot, file)))
  const addProxyKeys = (keys, source, file) => {
    for (const key of keys) {
      if (/[*?{!]/.test(key) && !key.startsWith('^')) code.push(file)
      else rules.push(contextRule(key, source))
    }
  }
  for (const file of ['.proxyrc.json', '.proxyrc']) {
    const parsed = await json(join(appRoot, file))
    if (!parsed) continue
    if (parsed.invalid || !object(parsed.value)) { code.push(file); continue }
    addProxyKeys(Object.keys(parsed.value), file, file)
  }
  const proxy = (await json(join(appRoot, 'package.json')))?.value?.proxy
  if (typeof proxy === 'string') rules.push({ prefix: '/', fetchOnly: true, source: 'package.json proxy' })
  else if (object(proxy)) addProxyKeys(Object.keys(proxy), 'package.json proxy', 'package.json')
  const viteConfig = scripts.map(ext => 'vite.config.' + ext).find(file => existsSync(join(appRoot, file)))
  if (viteConfig) {
    const keys = await viteProxyKeys(appRoot).catch(() => null)
    if (keys) addProxyKeys(keys, 'vite server.proxy', viteConfig)
    else code.push(viteConfig)
  }
  for (const [name, pattern] of [['webpack.config', /\bproxy\b/], ['next.config', /\brewrites\b/]]) {
    for (const file of scripts.map(ext => name + '.' + ext)) {
      const text = await readFile(join(appRoot, file), 'utf8').catch(() => '')
      if (pattern.test(text)) code.push(file)
    }
  }
  return { rules, code: [...new Set(code)] }
}

// Code configs cannot be read safely, so synthetic capture needs an explicit,
// non-empty api list beside them.
export async function forwardedPaths(appRoot, { api } = {}) {
  const { rules, code } = await proxyConfigs(appRoot)
  const declared = api === undefined ? [] : apiPrefixes(api)
  for (const prefix of declared) rules.push({ prefix, source: 'api' })
  if (code.length && !declared.length) {
    throw Error('Synthetic capture refused: ' + code.join(', ') + ' configures the dev proxy in code. ' +
      'Add a non-empty api list of forwarded path prefixes to the local project config, for example: ' +
      `node scripts/flow/config-cli.mjs <repo> set api '["/api"]'`)
  }
  return { rules, code }
}

export function forwardedRule(rules, pathname, resourceType) {
  return rules.find(rule => (!rule.fetchOnly || ['fetch', 'xhr', 'eventsource'].includes(resourceType)) &&
    // Dev proxies match a plain prefix, so /api also covers /api-v2.
    (rule.pattern ? rule.pattern.test(pathname) : pathname.startsWith(rule.prefix)))
}

// Synthetic mode only: the project's own Vite server stops forwarding to real backends.
export const withoutViteProxy = () => ({
  name: 'localhost-inspector-synthetic-data',
  enforce: 'post',
  configResolved(config) { config.server.proxy = undefined },
})
