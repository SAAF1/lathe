import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { relative } from 'node:path'
import { importJourney } from './journey-import.mjs'

const prefix = 'inspector-checkpoint:'

function collectCheckpoints(steps) {
  const checkpoints = []
  const seen = new Set()
  let assertions = []
  function visit(step) {
    if (step.error) return
    for (const child of step.steps) visit(child)
    if (step.category === 'expect') assertions.push(step.title)
    for (const attachment of step.attachments ?? []) {
      if (seen.has(attachment) || !attachment.name.startsWith(prefix)) continue
      seen.add(attachment)
      if (attachment.contentType !== 'image/png') throw Error('Inspector checkpoint attachments must be PNGs')
      const label = attachment.name.slice(prefix.length).trim()
      checkpoints.push({ key: label, label, assertions, readImage: () => attachment.body ?? readFile(attachment.path) })
      assertions = []
    }
  }
  for (const step of steps) visit(step)
  return checkpoints
}

// Install as a Playwright reporter with { outputDir }. Add named checkpoint
// attachments immediately after the assertions whose states should be shown.
export default class PlaywrightJourneyReporter {
  constructor({ outputDir } = {}) {
    if (!outputDir) throw Error('Playwright journey reporter needs an outputDir')
    this.outputDir = outputDir
  }

  onBegin(config, suite) {
    this.root = config.rootDir
    this.tests = suite.allTests()
  }

  async onEnd(run) {
    if (run.status !== 'passed') return
    try {
      const [test, ...other] = this.tests
      const result = test?.results[0]
      if (other.length || test?.expectedStatus !== 'passed' || test?.results.length !== 1 || result?.status !== 'passed') {
        throw Error('Run exactly one Playwright test on one project without retries')
      }
      const file = relative(this.root, test.location.file)
      const title = test.titlePath().slice(3).join(' › ')
      await importJourney({ version: 1, status: 'passed',
        source: { runner: 'playwright', testKey: test.id, target: test.parent.project()?.name || 'default',
          title, file, runId: randomUUID() },
        checkpoints: collectCheckpoints(result.steps) }, this.outputDir)
    } catch (error) {
      console.error('Inspector journey import: ' + error.message)
      return { status: 'failed' }
    }
  }
}
