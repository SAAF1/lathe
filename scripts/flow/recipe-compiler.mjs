// Source-only gap-to-recipe compiler. Lathe chooses the app's own source files (never env files,
// dotfiles, seeds, tests, fixtures or mocks), sends them with the map's gaps over stdin to a local
// `claude -p --tools ""`, and keeps only recipes that pass the frozen v1 schema below.
// Guardrail: see docs/decisions/recipes-and-live-replay.md
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, relative } from 'node:path'
import { canonicalRoute } from './map-validate.mjs'
import { rejectSecrets } from './repo-config.mjs'

const excludedNames = new Set(['node_modules', 'dist', 'build', 'coverage', 'seed', 'seeds', 'seeder', 'seeders', 'test', 'tests',
  'testing', 'test-utils', 'spec', 'specs', 'fixture', 'fixtures', 'mock', 'mocks', '__tests__', '__mocks__', '__fixtures__', '__snapshots__'])
const sourceExtensions = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.vue', '.svelte'])
const formHints = /<form\b|onSubmit|useForm|<input\b|<select\b|<textarea\b|Checkbox|RadioGroup|<Select\b|Combobox|Command|Stepper|wizard|Tabs\b/i

// An app-relative path Lathe never sends: secrets, hidden files, seeds, tests and fake data.
export function isExcludedSource(path) {
  const parts = path.split(/[\\/]/).filter(Boolean)
  const name = parts.at(-1) ?? ''
  if (parts.some(part => part.startsWith('.'))) return true
  if (/^env\.local\b/i.test(name) || /\.(?:test|spec|stories|story|fixture|fixtures|mock|mocks|seed|seeds)\.[^.]+$/i.test(name)) return true
  if (parts.some(part => excludedNames.has(part.toLowerCase().split('.')[0]))) return true
  return !sourceExtensions.has(extname(name))
}

async function listSources(appRoot, directory = appRoot, found = []) {
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const path = join(directory, entry.name)
    const rel = relative(appRoot, path)
    if (entry.isDirectory() && !isExcludedSource(join(rel, 'index.js'))) await listSources(appRoot, path, found)
    else if (entry.isFile() && !isExcludedSource(rel)) found.push(rel)
  }
  return found
}

const importPattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]((?:\.{1,2}|@)\/[^'"]+)['"]/g
const importExtensions = ['', '.tsx', '.ts', '.jsx', '.js', '.mjs', '.vue', '.svelte', '/index.tsx', '/index.ts', '/index.jsx', '/index.js']

// Relative and `@/` imports of a chosen file, resolved to app sources that pass the same filter.
function importsOf(text, file, known) {
  const out = []
  for (const [, specifier] of text.matchAll(importPattern)) {
    const base = specifier.startsWith('@/') ? join('src', specifier.slice(2)) : join(dirname(file), specifier)
    const hit = importExtensions.map(suffix => base + suffix).find(path => known.has(path))
    if (hit) out.push(hit)
  }
  return out
}

// The files most likely to explain the gaps: surface and edge-state sources from the ledger, files
// with forms or pickers, files naming a gap's control, then what those files import.
export async function chooseSourceFiles(appRoot, map, { maxFiles = 40, maxBytes = 160_000 } = {}) {
  const sources = await listSources(appRoot)
  const known = new Set(sources)
  const texts = new Map(await Promise.all(sources.map(async path => [path, await readFile(join(appRoot, path), 'utf8').catch(() => '')])))
  const ledger = map.coverageLedger ?? {}
  const named = new Set([...Object.values(ledger.surfaceSources ?? {}).flat(), ...Object.values(ledger.edgeStateSources ?? {}).flat()
    .map(row => row.source)])
  const actions = (map.gaps ?? []).map(gap => gap.action).filter(action => typeof action === 'string' && action.length > 2)
  const score = path => (named.has(path) ? 5 : 0) + (formHints.test(texts.get(path)) ? 3 : 0) +
    actions.filter(action => texts.get(path).includes(action)).length * 2
  const ranked = sources.map(path => [path, score(path)]).filter(([, value]) => value > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([path]) => path)
  const chosen = []
  let bytes = 0
  const take = path => {
    const size = Buffer.byteLength(texts.get(path))
    if (chosen.includes(path) || chosen.length >= maxFiles || bytes + size > maxBytes) return false
    chosen.push(path)
    bytes += size
    return true
  }
  for (const path of ranked) if (take(path)) for (const imported of importsOf(texts.get(path), path, known)) take(imported)
  return chosen.map(path => ({ path, text: texts.get(path) }))
}

const scrubRoute = path => String(path ?? '').replace(/\/(?:\d+|[0-9a-f]{8}-[0-9a-f-]{27,})(?=\/|$)/gi, '/:id')

export function buildPrompt({ map, files, failures = [] }) {
  const captured = (map.frames ?? []).filter(frame => frame.status !== 'gap').slice(0, 80).map(frame => scrubRoute(frame.route) + ' — ' + frame.label)
  const scrubbedGaps = (map.gaps ?? []).slice(0, 60).map(gap => ({ ...gap, ...(gap.route ? { route: scrubRoute(gap.route) } : {}) }))
  return [
    'You write UI replay recipes for Lathe, a local design canvas that shows each state of a running web app.',
    'Reply with ONLY a JSON array (no prose) of at most 6 recipes for states the crawler below could not reach.',
    'Recipe: { "name": short label, "route": "/where/the/state/shows", "startRoute"?: "/where/it/starts" (only when the steps move to route within the page), "steps": [step], "expectText": text that appears only after the last step }',
    'Steps (label = the visible label or accessible name of the control, exactly as rendered):',
    '{ "op": "click", "label": "Next", "role"?: "button"|"link"|"tab"|"menuitem"|"option"|"checkbox"|"radio"|"switch", "nth"?: 0 }',
    '{ "op": "fill", "label": "Project name", "value": "Sample project" }',
    '{ "op": "select", "label": "Region", "option": "Europe" }',
    '{ "op": "check", "label": "Private", "value"?: false }',
    '{ "op": "expectText", "label": "Step 2 of 3" }',
    'Rules: never use CSS selectors, XPath, ids or class names. Use only made-up sample values, never real people, credentials or secrets.',
    'expectText must not be visible before the last step. Prefer states that reveal UI (wizard steps, validation messages, added rows, previews) over saving data.',
    ...(failures.length ? ['These recipes failed; return corrected versions:', JSON.stringify(failures.slice(0, 12))] : []),
    'Gaps: ' + JSON.stringify(scrubbedGaps),
    'Coverage ledger: ' + JSON.stringify(map.coverageLedger ?? {}),
    'Already captured: ' + JSON.stringify(captured),
    'Source files:',
    ...files.map(file => '=== ' + file.path + ' ===\n' + file.text),
  ].join('\n')
}

// The prompt goes over stdin, never argv: argv is visible in the process list and capped by the OS.
// The CLI runs with no tools from a neutral folder, so it sees only the files Lathe chose.
export function askClaude(prompt, { command = 'claude', spawnImpl = spawn, timeoutMs = 240_000 } = {}) {
  if (process.env.INSPECTOR_NO_AI === '1') return Promise.reject(Error('Local AI is off (INSPECTOR_NO_AI=1)'))
  return new Promise((done, fail) => {
    const child = spawnImpl(command, ['-p', '--tools', ''], { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs)
    child.stdout.on('data', chunk => { out += chunk })
    child.stderr.on('data', chunk => { err += chunk })
    child.on('error', error => { clearTimeout(timer); fail(error) })
    child.on('close', code => {
      clearTimeout(timer)
      if (code === 0) done(out)
      else fail(Error('claude exited with ' + code + (err ? ': ' + err.trim().slice(0, 200) : '')))
    })
    child.stdin.end(prompt)
  })
}

export function parseRecipes(text) {
  const body = String(text).replace(/```(?:json)?/g, '')
  const start = body.indexOf('[')
  const end = body.lastIndexOf(']')
  if (start < 0 || end < start) throw Error('The compiler returned no JSON array')
  const parsed = JSON.parse(body.slice(start, end + 1))
  if (!Array.isArray(parsed)) throw Error('The compiler returned no JSON array')
  return parsed
}

// Frozen recipe schema v1. Unknown keys are refused, so a selector, xpath or css key never passes,
// and a label or option shaped like a CSS or XPath selector is refused too.
const stepKeys = { click: ['role', 'nth'], fill: ['value', 'nth'], select: ['option', 'nth'], check: ['value', 'nth'], expectText: [] }
const clickRoles = new Set(['button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'checkbox', 'radio', 'switch', 'treeitem'])
const selectorShapes = [/^(?:\/\/|\.\/|xpath\s*[=:]|css\s*[=:])/i, />>/, /:nth-(?:child|of-type)\(/i, /\[\s*[\w-]+\s*[~|^$*]?=/,
  /^(?:div|span|button|input|a|li|ul|ol|form|section|main|nav|p|label|select|textarea|table|tr|td|h[1-6])(?:[#.][a-z_][\w-]+|\s*[>~+]\s*\S)/i,
  /^\.[a-z_][\w-]*$/, /^#[a-z_][\w-]*\s*[>~+.[]/]

function text(value, name, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error(name + ' must be text of 1 to ' + max + ' characters')
  if (selectorShapes.some(shape => shape.test(value.trim()))) throw Error(name + ' looks like a CSS or XPath selector: ' + value)
  return value.replace(/\s+/g, ' ').trim()
}

function route(value, name) {
  if (canonicalRoute(value) !== value) throw Error(name + ' must be a canonical app route')
  return value
}

export function validateRecipe(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('A recipe must be an object')
  const extra = Object.keys(raw).filter(key => !['name', 'route', 'startRoute', 'steps', 'expectText'].includes(key))
  if (extra.length) throw Error('Unknown recipe keys: ' + extra.join(', '))
  if (!Array.isArray(raw.steps) || !raw.steps.length || raw.steps.length > 12) throw Error('A recipe needs 1 to 12 steps')
  const steps = raw.steps.map(step => {
    if (!step || typeof step !== 'object' || !(step.op in stepKeys)) throw Error('Unknown step op: ' + step?.op)
    const unknown = Object.keys(step).filter(key => key !== 'op' && key !== 'label' && !stepKeys[step.op].includes(key))
    if (unknown.length) throw Error('Unknown ' + step.op + ' step keys: ' + unknown.join(', '))
    const clean = { op: step.op, label: text(step.label, 'A step label', 100) }
    if (step.role !== undefined && !clickRoles.has(step.role)) throw Error('Unsupported role: ' + step.role)
    if (step.role !== undefined) clean.role = step.role
    if (step.nth !== undefined && !(Number.isInteger(step.nth) && step.nth >= 0 && step.nth <= 50)) throw Error('nth must be 0 to 50')
    if (step.nth !== undefined) clean.nth = step.nth
    if (step.op === 'fill') {
      if (typeof step.value !== 'string' || step.value.length > 200) throw Error('A fill step needs a value of up to 200 characters')
      rejectSecrets(step.value, '', 'a recipe')
      clean.value = step.value
    }
    if (step.op === 'check' && step.value !== undefined) {
      if (typeof step.value !== 'boolean') throw Error('A check step value must be true or false')
      clean.value = step.value
    }
    if (step.op === 'select') clean.option = text(step.option, 'A select option', 100)
    return clean
  })
  if (!steps.some(step => step.op !== 'expectText')) throw Error('A recipe needs at least one action step')
  const recipe = { name: text(raw.name, 'The name', 80), route: route(raw.route, 'route') }
  if (raw.startRoute !== undefined && raw.startRoute !== raw.route) recipe.startRoute = route(raw.startRoute, 'startRoute')
  Object.assign(recipe, { steps, expectText: text(raw.expectText, 'expectText', 120) })
  return { id: recipeId(recipe), ...recipe }
}

export function recipeId({ route, startRoute, steps, expectText }) {
  return createHash('sha256').update(JSON.stringify([route, startRoute ?? null, steps, expectText])).digest('hex').slice(0, 16)
}

// One AI call: choose sources, ask, then keep valid recipes and report the refused ones.
export async function compileRecipes({ appRoot, map, ask = askClaude, failures = [] }) {
  const files = await chooseSourceFiles(appRoot, map)
  const recipes = []
  const rejected = []
  for (const raw of parseRecipes(await ask(buildPrompt({ map, files, failures })))) {
    try { recipes.push(validateRecipe(raw)) } catch (error) { rejected.push({ recipe: raw, error: error.message }) }
  }
  return { recipes, rejected, files: files.map(file => file.path) }
}
