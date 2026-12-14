import { withSourcePreview } from './source-preview.mjs'
import { copyComponentPhotos } from './component-photo-files.mjs'
import { cp, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile, lstat } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { canvasActivity, recordResponse } from './canvas-activity.mjs'
import { validateMap, validateRoute } from './map-validate.mjs'
import { runContextCli } from './context-cli.mjs'
import { stageVariantContext, validateContextInput } from './context-docs.mjs'

const marker = 'canvas-project.json'
const captureFile = /^(map\.json|audit\.json|previews\.json|frame-\d+(?:\.png|-thumb\.webp|-(desktop|tablet|phone)(-hug)?(-2x)?\.webp))$/
const validId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const missing = error => { if (error.code !== 'ENOENT') throw error }

async function projectBinding(project) {
  const source = await realpath(project)
  const id = createHash('sha256').update(source).digest('hex')
  return join(process.env.INSPECTOR_CANVAS_HOME || join(process.env.INSPECTOR_STATE_DIR || join(homedir(), '.localhost-inspector'), 'canvases'), id + '.json')
}

export async function linkedCanvas(project) {
  const record = await json(await projectBinding(project)).catch(missing)
  if (record && !(await canvasProject(record.directory))) throw Error('Saved canvas directory is unavailable: ' + record.directory)
  return record?.directory
}

export async function projectAuthoringStyles(project, binding = project, canvasDirectory) {
  const { authoringStyles } = await import('../../variables-catalog.mjs')
  const canvas = canvasDirectory ?? await linkedCanvas(binding)
  const state = canvas && await json(join(canvas, 'inspector-state.json')).catch(missing)
  return authoringStyles(project, state?.registrations)
}

export async function canvasProject(directory) {
  if (!directory) return null
  const record = await json(join(directory, marker)).catch(missing)
  if (record && record.version !== 1) throw Error('Unsupported canvas version')
  return record
}

async function initCanvas(directory, map, project) {
  const target = resolve(directory)
  const root = await realpath(map)
  const parsed = await json(join(root, 'map.json'))
  if (!Array.isArray(parsed.frames)) throw Error('Expected a captured canvas map')
  if (parsed.capturing) throw Error('Wait for capture to finish before creating a saved canvas')
  parsed.frames = parsed.frames.map(frame => ({ steps: [], checkpoint: [], ...frame }))
  validateMap(parsed, { strict: true })
  await mkdir(dirname(target), { recursive: true })
  const parent = await realpath(dirname(target))
  if (parent === root || parent.startsWith(root + sep)) throw Error('Choose a canvas directory outside the capture')
  // Tests and disposable evaluations may explicitly use temporary locations.
  if (project) {
    const transient = await Promise.all([tmpdir(), '/tmp'].map(path => realpath(path).catch(missing)))
    if (transient.some(path => path && (parent === path || parent.startsWith(path + sep)))) throw Error('Choose a permanent directory for a linked project')
  }
  const stage = await mkdtemp(join(parent, '.canvas-import-'))
  try {
    for (const name of await readdir(root)) {
      if (name !== 'map.json' && captureFile.test(name)) await cp(join(root, name), join(stage, name))
    }
    await copyComponentPhotos(root, stage)
    await writeFile(join(stage, 'map.json'), JSON.stringify(parsed, null, 2))
    await mkdir(join(stage, 'variants'))
    await writeFile(join(stage, marker), JSON.stringify({ version: 1 }))
    await rename(stage, target)
  } finally { await rm(stage, { recursive: true, force: true }) }
  if (project) await bindCanvas(target, project)
}

async function bindCanvas(directory, project) {
  if (!(await canvasProject(directory))) throw Error('Expected an initialized canvas')
  const path = await projectBinding(project)
  await mkdir(dirname(path), { recursive: true })
  await register(path, { directory: await realpath(directory) })
}

async function register(path, record) {
  const staging = path + '.' + randomUUID()
  try {
    await writeFile(staging, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
    try { await link(staging, path) } catch (error) {
      if (error.code !== 'EEXIST' || JSON.stringify(await json(path)) !== JSON.stringify(record)) throw error
    }
  } finally { await rm(staging, { force: true }) }
}

async function add(directory, id, anchor, label, preview, route, source, section, note, steps, context) {
  if (!(await canvasProject(directory))) throw Error('Expected an initialized canvas')
  if (!validId.test(id) || !label.trim()) throw Error('Invalid variant ID, label or route')
  validateRoute(route)
  if (context?.raw !== undefined) validateContextInput(context.raw)
  if (context?.steps) {
    for (const raw of Object.values(context.steps)) validateContextInput(raw)
  }
  const map = await json(join(directory, 'map.json'))
  if (!map.frames.some(frame => frame.id === anchor)) throw Error('Unknown anchor frame')
  const frame = { id, anchor, label, route, section, note, steps: steps ?? [], checkpoint: [], created: Date.now() }
  validateMap({ frames: [...map.frames.map(item => ({ steps: [], checkpoint: [], ...item })), frame] }, { strict: true })
  const root = await realpath(preview)
  const variants = await realpath(join(directory, 'variants'))
  if (variants === root || variants.startsWith(root + sep)) throw Error('Choose a built preview directory outside the canvas')
  if (!(await stat(join(root, 'index.html'))).isFile()) throw Error('Expected a built preview with index.html')
  const stage = await mkdtemp(join(variants, '.adding-'))
  try {
    if (steps) for (const step of steps) await mkdir(join(stage, 'steps', step.key), { recursive: true })
    await cp(root, join(stage, 'preview'), { recursive: true, filter: async source => {
      const item = await lstat(source)
      if (!item.isDirectory() && !item.isFile()) throw Error('Preview contains a link or special file: ' + basename(source))
      return true
    } })
    if (source) await register(join(stage, 'source.json'), { path: relative(await realpath(directory), await realpath(source)) })
    await writeFile(join(stage, 'frame.json'), JSON.stringify(frame))
    if (context?.raw !== undefined) {
      await stageVariantContext(stage, { id, kind: steps ? 'flow' : 'variant', anchor, derivedFrom: context.derivedFrom }, context.raw)
    }
    if (steps && context?.steps) {
      for (const [stepKey, raw] of Object.entries(context.steps)) {
        await stageVariantContext(join(stage, 'steps', stepKey), { id: `${id}~${stepKey}`, kind: 'step', anchor }, raw)
      }
    }
    await rename(stage, join(variants, id))
    invalidateCanvasCatalog(directory, id)
  } finally { await rm(stage, { recursive: true, force: true }) }
}

async function resolveManifestContext(value, baseDir) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw Error('Expected manifest context to be a markdown string or file path')
  if (value.startsWith('---\n') || value.startsWith('---\r\n')) return value
  return readFile(resolve(baseDir, value), 'utf8')
}

async function addFlow(directory, id, anchor, preview, manifest, source, config, build) {
  const manifestDir = dirname(resolve(manifest))
  const { section, steps, context: flowContext } = await json(manifest)
  if (typeof section !== 'string' || !section.trim() || !Array.isArray(steps) || !steps.length)
    throw Error('A flow needs a section name and an ordered list of steps')
  const keys = new Set()
  const stepContexts = {}
  const entries = await Promise.all(steps.map(async ({ key, label, route, note, reviewNote, sectionPath, context }) => {
    if (typeof key !== 'string' || !validId.test(key) || keys.has(key.toLowerCase()) ||
        typeof label !== 'string' || !label.trim() || typeof route !== 'string' ||
        (reviewNote !== undefined && typeof reviewNote !== 'string') ||
        (note !== undefined && typeof note !== 'string')) throw Error('Invalid or duplicate flow step: ' + key)
    if (sectionPath !== undefined && (!Array.isArray(sectionPath) || sectionPath.length > 8 ||
        sectionPath.some(name => typeof name !== 'string' || !name.trim()))) throw Error('Invalid section path for ' + key)
    validateRoute(route)
    keys.add(key.toLowerCase())
    if (context !== undefined) stepContexts[key] = await resolveManifestContext(context, manifestDir)
    return { key, label, route, note, reviewNote, sectionPath }
  }))
  const raw = await resolveManifestContext(flowContext, manifestDir)
  const hasContext = raw !== undefined || Object.keys(stepContexts).length > 0
  const publish = (output, app = source) => add(directory, id, anchor, section, output, entries[0].route, app, section, undefined, entries,
    hasContext ? { raw, steps: stepContexts } : undefined)
  if (preview) await publish(preview)
  else await withSourcePreview(source, config, 'inherit', publish, { build })
}

export async function addSourceVariant(directory, id, anchor, label, route, source, section, note, context, options) {
  validateRoute(route)
  if (context?.raw !== undefined) validateContextInput(context.raw)
  await withSourcePreview(source, undefined, ['ignore', 2, 2], (output, app) =>
    add(directory, id, anchor, label, output, route, app, section, note, undefined, context), options)
}

async function attachSource(directory, id, source) {
  const [owner, step, extra] = id.split('~')
  if (!validId.test(owner) || (step !== undefined && !validId.test(step)) || extra !== undefined || !(await canvasProject(directory))) throw Error('Expected a saved canvas frame')
  const frame = join(directory, 'variants', owner)
  const record = await json(join(frame, 'frame.json'))
  if (record.id !== owner || (step && !record.steps?.some(entry => entry.key === step))) throw Error('Unknown saved frame')
  await register(join(frame, 'source.json'), { path: relative(await realpath(directory), await realpath(source)) })
}

const catalogs = new Map()

export function invalidateCanvasCatalog(directory, owner) {
  const key = resolve(directory)
  if (!owner) { catalogs.delete(key); return }
  const catalog = catalogs.get(key)
  if (catalog) {
    catalog.names = null
    catalog.frames.delete(owner)
  }
}

function sameFile(left, right) {
  return left && right && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

export async function canvasVariants(directory, owner) {
  const key = resolve(directory)
  const root = join(key, 'variants')
  let catalog = catalogs.get(key)
  if (!catalog) {
    catalog = { frames: new Map() }
    catalogs.set(key, catalog)
  }
  const directoryStamp = await stat(root)
  if (!catalog.names || !sameFile(catalog.stamp, directoryStamp)) {
    const entries = await readdir(root, { withFileTypes: true })
    catalog.names = new Set(entries.filter(item => item.isDirectory() && validId.test(item.name)).map(item => item.name))
    catalog.stamp = directoryStamp
    for (const name of catalog.frames.keys()) if (!catalog.names.has(name)) catalog.frames.delete(name)
  }
  const names = owner ? (catalog.names.has(owner) ? [owner] : []) : [...catalog.names]
  async function read(name) {
    const path = join(root, name, 'frame.json')
    const version = statSync(path)
    const cached = catalog.frames.get(name)
    if (sameFile(cached?.version, version)) return cached.read
    const read = json(path).then(frame => {
      if (frame.id !== name) throw Error('Mismatched saved frame ID')
      return frame
    }).catch(error => {
      if (catalog.frames.get(name)?.read === read) catalog.frames.delete(name)
      throw error
    })
    catalog.frames.set(name, { version, read })
    return read
  }
  const frames = []
  for (let i = 0; i < names.length; i += 64) {
    frames.push(...await Promise.all(names.slice(i, i + 64).map(read)))
  }
  return structuredClone(frames.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id)).flatMap(frame => {
    if (!frame.steps?.length) return [frame]
    return frame.steps.map(({ key, label, route, note, reviewNote, sectionPath, respondedAt }) => {
      if (typeof key !== 'string' || !validId.test(key)) throw Error('Invalid saved flow step')
      return { id: frame.id + '~' + key, anchor: frame.anchor, section: frame.section, created: frame.created,
        label, route, note, reviewNote, sectionPath, respondedAt }
    })
  }))
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'components' && args.length === 3) {
    const { lookupComponents } = await import('./component-lookup.mjs')
    const { authoringGuidance } = await import('./authoring-guidance.mjs')
    const [components, styles] = await Promise.all([lookupComponents(...args), projectAuthoringStyles(args[0])])
    console.log(JSON.stringify({ ...components, styles, authoringGuidance }, null, 2))
  }
  else if ((command === 'activity' && args.length === 1) || (command === 'respond' && args.length >= 2)) {
    const [path, ...ids] = args
    const directory = await canvasProject(path) ? path : await linkedCanvas(path) ?? path
    if (!(await stat(join(directory, 'map.json')).catch(missing))?.isFile())
      throw Error('Supply a canvas directory or an app bound to a canvas.')
    const map = await json(join(directory, 'map.json'))
    const variants = new Map((map.variants ?? []).map(item => [item.id, item]))
    if (await canvasProject(directory)) {
      for (const frame of await canvasVariants(directory)) variants.set(frame.id, frame)
    }
    const items = [...variants.values()]
    if (command === 'respond') recordResponse(directory, canvasActivity(directory, items), ids)
    console.log(JSON.stringify(canvasActivity(directory, items), null, 2))
  }
  else if ((command === 'export' && (args.length === 3 || args.length === 4)) || (command === 'import' && args.length === 2)) {
    execFileSync('python3', [fileURLToPath(new URL('./canvas-archive.py', import.meta.url)), command, ...args], { stdio: 'inherit' })
  }
  else if (command === 'init' && (args.length === 2 || args.length === 3)) await initCanvas(...args)
  else if (command === 'refresh' && args.length === 2) {
    if (!(await canvasProject(args[0]))) throw Error('Expected an initialized canvas')
    const { refreshCanvas } = await import('./canvas-refresh.mjs')
    console.log(JSON.stringify(await refreshCanvas(...args), null, 2))
    invalidateCanvasCatalog(args[0])
  }
  else if (command === 'bind' && args.length === 2) await bindCanvas(...args)
  else if (command === 'attach-source' && args.length === 3) await attachSource(...args)
  else if (command === 'add-flow' && args[3] === '--from-source') {
    const build = args.at(-2) === '--build' ? JSON.parse(args.splice(-2)[1]) : undefined
    const [directory, id, anchor, , source, manifest, config] = args
    if (!manifest || args.length > 7) throw Error('Expected --from-source APP_ROOT MANIFEST_JSON [VITE_CONFIG]')
    await addFlow(directory, id, anchor, null, manifest, source, config, build)
  }
  else if (command === 'add-flow' && (args.length === 5 || args.length === 6)) await addFlow(...args)
  else if (command === 'hook' && args.length === 1 && ['install', 'uninstall', 'status', 'check'].includes(args[0])) {
    if (args[0] === 'check') {
      const { checkVoiceDecipher } = await import('./prompt-decipher-io.mjs')
      const result = await checkVoiceDecipher()
      console.log(JSON.stringify(result, null, 2))
      if (!result.ok) process.exitCode = 1
    } else {
      const { claudeHookStatus, installClaudeHook, uninstallClaudeHook } = await import('./prompt-dropbox.mjs')
      const fn = args[0] === 'install' ? installClaudeHook : args[0] === 'uninstall' ? uninstallClaudeHook : claudeHookStatus
      console.log(JSON.stringify(await fn(), null, 2))
    }
  }
  else if (command === 'context' || command === 'section' || command === 'marks') {
    const resolveDir = async target => {
      const directory = await canvasProject(target) ? target : await linkedCanvas(target) ?? target
      if (!(await canvasProject(directory))) throw Error('Supply an initialized canvas directory or an app bound to a canvas.')
      return directory
    }
    console.log(JSON.stringify(await runContextCli(command, args, resolveDir), null, 2))
  }
  else if (command === 'add') {
    const options = new Map()
    while (['--section', '--note', '--context', '--derived-from'].includes(args.at(-2))) {
      const value = args.pop().trim()
      const flag = args.pop()
      if (!value || options.has(flag)) throw Error('Expected one value for ' + flag)
      options.set(flag, value)
    }
    if (args.length !== 6 && args.length !== 7) throw Error('Expected ID, anchor, label, preview and route')
    if (options.has('--derived-from') && !options.has('--context')) throw Error('Supply --context when using --derived-from')
    const context = options.has('--context')
      ? { raw: await readFile(options.get('--context'), 'utf8'), derivedFrom: options.get('--derived-from') }
      : undefined
    await add(...args.slice(0, 6), args[6], options.get('--section'), options.get('--note'), undefined, context)
  }
  else throw Error('Usage: canvas.mjs activity CANVAS_OR_APP | respond CANVAS_OR_APP ID [ID ...] | hook install|uninstall|status|check | context|section|marks <subcommand> CANVAS_OR_APP ... | components PROJECT (--used-in SOURCE_FILE | --find COMPONENT_NAME) | export CANVAS ZIP BUILT_ORIGINAL [PORTABLE_INSPECTOR_STATE_JSON] | import ZIP NEW_CANVAS | init CANVAS MAP [APP_DIRECTORY] | refresh CANVAS NEW_MAP | bind CANVAS APP_DIRECTORY | attach-source CANVAS ID EDITABLE_SOURCE | add-flow CANVAS ID ANCHOR BUILT_PREVIEW MANIFEST_JSON [EDITABLE_SOURCE] | add CANVAS ID ANCHOR LABEL BUILT_PREVIEW ROUTE [EDITABLE_SOURCE] [--section NAME] [--note TEXT] [--context FILE] [--derived-from ID]')
}
