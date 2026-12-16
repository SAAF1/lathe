// Writes sandbox stubs from the app's own source code, never from its data. Discovery asks the local
// `claude -p --tools ""` (prompt over stdin) for whole resources the sandbox saw refused, admits only routes
// anchored to those resources, and prune keeps only the routes a verification run actually used.
//   node scripts/flow/sandbox-synthesize.mjs <repo> discover | prune
// Guardrail: see docs/decisions/sandbox-declarative.md
import { spawn } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveClaudeBinary } from '../../source-apply-worker.mjs'
import { forwardedPaths } from './proxy-paths.mjs'
import { captureDataSettings, writePrivateFile } from './repo-config.mjs'
import { observedFilePath, stubFilePath } from './sandbox-guard.mjs'
import { isCatchAllGraphql, routeKey, validateStubs } from './sandbox-stubs.mjs'

const SOURCE_EXT = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte', '.graphql', '.gql'])
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'public', 'static', 'vendor', 'e2e', 'cypress', 'playwright', 'stories', 'storybook'])
// Env files, seeds, tests, fixtures, mocks, snapshots and stories can hold real or sample data: never sent.
const DATA_DIR = /^(?:__)?(?:seeds?|seeders?|fixtures?|mocks?|tests?|testing|test[-_]?utils|test[-_]?helpers|specs?|snapshots)(?:__)?$/i
const SKIP_FILE = /(?:^\.|\.(?:test|spec|stories|story|e2e|cy|d)\.[^.]+$|seed|fixture|mock|faker|sample[-_.]?data|dump|backup|(?:\.|^)(?:env|test|spec|seed|seeder|fixture)\b)/i
export const skippedSource = path => {
  const parts = path.split(/[\\/]/).filter(Boolean)
  const name = parts.pop() ?? ''
  return parts.some(part => part.startsWith('.') || SKIP_DIRS.has(part.toLowerCase()) || DATA_DIR.test(part)) || SKIP_FILE.test(name) || !SOURCE_EXT.has(extname(name))
}
const API_MARKERS = /\bfetch\s*\(|axios|XMLHttpRequest|graphql|\bgql\b|operationName|useQuery|useMutation|\/api\b/
const SECRET_LINE = /(?:api[-_]?key|secret|passw(?:or)?d|token|credential|private[-_]?key)\s*[:=]\s*['"`][^'"`\s]{6,}/i
const MAX_FILE = 40 * 1024
const MAX_PROMPT_SOURCE = 120 * 1024
const VERSION = /^v\d{1,3}$/i

const segmentsOf = path => path.split('/').filter(Boolean)

// The resource a path belongs to: the forwarding prefix (at least one segment), an optional version
// segment such as v1, then exactly one resource name. /api/v1/orders/7/confirm -> /api/v1/orders.
export function resourceOf(path, prefixes = []) {
  const parts = segmentsOf(path)
  let base = 1
  for (const prefix of prefixes) {
    const want = segmentsOf(prefix)
    if (want.length > base && want.length <= parts.length && want.every((part, i) => part === parts[i])) base = want.length
  }
  if (VERSION.test(parts[base] ?? '')) base++
  return '/' + parts.slice(0, Math.min(parts.length, base + 1)).join('/')
}

export async function selectSources(appRoot, observed = [], prefixes = []) {
  const files = []
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.name.startsWith('.')) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) { if (!skippedSource(entry.name + '/x.js')) await walk(full) }
      else if (entry.isFile() && !skippedSource(relative(appRoot, full))) files.push(full)
    }
  }
  await walk(appRoot)
  const anchors = [...new Set(observed.map(item => resourceOf(item.path, prefixes)))]
  const operations = observed.map(item => item.operationName).filter(Boolean)
  const scored = []
  for (const file of files.sort()) {
    if ((await stat(file)).size > MAX_FILE) continue
    const text = await readFile(file, 'utf8')
    const hits = anchors.filter(anchor => text.includes(anchor.split('/').at(-1))).length + operations.filter(name => text.includes(name)).length
    const score = hits * 10 + (API_MARKERS.test(text) ? 1 : 0)
    if (score) scored.push({ path: relative(appRoot, file).split(sep).join('/'), score,
      text: text.split('\n').map(line => SECRET_LINE.test(line) ? '/* [line removed: looked like a secret] */' : line).join('\n') })
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  const chosen = []
  let total = 0
  for (const item of scored) {
    if (total + item.text.length > MAX_PROMPT_SOURCE) continue
    chosen.push(item)
    total += item.text.length
  }
  return chosen.sort((a, b) => a.path.localeCompare(b.path)).map(({ path, text }) => ({ path, text }))
}

export function buildPrompt({ observed, resources, sources }) {
  return [
    'You write a declarative JSON fake-backend file for a local web app, from its source code only.',
    'Reply with ONLY one JSON object, no prose and no code fences. Invent small, obviously fake seed data (2-3 records).',
    'Format: {"version":1,"collections":{"<name>":{"idField":"id","seed":[{...}]}},"routes":[...]}',
    'Each route: {"method":"GET|POST|PUT|PATCH|DELETE","path":"/literal/:param", ...one of:',
    '  "reply":{"json":<value>}                    static JSON (optional "status", optional "echo":["field"] copies request fields into the reply object)',
    '  "collection":"<name>","op":"list|get|create|update|delete"  in-memory records; get/update/delete use :id (or "idParam");',
    '     create/update copy "fields":["a","b"] from the request body and apply "set":{...}; "wrap":["data","orders"] nests the result.',
    'GraphQL: method POST, the GraphQL path, plus "operationName":"<Name>"; input comes from "variables"; use "wrap":["data","<field>"].',
    'Never use regex, wildcards, redirects, cookies, headers other than content-type, or keys not listed here.',
    'Cover each RESOURCE below completely (every call the source makes under it), matching the response shapes the code reads.',
    'Do not add routes outside these resources.',
    '', 'RESOURCES:', ...resources.map(item => '- ' + item),
    '', 'REFUSED CALLS SEEN IN THE SANDBOX:', ...observed.map(item => '- ' + item.method + ' ' + item.path + (item.operationName ? ' operationName=' + item.operationName : '')),
    '', 'SOURCE FILES:', ...sources.flatMap(file => ['=== ' + file.path + ' ===', file.text]),
  ].join('\n')
}

// Anchors: a route is admitted only inside an observed resource; a GraphQL path admits only observed operations,
// never a catch-all without an operationName.
export function admitRoutes(candidate, observed, prefixes = []) {
  const resources = new Set(observed.map(item => resourceOf(item.path, prefixes)))
  const graphql = new Set(observed.filter(item => item.operationName).map(item => item.path))
  const operations = new Set(observed.filter(item => item.operationName).map(item => item.path + '#' + item.operationName))
  const routes = candidate.routes.filter(route => resources.has(resourceOf(route.path, prefixes)) && !isCatchAllGraphql(route) &&
    (route.operationName ? operations.has(route.path + '#' + route.operationName) : !(graphql.has(route.path) && route.method === 'POST')))
  return { ...candidate, routes }
}

const usedCollections = (collections, routes) => Object.fromEntries(Object.entries(collections ?? {})
  .filter(([name]) => routes.some(route => route.collection === name)))

export function mergeStubs(existing, candidate) {
  const keys = new Set((existing?.routes ?? []).map(routeKey))
  const routes = [...(existing?.routes ?? []), ...candidate.routes.filter(route => !keys.has(routeKey(route)))]
  const collections = { ...usedCollections(candidate.collections, candidate.routes), ...(existing?.collections ?? {}) }
  return { version: 1, collections: usedCollections(collections, routes), routes }
}

export function pruneStubs(stubs, matched) {
  const keep = new Set(matched)
  const routes = stubs.routes.filter(route => keep.has(routeKey(route)))
  return { version: 1, collections: usedCollections(stubs.collections, routes), routes }
}

export async function runClaude(prompt, { timeoutMs = 240_000 } = {}) {
  const child = spawn(await resolveClaudeBinary(), ['-p', '--no-session-persistence', '--strict-mcp-config',
    '--mcp-config', '{"mcpServers":{}}', '--tools', '', '--output-format', 'text'], { cwd: tmpdir(), timeout: timeoutMs, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.resume()
  child.stdin.on('error', () => {})
  child.stdin.end(prompt)
  return new Promise((done, fail) => {
    child.once('error', fail)
    child.once('close', code => code === 0 ? done(stdout) : fail(Error('claude exited with code ' + code)))
  })
}

// Catch-all GraphQL routes are dropped (and reported) before the rest of the answer is validated.
export const parseAnswer = text => {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end < start) throw Error('The AI answer had no JSON object')
  let raw
  try { raw = JSON.parse(text.slice(start, end + 1)) } catch { throw Error('The AI answer was not valid JSON') }
  const refused = Array.isArray(raw?.routes) ? raw.routes.filter(isCatchAllGraphql) : []
  if (refused.length) raw.routes = raw.routes.filter(route => !refused.includes(route))
  return { stubs: validateStubs(raw).source, refused }
}

const readJson = async file => JSON.parse(await readFile(file, 'utf8'))
const writeStubs = (root, stubs) => writePrivateFile(stubFilePath(root), JSON.stringify(stubs, null, 2) + '\n')

async function context(repo) {
  const settings = await captureDataSettings(repo)
  if (settings.sandbox !== 'declarative') throw Error('Sandbox mode is off. Turn it on privately: node scripts/flow/config-cli.mjs <repo> set sandbox declarative')
  const { repoSettings } = await import('./repo-config.mjs')
  const { appRoot } = await repoSettings(repo)
  const { rules } = await forwardedPaths(appRoot, { api: settings.api })
  return { root: settings.root, appRoot, prefixes: rules.map(rule => rule.prefix).filter(Boolean) }
}

export async function discover(repo, { ask = runClaude, noAi = process.env.INSPECTOR_NO_AI === '1' } = {}) {
  const { root, appRoot, prefixes } = await context(repo)
  const existing = await readJson(stubFilePath(root)).catch(() => null)
  if (noAi) {
    if (!existing) throw Error('INSPECTOR_NO_AI=1 and no saved sandbox stubs. Run discovery once with AI enabled.')
    return { ok: true, ai: false, cached: true, routes: existing.routes.length }
  }
  const observed = (await readJson(observedFilePath(root)).catch(() => ({}))).unstubbed ?? []
  if (!observed.length) return { ok: true, ai: false, routes: existing?.routes.length ?? 0, message: 'No refused calls to discover.' }
  const resources = [...new Set(observed.map(item => resourceOf(item.path, prefixes)))].sort()
  const sources = await selectSources(appRoot, observed, prefixes)
  const { stubs: answer, refused } = parseAnswer(await ask(buildPrompt({ observed, resources, sources })))
  const admitted = admitRoutes(answer, observed, prefixes)
  const merged = mergeStubs(existing, admitted)
  validateStubs(merged)
  await writeStubs(root, merged)
  return { ok: true, ai: true, resources, sources: sources.map(file => file.path), proposed: answer.routes.length + refused.length,
    admitted: admitted.routes.length, dropped: [...refused, ...answer.routes.filter(route => !admitted.routes.includes(route))].map(routeKey), routes: merged.routes.length }
}

export async function prune(repo) {
  const { root } = await context(repo)
  const stubs = await readJson(stubFilePath(root))
  const matched = (await readJson(observedFilePath(root)).catch(() => ({}))).matched ?? []
  if (!matched.length) throw Error('No verified routes yet. Click through the app in the sandbox, then prune.')
  const pruned = pruneStubs(stubs, matched)
  validateStubs(pruned)
  await writeStubs(root, pruned)
  return { ok: true, kept: pruned.routes.map(routeKey), removed: stubs.routes.filter(route => !matched.includes(routeKey(route))).map(routeKey) }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [repo, command] = process.argv.slice(2)
  try {
    if (!repo || !['discover', 'prune'].includes(command)) throw Error('Usage: node scripts/flow/sandbox-synthesize.mjs <repo> discover | prune')
    console.log(JSON.stringify(command === 'discover' ? await discover(repo) : await prune(repo)))
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: error.message }))
    process.exitCode = 1
  }
}
