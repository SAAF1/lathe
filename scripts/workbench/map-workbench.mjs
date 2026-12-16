// npm run workbench -- --map: a fresh crawl of Real Inner Lathe with the real mapper (scripts/flow/map.mjs,
// pass 1 only), then every deep recipe replayed live, merged into one connected board in Outer's canvas.
// Guardrail: see docs/decisions/real-lathe-in-lathe.md. The write gate here is Inner's own disposable journal:
// the mapper's capture browser counts Inner's helper POSTs on load (load, ping, catalogs, applyStatus) as
// writes, but they are reads. A frame or recipe is marked write-free only after two live replays through
// Outer's origin left Inner's journal revision unchanged.
import { execFile } from 'node:child_process'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { launchBrowser } from '../flow/browser-launch.mjs'
import { linkRecipeFrame } from '../flow/recipe-links.mjs'
import { workbenchCanvasMap, workbenchStates } from './fixtures.mjs'
import { innerJournal, openWorkbenchFrame } from './frame-replay.mjs'
import { recipeFrame, workbenchRecipes } from './recipes.mjs'

const run = promisify(execFile)
const mapScript = fileURLToPath(new URL('../flow/map.mjs', import.meta.url))
const labelsOf = frame => frame.steps.filter(step => step.op !== 'expectText').map(step => step.label).join('\0')
// The crawl names a state by its last control; the board keeps the workbench's names where they match.
const knownLabels = new Map([...workbenchStates.map(([, label, steps]) => ({ label, steps })), ...workbenchRecipes].map(item => [labelsOf(item), item.label]))

async function writeJsonAtomic(path, value) {
  await writeFile(path + '.tmp', JSON.stringify(value))
  await rename(path + '.tmp', path)
}

// Replays one frame twice from a fresh load; returns null when Inner's journal stayed untouched, else why not.
async function verifyLive(page, origin, frame, flowPath) {
  const before = await innerJournal(origin)
  try {
    for (let run = 0; run < 2; run++) await openWorkbenchFrame(page, origin, frame, { flowPath })
  } catch (error) { return error.message.split('\n')[0].slice(0, 200) }
  const after = await innerJournal(origin)
  if (after.revision !== before.revision || after.edits || after.pending) return 'Replay wrote to Inner\'s journal'
  return null
}

export async function mapWorkbench({ root, origin, mapOrigin, canvas, temp, flowPath, capturing = true, signal }) {
  const output = join(temp, 'mapped')
  const crawl = run(process.execPath, [mapScript, join(root, 'designs/shadcn-admin'), origin + '/__inspector-flow', output,
    '--routes', '/__inspector-flow', '--pass1-only', '--concurrency', '2'],
  { cwd: root, env: { ...process.env, INSPECTOR_NO_AI: '1' }, signal, maxBuffer: 16 * 1024 * 1024, timeout: 300000 })
  const crawlClosed = new Promise(done => crawl.child.once('close', done))
  try { await crawl } finally { await crawlClosed }
  const mapped = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
  const { viewport } = workbenchCanvasMap(mapOrigin)
  const frames = []
  const connections = [...mapped.connections]
  const gaps = [...(mapped.gaps ?? [])]
  const summary = { mappedFrames: mapped.frames.length, mappedConnections: mapped.connections.length, liveFrames: [], screenshotOnly: [], recipes: [], droppedRecipes: [] }
  const browser = await launchBrowser({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
  const onAbort = () => { void browser.close().catch(() => {}) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const page = await browser.newPage({ viewport })
    for (const found of mapped.frames) {
      signal?.throwIfAborted()
      // Pass 2 previews come from the workbench capturer, at the workbench viewport.
      const { image: _image, thumb: _thumb, imageHash: _imageHash, thumbHash: _thumbHash, status: _status, ...frame } = found
      frame.label = knownLabels.get(labelsOf(frame)) ?? frame.label
      const failure = await verifyLive(page, origin, frame, flowPath)
      if (failure) summary.screenshotOnly.push(frame.label + ': ' + failure)
      else {
        frame.writeCount = 0
        delete frame.liveAllowed
        summary.liveFrames.push(frame.label)
      }
      frames.push(frame)
    }
    for (const recipe of workbenchRecipes) {
      signal?.throwIfAborted()
      const frame = recipeFrame(recipe)
      // The crawl already found this state (Layers): keep the mapper's frame and its arrow.
      if (frames.some(other => labelsOf(other) === labelsOf(frame))) continue
      const failure = await verifyLive(page, origin, frame, flowPath)
      if (failure) {
        summary.droppedRecipes.push(recipe.label + ': ' + failure)
        gaps.push({ route: recipe.route, action: recipe.label, reason: 'Recipe did not verify: ' + failure })
        continue
      }
      frames.push(frame)
      linkRecipeFrame(connections, frames, recipe, frame)
      summary.recipes.push(recipe.label)
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await browser.close().catch(() => {})
  }
  const map = { ...mapped, projectName: 'Lathe workbench', origin: mapOrigin, viewport, ...(capturing ? { capturing: true } : {}), frames, connections, gaps }
  await writeJsonAtomic(join(canvas, 'map.json'), map)
  await writeJsonAtomic(join(canvas, 'previews.json'), {})
  return { ...summary, frames: frames.length, connections: connections.length }
}
