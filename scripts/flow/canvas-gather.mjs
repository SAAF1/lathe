// `canvas.mjs gather`: save already-mapped screens as one ordered flow section.
// Nothing is built or served: each step names its map screen in `sourceFrame`.
// Guardrail: see docs/decisions/gathered-live-screens.md
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { resolveManifestContext, stageVariantContext, validateContextInput } from './context-docs.mjs'
import { gatherRefusal } from './gathered-steps.mjs'

export const maxGatheredSteps = 24
const validId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const optionalText = value => value === undefined || typeof value === 'string'

// The caller checks the canvas marker; this module stays free of canvas.mjs so
// the CLI can load it lazily without an import cycle.
export async function gatherFlow(directory, id, anchor, manifest) {
  if (!validId.test(id)) throw Error('Invalid gathered section ID: ' + id)
  const manifestDir = dirname(resolve(manifest))
  const { section, steps, context: flowContext } = JSON.parse(await readFile(manifest, 'utf8'))
  if (typeof section !== 'string' || !section.trim() || !Array.isArray(steps) || !steps.length)
    throw Error('A gathered section needs a section name and an ordered list of steps')
  if (steps.length > maxGatheredSteps) throw Error(`Gather at most ${maxGatheredSteps} screens at a time`)
  const map = JSON.parse(await readFile(join(directory, 'map.json'), 'utf8'))
  const frames = new Map((map.frames ?? []).map(frame => [frame.id, frame]))
  if (!frames.has(anchor)) throw Error('Unknown anchor frame')
  const keys = new Set()
  const stepContexts = {}
  const entries = []
  for (const step of steps) {
    const { key, frameId, label, note, reviewNote, sectionPath, context } = step ?? {}
    if (typeof key !== 'string' || !validId.test(key) || keys.has(key.toLowerCase()))
      throw Error('Invalid or duplicate gathered step: ' + key)
    if ((label !== undefined && (typeof label !== 'string' || !label.trim())) || !optionalText(note) || !optionalText(reviewNote))
      throw Error('Invalid label or note for ' + key)
    if (sectionPath !== undefined && (!Array.isArray(sectionPath) || sectionPath.length > 8 ||
        sectionPath.some(name => typeof name !== 'string' || !name.trim()))) throw Error('Invalid section path for ' + key)
    const source = typeof frameId === 'string' ? frames.get(frameId) : undefined
    const refusal = gatherRefusal(source, map)
    if (refusal) throw Error(`Screen ${JSON.stringify(frameId)} for ${key} ${refusal}`)
    keys.add(key.toLowerCase())
    if (context !== undefined) stepContexts[key] = validateRaw(await resolveManifestContext(context, manifestDir))
    entries.push({ key, label: label ?? source.label ?? source.route, route: source.route, note, reviewNote, sectionPath, sourceFrame: frameId })
  }
  const raw = flowContext === undefined ? undefined : validateRaw(await resolveManifestContext(flowContext, manifestDir))
  const variants = join(directory, 'variants')
  if (await stat(join(variants, id)).catch(() => null)) throw Error('A saved frame already uses ID ' + id)
  const record = { id, anchor, label: section, route: entries[0].route, section, steps: entries, checkpoint: [], created: Date.now() }
  const stage = await mkdtemp(join(variants, '.gathering-'))
  try {
    for (const { key } of entries) await mkdir(join(stage, 'steps', key), { recursive: true })
    await writeFile(join(stage, 'frame.json'), JSON.stringify(record))
    if (raw !== undefined) await stageVariantContext(stage, { id, kind: 'flow', anchor }, raw)
    for (const [key, text] of Object.entries(stepContexts)) {
      await stageVariantContext(join(stage, 'steps', key), { id: `${id}~${key}`, kind: 'step', anchor }, text)
    }
    await rename(stage, join(variants, id))
  } finally { await rm(stage, { recursive: true, force: true }) }
  return { id, anchor, steps: entries.map(({ key, sourceFrame }) => ({ id: `${id}~${key}`, sourceFrame })) }
}

function validateRaw(text) {
  validateContextInput(text)
  return text
}
