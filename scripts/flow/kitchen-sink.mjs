// Generates a standalone, git-excluded component sheet ("kitchen sink") inside an app checkout:
// an HTML entry, a mount-only script, a components-only specimens file and a stylesheet. Tracked files,
// .gitignore and routes are never touched, and only files carrying the Lathe marker are overwritten or removed.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { loopbackUrl } from './canvas-probe.mjs'
import { MARKER, htmlSource, mountSource, planCards, specimensSource, styleSource } from './kitchen-sink-specimens.mjs'
import { repoSettings } from './repo-config.mjs'

const exec = promisify(execFile)
export const KITCHEN_SINK_PATH = '/lathe-kitchen-sink.html'
const HTML = 'lathe-kitchen-sink.html', SPECIMENS = 'LatheKitchenSink', MOUNT = 'lathe-kitchen-sink', CSS = 'lathe-kitchen-sink.css'
const uiKitDir = /(?:^|\/)(?:ui|primitives)\//i
const componentDir = /(?:^|\/)(?:components?|ui|primitives)\//i
const reserved = ['React', 'LatheKitchenSink', 'LatheSpecimenBoundary', 'Specimen', 'SpecimenCard', 'ReactDOM', 'createRoot']
const posix = path => path.split(sep).join('/')
const read = path => readFile(path, 'utf8').catch(() => null)
const readJson = async path => JSON.parse(await read(path) ?? 'null')
const srcDirOf = appRoot => existsSync(join(appRoot, 'src')) ? join(appRoot, 'src') : appRoot

function layout(appRoot, ext) {
  const src = srcDirOf(appRoot)
  return { html: join(appRoot, HTML), mount: join(src, MOUNT + '.' + ext), specimens: join(src, SPECIMENS + '.' + ext), css: join(src, CSS) }
}

async function exportedNames(path) {
  const { parse } = await import('@babel/parser')
  const ast = parse(await readFile(path, 'utf8'), { sourceType: 'module', plugins: ['jsx', 'typescript'] })
  const named = new Set()
  let fallback = null
  for (const node of ast.program.body) {
    if (node.type === 'ExportNamedDeclaration' && node.exportKind !== 'type') {
      const declaration = node.declaration
      if (declaration?.id) named.add(declaration.id.name)
      for (const item of declaration?.declarations ?? []) if (item.id.type === 'Identifier') named.add(item.id.name)
      for (const spec of node.specifiers) if (spec.exportKind !== 'type' && spec.exported.type === 'Identifier') named.add(spec.exported.name)
    }
    if (node.type === 'ExportDefaultDeclaration') fallback = node.declaration.id?.name ?? node.declaration.name ?? null
  }
  named.delete('default')
  const capital = name => /^[A-Z]/.test(name ?? '')
  return { named: new Set([...named].filter(capital)), fallback: capital(fallback) && !named.has(fallback) ? fallback : null }
}

async function findStylesheet(appRoot, src) {
  const html = await read(join(appRoot, 'index.html'))
  const entry = html?.match(/<script[^>]+type=["']module["'][^>]+src=["']([^"']+)["']/)?.[1]
  const entryCode = entry && await read(resolve(appRoot, entry.replace(/^\//, '')))
  const imported = entryCode?.match(/import\s+['"](\.[^'"]+\.css)['"]/)?.[1]
  const shadcn = (await readJson(join(appRoot, 'components.json')).catch(() => null))?.tailwind?.css
  const candidates = [imported && resolve(dirname(resolve(appRoot, entry.replace(/^\//, ''))), imported), shadcn && resolve(appRoot, shadcn),
    ...['index.css', 'styles.css', 'globals.css', 'global.css', 'app.css', 'App.css', 'main.css', 'styles/globals.css', 'app/globals.css'].map(name => join(src, name))]
  const found = candidates.find(path => path && existsSync(path))
  return found ? { path: found, text: await read(found) } : null
}

const tailwind4Plugins = ['@tailwindcss/postcss', '@tailwindcss/vite', '@tailwindcss/cli', '@tailwindcss/webpack']
async function usesTailwind4(appRoot, stylesheet) {
  if (/@import\s+(?:url\()?["']tailwindcss["']/.test(stylesheet?.text ?? '')) return true
  const pkg = await readJson(join(appRoot, 'package.json')).catch(() => null)
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies }
  return tailwind4Plugins.some(name => name in deps) || /^(?:[\^~>= ]*)?(?:[4-9]|\d{2,})(?:\.|$)/.test((deps.tailwindcss ?? '').trim())
}

async function legacyReactRoot(appRoot) {
  const version = (await readJson(join(appRoot, 'node_modules', 'react-dom', 'package.json')).catch(() => null))?.version
  return Boolean(version && Number(version.split('.')[0]) < 18)
}

// Discovers local UI components (files under components/, ui/ or primitives/) and plans the sheet.
export async function planKitchenSink(appRoot) {
  const { discoverComponentCatalog } = await import('../../component-catalog.mjs')
  const src = srcDirOf(appRoot)
  const { definitions } = await discoverComponentCatalog(src, { includeVisualRoots: true })
  const inUiKit = definitions.filter(item => uiKitDir.test(posix(item.source)))
  const scoped = inUiKit.length ? inUiKit : definitions.filter(item => componentDir.test(posix(item.source)))
  const bySource = Map.groupBy(scoped, item => item.source)
  const ext = existsSync(join(appRoot, 'tsconfig.json')) || [...bySource.keys()].some(file => /\.tsx?$/.test(file)) ? 'tsx' : 'jsx'
  const taken = new Set(reserved), files = []
  for (const [source, items] of [...bySource].sort(([a], [b]) => a.localeCompare(b))) {
    const exports = await exportedNames(join(src, source)).catch(() => null)
    if (!exports) continue
    const aliases = new Map()
    for (const name of [...exports.named, exports.fallback].filter(Boolean)) {
      let alias = name
      for (let n = 2; taken.has(alias); n++) alias = name + '_' + n
      taken.add(alias)
      aliases.set(name, alias)
    }
    let specifier = './' + posix(relative(src, join(src, source))).replace(/\.[cm]?[jt]sx?$/, '')
    if (basename(specifier) === 'index') specifier = dirname(specifier)
    files.push({ source: posix(relative(appRoot, join(src, source))), specifier, fallback: exports.fallback, aliases,
      exports: new Set(aliases.keys()), definitions: new Map(items.map(item => [item.name, item])), alias: name => aliases.get(name) })
  }
  const { cards, skipped } = planCards(files)
  const imports = files.flatMap(file => {
    const used = new Set(cards.filter(card => card.source === file.source).flatMap(card => card.imports))
    const named = [...used].filter(name => name !== file.fallback).sort().map(name => file.alias(name) === name ? name : name + ' as ' + file.alias(name))
    const parts = [used.has(file.fallback) && file.alias(file.fallback), named.length && '{ ' + named.join(', ') + ' }'].filter(Boolean)
    return parts.length ? [`import ${parts.join(', ')} from ${JSON.stringify(file.specifier)}`] : []
  })
  const stylesheet = await findStylesheet(appRoot, src)
  return { appRoot, ext, paths: layout(appRoot, ext), cards, skipped, imports, stylesheet, tailwind4: await usesTailwind4(appRoot, stylesheet),
    legacyRoot: await legacyReactRoot(appRoot) }
}

async function gitInfo(appRoot) {
  try {
    const run = async (...args) => (await exec('git', ['-C', appRoot, ...args])).stdout.trim()
    return { top: await run('rev-parse', '--show-toplevel'), exclude: resolve(appRoot, await run('rev-parse', '--git-path', 'info/exclude')), run }
  } catch { return null }
}

const startMarker = '# lathe-kitchen-sink start'
const endMarker = '# lathe-kitchen-sink end'
const startLine = startMarker + ' (generated component sheet; remove with node scripts/flow/kitchen-sink.mjs <repo> --clean)'

// Merges or removes only this app's paths in .git/info/exclude so sibling apps in a monorepo
// or sibling worktrees keep their exclusions, and a damaged unclosed marker never drops user rules.
async function updateExclude(git, paths, mode) {
  const raw = await read(git.exclude)
  if (mode === 'remove' && (raw === null || !raw.includes(startMarker))) return
  const lines = (raw ?? '').replace(/\r\n/g, '\n').split('\n')
  if (lines.length && lines.at(-1) === '') lines.pop()
  const outside = [], inside = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(startMarker)) {
      const end = lines.indexOf(endMarker, i + 1)
      if (end !== -1) {
        for (let j = i + 1; j < end; j++) if (lines[j].trim()) inside.push(lines[j])
        i = end
        continue
      }
    }
    outside.push(lines[i])
  }
  while (outside.length && outside.at(-1) === '') outside.pop()
  const entries = paths.map(path => '/' + posix(relative(git.top, path)))
  const drop = new Set(entries)
  const next = mode === 'add' ? [...new Set([...inside, ...entries])] : inside.filter(line => !drop.has(line))
  const out = [...outside, ...(next.length ? [startLine, ...next, endMarker] : [])]
  await mkdir(dirname(git.exclude), { recursive: true })
  await writeFile(git.exclude, out.length ? out.join('\n') + '\n' : '')
}

const isOurs = text => text.slice(0, 400).includes(MARKER)
const refuse = reason => ({ ok: false, reason })

export async function generateKitchenSink(appRoot) {
  if (!existsSync(join(appRoot, 'index.html'))) return refuse('This app has no index.html entry, so a standalone sheet page cannot be served. ' +
    'Show your components on a page of your own and set componentsUrl to its address.')
  const plan = await planKitchenSink(appRoot)
  if (!plan.cards.length) return refuse('No local UI components were found in folders named components, ui or primitives, so no sheet was written.')
  const targets = Object.values(plan.paths)
  for (const path of targets) {
    const text = await read(path)
    if (text !== null && !isOurs(text)) return refuse(posix(relative(appRoot, path)) + ' already exists and was not generated by Lathe. Move it away and try again.')
  }
  const git = await gitInfo(appRoot)
  const tracked = git && (await git.run('ls-files', '--', ...targets)).split('\n').filter(Boolean)
  if (tracked?.length) return refuse(tracked.join(', ') + ' is tracked by git. Lathe only writes untracked, git-excluded files.')
  const { paths, ext } = plan
  const style = plan.stylesheet && './' + posix(relative(dirname(paths.css), plan.stylesheet.path))
  if (git) await updateExclude(git, targets, 'add')
  await writeFile(paths.specimens, specimensSource(plan))
  await writeFile(paths.mount, mountSource({ ext, legacyRoot: plan.legacyRoot }))
  await writeFile(paths.css, styleSource({ stylesheet: style, tailwind4: plan.tailwind4, specimensFile: basename(paths.specimens) }))
  await writeFile(paths.html, htmlSource({ mountPath: './' + posix(relative(appRoot, paths.mount)) }))
  return { ok: true, appRoot, path: KITCHEN_SINK_PATH, files: targets.map(path => posix(relative(appRoot, path))), gitExcluded: Boolean(git),
    stylesheet: style ?? null, tailwind4: plan.tailwind4, components: plan.cards.map(({ name, source, cells }) => ({ name, source, specimens: cells.length })),
    skipped: plan.skipped }
}

export async function cleanKitchenSink(appRoot) {
  const removed = [], kept = [], toUnexclude = []
  for (const path of new Set([...Object.values(layout(appRoot, 'tsx')), ...Object.values(layout(appRoot, 'jsx'))])) {
    const text = await read(path)
    if (text === null) { toUnexclude.push(path); continue }
    if (isOurs(text)) { await rm(path); removed.push(posix(relative(appRoot, path))); toUnexclude.push(path) } else kept.push(posix(relative(appRoot, path)))
  }
  const git = await gitInfo(appRoot)
  if (git && toUnexclude.length) await updateExclude(git, toUnexclude, 'remove')
  return { ok: true, appRoot, removed, kept }
}

const cardPattern = /<SpecimenCard name=(?:\{("(?:\\.|[^"\\])*")\}|("[^"]*")) source=(?:\{("(?:\\.|[^"\\])*")\}|("[^"]*"))>/g
// The generated sheet's cards, read back from its specimens file, or null when no sheet was generated.
export async function readKitchenSink(appRoot) {
  if (!appRoot || !isOurs(await read(join(appRoot, HTML)) ?? '')) return null
  for (const ext of ['tsx', 'jsx']) {
    const text = await read(layout(appRoot, ext).specimens)
    if (!text || !isOurs(text)) continue
    const components = [...text.matchAll(cardPattern)].map(match => ({ name: JSON.parse(match[1] ?? match[2]), source: JSON.parse(match[3] ?? match[4]) }))
    return { path: KITCHEN_SINK_PATH, components }
  }
  return null
}

async function isServedSheet(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1500) })
    return response.ok && (await response.text()).includes('lathe-kitchen-sink-root')
  } catch { return false }
}

// The component sheet for the Design System Sheet. Through Proxy-Canvas, an address on the upstream app loads
// as a path on the proxy's own origin, so Command-click can inspect it; any other address stays as configured.
// Generated sheets are probed once before filling per-card frames so an unserved file on disk never falls back
// to the app's home page inside every component card.
export function componentSheetSource({ appRoot, componentsUrl = null, upstreamPort = null }) {
  let configured = null, configuredProbe = null
  if (componentsUrl) {
    try {
      const url = loopbackUrl(componentsUrl)
      url.hash = ''
      configuredProbe = url.href
      configured = upstreamPort && Number(url.port || 80) === Number(upstreamPort) ? url.pathname + url.search : url.href
    } catch { configured = null }
  }
  return async () => {
    const generated = await readKitchenSink(appRoot)
    const url = configured ?? (upstreamPort && generated ? generated.path : null)
    if (!url) return null
    const isGenerated = generated && new URL(url, 'http://localhost').pathname === generated.path
    if (!isGenerated) return { url, components: [] }
    const probeUrl = configuredProbe ?? (upstreamPort ? `http://127.0.0.1:${upstreamPort}${generated.path}` : null)
    const live = probeUrl ? await isServedSheet(probeUrl) : false
    if (!live) return configured ? { url, components: [] } : null
    return { url, components: generated.components }
  }
}

function report(result, repo) {
  if (!result.ok) return result.reason
  if (result.removed) return result.removed.length ? 'Removed the generated component sheet: ' + result.removed.join(', ') +
    (result.kept.length ? '. Left alone (not generated by Lathe): ' + result.kept.join(', ') : '') : 'No generated component sheet was found.'
  return ['Generated a component sheet with ' + result.components.length + ' components: ' + result.components.map(item => item.name).join(', ') + '.',
    'Files' + (result.gitExcluded ? ' (hidden from git by .git/info/exclude)' : '') + ': ' + result.files.join(', '),
    ...(result.skipped.length ? ['Left out: ' + result.skipped.map(item => item.name + ' (' + item.reason + ')').join(', ')] : []),
    'Open it at your app address + ' + result.path + ' (Parcel: add ' + HTML + ' to your dev command).',
    'Then set it as the components page: node scripts/flow/config-cli.mjs ' + repo + ' set componentsUrl http://localhost:<port>' + result.path,
    'Remove it with: node scripts/flow/kitchen-sink.mjs ' + repo + ' --clean'].join('\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true,
      options: { app: { type: 'string' }, clean: { type: 'boolean' }, json: { type: 'boolean' } } })
    if (positionals.length !== 1) throw Error('Usage: node scripts/flow/kitchen-sink.mjs <repo> [--app <dir>] [--clean] [--json]')
    const settings = await repoSettings(positionals[0], values.app ? { app: values.app } : {})
    if (!settings.appRoot) throw Error('Pick the app folder: node scripts/flow/kitchen-sink.mjs <repo> --app <dir>')
    const result = values.clean ? await cleanKitchenSink(settings.appRoot) : await generateKitchenSink(settings.appRoot)
    console.log(values.json ? JSON.stringify(result, null, 2) : report(result, positionals[0]))
    if (!result.ok) process.exitCode = 2
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
