import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const maxImageSize = 32 * 1024 * 1024
const hash = value => createHash('sha256').update(value).digest('hex')

function requiredText(value, what) {
  if (typeof value !== 'string' || !value.trim()) throw Error('Missing ' + what)
  return value
}

async function readImage(root, path) {
  if (typeof path !== 'string' || isAbsolute(path)) throw Error('Expected a relative screenshot path')
  const file = await realpath(resolve(root, path))
  const suffix = relative(root, file)
  if (!suffix || suffix === '..' || suffix.startsWith('../') || isAbsolute(suffix)) {
    throw Error('Screenshot is outside the report directory')
  }
  const info = await stat(file)
  if (!info.isFile() || info.size > maxImageSize) throw Error('Expected a PNG file under 32 MiB')
  return readFile(file)
}

function pngSize(image) {
  if (!Buffer.isBuffer(image) || image.length < 33 || image.length > maxImageSize ||
      !image.subarray(0, 8).equals(pngSignature) || image.toString('ascii', 12, 16) !== 'IHDR') {
    throw Error('Expected a PNG screenshot under 32 MiB')
  }
  const width = image.readUInt32BE(16)
  const height = image.readUInt32BE(20)
  if (!width || !height || width * height > 32_000_000) throw Error('Invalid screenshot dimensions')
  return { width, height }
}

export function journeyId(source) {
  return hash(JSON.stringify([source.runner, source.testKey, source.target]))
}

// Runner adapters supply ordered checkpoints from one passed test. Only the
// public test identity, capture labels, selected evidence, and PNGs enter the canvas.
export async function importJourney(run, destination) {
  if (run?.version !== 1 || run.status !== 'passed') throw Error('Expected a passed version 1 journey')
  const { source, checkpoints } = run
  if (!Array.isArray(checkpoints) || !checkpoints.length) throw Error('No screenshots recorded by this test')
  const runner = requiredText(source?.runner, 'runner')
  const testKey = requiredText(source.testKey, 'test identity')
  const target = requiredText(source.target, 'test target')
  const title = requiredText(source.title, 'test title')
  const file = requiredText(source.file, 'test file')
  const id = journeyId({ runner, testKey, target })
  const output = resolve(destination)
  await mkdir(dirname(output), { recursive: true })
  const stage = await mkdtemp(join(dirname(output), '.journey-'))
  try {
    const frames = []
    const keys = new Set()
    for (const checkpoint of checkpoints) {
      const key = requiredText(checkpoint.key, 'checkpoint key')
      if (keys.has(key)) throw Error('Duplicate checkpoint key: ' + key)
      keys.add(key)
      const label = requiredText(checkpoint.label, 'checkpoint label')
      if (!Array.isArray(checkpoint.assertions) || checkpoint.assertions.some(value => typeof value !== 'string')) {
        throw Error('Expected an array of passed assertions for ' + label)
      }
      const content = await checkpoint.readImage()
      const dimensions = pngSize(content)
      const digest = hash(content)
      if (checkpoint.sha256 && digest !== checkpoint.sha256) throw Error('Screenshot hash mismatch for ' + label)
      const image = 'frame-' + digest + '.png'
      await writeFile(join(stage, image), content)
      frames.push({ id: hash(JSON.stringify([id, key])), key, label, image, sha256: digest, ...dimensions,
        assertions: checkpoint.assertions })
    }
    const connections = frames.slice(1).map((frame, index) => ({ from: frames[index].id, to: frame.id, observed: true }))
    const journey = { version: 1, status: 'passed', id, title,
      source: { runner, target, file, runId: source.runId ?? null, revision: source.revision ?? null }, frames, connections }
    await writeFile(join(stage, 'journey.json'), JSON.stringify(journey, null, 2) + '\n')
    const stored = await readFile(join(output, 'journey.json'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (stored === null) {
      await rename(stage, output)
    } else {
      const existing = JSON.parse(stored)
      if (existing.version !== 1 || existing.id !== id) throw Error('A different test already owns this journey directory')
      // Publish content-addressed images before swapping the manifest. Open
      // viewers can finish reading the previous run's images after a refresh.
      for (const image of new Set(frames.map(frame => frame.image))) {
        await rename(join(stage, image), join(output, image))
      }
      await rename(join(stage, 'journey.json'), join(output, 'journey.json'))
    }
    return journey
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

export async function readJourneyReport(format, path) {
  if (format === 'manifest') {
    const input = await realpath(path)
    const report = JSON.parse(await readFile(input, 'utf8'))
    return { ...report, checkpoints: report.checkpoints?.map(checkpoint =>
      ({ ...checkpoint, readImage: () => readImage(dirname(input), checkpoint.image) })) }
  }
  const { run, root } = await readE2eReport(path)
  const [result, ...other] = run.results.filter(row => row.selected)
  if (format !== 'e2e' || run.status !== 'passed' || !result || other.length || !passedE2eResult(result)) {
    throw Error('Run exactly one passing test on one target without retries')
  }
  return e2eJourney(run, result, root)
}

export async function readE2eReport(path) {
  const input = await realpath(path)
  const report = JSON.parse(await readFile(input, 'utf8'))
  if (report.schemaVersion !== 'report-1' || !Array.isArray(report.run?.results)) throw Error('Expected e2e report-1')
  return { run: report.run, root: dirname(input) }
}

export function passedE2eResult(result) {
  return result.status === 'passed' && result.attempts?.length === 1 && result.attempts[0].status === 'passed'
}

export function e2eJourney(run, result, root) {
  if (!passedE2eResult(result)) throw Error('Expected one passing attempt')
  const attempt = result.attempts[0]
  const artifacts = new Map((attempt.artifacts ?? []).filter(item => item.kind === 'screenshot' && item.mediaType === 'image/png')
    .map(item => [item.id, item]))
  const checkpoints = []
  let assertions = []
  for (const step of attempt.steps) {
    if (step.status !== 'passed') continue
    if (step.kind === 'assertion') assertions.push([step.api, step.label].filter(Boolean).join(' '))
    if (step.api !== 'app.screenshot') continue
    const [artifact, ...others] = step.artifacts.map(id => artifacts.get(id)).filter(Boolean)
    if (!artifact || others.length) throw Error('Expected one PNG artifact for screenshot step ' + step.label)
    checkpoints.push({ key: step.label, label: step.label, assertions, sha256: artifact.sha256,
      readImage: () => readImage(root, join('results', artifact.path)) })
    assertions = []
  }
  return { version: 1, status: 'passed',
    source: { runner: 'e2e', testKey: result.testId, target: result.targetId, title: result.titlePath.join(' › '),
      file: result.file, runId: run.id, revision: run.vcs?.dirty === false ? run.vcs.commit : null },
    checkpoints, assertionsAfterLastCapture: assertions.length }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [format, report, destination, ...extra] = process.argv.slice(2)
  if (!['manifest', 'e2e'].includes(format) || !report || !destination || extra.length) {
    throw Error('Usage: node scripts/flow/journey-import.mjs e2e|manifest REPORT.json JOURNEY_DIRECTORY')
  }
  const journey = await importJourney(await readJourneyReport(format, report), destination)
  console.log('Imported ' + journey.frames.length + ' checkpoints into ' + resolve(destination))
}
