import { readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { flowPath } from '../../extension/flow-attachment.js'
import { serveWorkspaceAsset } from './workspace-assets.mjs'

const suiteAssets = new Set(['journey-suite-view.mjs', 'journey-suite.css', 'workspace.css'])
const journeyAssets = new Set(['recorded-journey.mjs', 'recorded-journey.css', 'workspace.css',
  'render-frames.mjs', 'sharp-previews.mjs'])
const id = /^[0-9a-f]{64}$/
const image = /^frame-[0-9a-f]{64}\.png$/

export const recordedTestsPath = flowPath + 'recorded-tests/'

// A workspace owns its recordings. Resolve the marker without accepting a
// symlink to a separate project's evidence.
async function workspaceRecordedTests(directory) {
  const root = await realpath(directory)
  const suite = join(root, 'recorded-tests')
  const manifest = join(suite, 'suite.json')
  return await realpath(manifest).catch(() => null) === manifest ? suite : null
}

async function readOwnedFile(root, path) {
  const file = join(root, path)
  if (await realpath(file) !== file) throw Error('Recorded asset leaves its directory')
  return readFile(file)
}

export async function canvasRecordedFlows(directory) {
  const root = await workspaceRecordedTests(directory)
  if (!root) return []
  const suite = JSON.parse(await readOwnedFile(root, 'suite.json'))
  if (suite.version !== 1 || !Array.isArray(suite.rows)) return []
  const keys = [...new Set(suite.rows.filter(row => row.status === 'flow' && id.test(row.journey ?? '')).map(row => row.journey))]
  const flows = await Promise.all(keys.map(async key => {
    const source = 'journeys/' + key + '/'
    try {
      const journey = JSON.parse(await readOwnedFile(root, source + 'journey.json'))
      if (journey.version !== 1 || journey.id !== key || journey.status !== 'passed' ||
          typeof journey.title !== 'string' || !Array.isArray(journey.frames) || journey.frames.length < 2) return null
      const frames = journey.frames.map(frame => {
        if (!id.test(frame.id ?? '') || !image.test(frame.image ?? '') || typeof frame.label !== 'string' ||
            !Number.isSafeInteger(frame.width) || !Number.isSafeInteger(frame.height) ||
            frame.width < 1 || frame.height < 1 || frame.width * frame.height > 32_000_000) throw Error('Invalid recorded frame')
        return { id: 'recorded-' + frame.id, label: frame.label, width: frame.width, height: frame.height,
          image: 'recorded-tests/' + source + frame.image, recorded: true }
      })
      if (new Set(frames.map(frame => frame.id)).size !== frames.length) return null
      const connections = frames.slice(1).map((frame, index) => ({ from: frames[index].id, to: frame.id, observed: true }))
      return { key: 'recorded-' + key, baseId: frames[0].id, label: journey.title, frames, connections, recorded: true }
    } catch {
      return null
    }
  }))
  return flows.filter(Boolean)
}

export async function serveCanvasRecording(response, directory, relative) {
  if (!/^journeys\/([0-9a-f]{64})\/frame-[0-9a-f]{64}\.png$/.test(relative)) return response.writeHead(404).end()
  const root = await workspaceRecordedTests(directory)
  if (!root) return response.writeHead(404).end()
  const data = await readOwnedFile(root, relative)
  response.writeHead(200, { 'content-type': 'image/png',
    'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' }).end(data)
}

export async function serveRecordedTestAsset(response, directory, relative, suite) {
  const nested = suite && /^journeys\/([0-9a-f]{64})\/(.*)$/.exec(relative ?? '')
  const asset = nested ? nested[2] : relative
  const catalog = suite && !nested
  if (asset === '') return serveWorkspaceAsset(flowPath + (catalog ? 'journey-suite.html' : 'recorded-journey.html'), response)
  if ((catalog ? suiteAssets : journeyAssets).has(asset)) return serveWorkspaceAsset(flowPath + asset, response)
  const allowed = catalog ? asset === 'suite.json' : asset === 'journey.json' || image.test(asset ?? '')
  if (!allowed) return response.writeHead(404).end()
  const root = await realpath(directory)
  const data = await readOwnedFile(root, relative)
  const type = image.test(asset) ? 'image/png' : 'application/json'
  response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(data)
}
