import { execFile } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { e2eJourney, importJourney, journeyId, passedE2eResult, readE2eReport } from './journey-import.mjs'
import { mergeJsonFile } from './json-merge.mjs'

async function discover() {
  const runner = resolve('node_modules/.bin/e2e')
  const { stdout } = await promisify(execFile)(runner, ['list', '--reporter', 'json'], {
    env: { ...process.env, E2E_TELEMETRY_DISABLED: '1' }, maxBuffer: 16 * 1024 * 1024,
  })
  const { pairs } = JSON.parse(stdout)
  if (!Array.isArray(pairs)) throw Error('Expected e2e list JSON')
  return pairs
}

export async function importSuite(pairs, reports, destination) {
  const results = new Map()
  const unmatched = new Set()
  const known = new Set(pairs.map(pair => pair.id))
  const sources = await Promise.all(reports.map(readE2eReport))
  for (const source of sources) {
    for (const result of source.run.results) {
      if (!result.selected) continue
      if (!known.has(result.id)) unmatched.add(result.id)
      else if (result.attempts?.length || !results.has(result.id)) results.set(result.id, { ...source, result })
    }
  }

  const rows = []
  for (const pair of pairs) {
    const record = results.get(pair.id)
    const row = { id: pair.id, title: pair.titlePath.join(' › '), file: pair.file, target: pair.target,
      status: 'not-run', checkpoints: 0 }
    if (record) {
      const { run, result, root } = record
      row.runId = run.id
      if (!passedE2eResult(result)) {
        row.status = result.status === 'passed' ? 'multiple-attempts' : result.status
        const code = result.attempts?.at(-1)?.error?.code
        if (/^[A-Z_]+$/.test(code ?? '')) row.reason = code
      } else {
        try {
          const input = e2eJourney(run, result, root)
          row.assertionsAfterLastCapture = input.assertionsAfterLastCapture
          if (input.checkpoints.length) {
            const id = journeyId(input.source)
            const journey = await importJourney(input, join(destination, 'journeys', id))
            row.journey = id
            row.checkpoints = journey.frames.length
            row.assertions = journey.frames.reduce((sum, frame) => sum + frame.assertions.length, 0)
            row.checkpointsWithoutAssertions = journey.frames.filter(frame => !frame.assertions.length).length
            row.status = row.checkpoints > 1 ? 'flow' : 'single-checkpoint'
          } else row.status = 'no-checkpoints'
        } catch {
          row.status = 'unimportable'
        }
      }
    }
    rows.push(row)
  }
  return mergeSuiteRows(destination, rows, { unmatched: unmatched.size, replaceE2e: true })
}

// Merge under the shared lock: a later run or a walkthrough replaces only its
// own rows (by id) and never erases rows other runs imported.
export async function mergeSuiteRows(destination, rows, { replaceE2e = false, ...extra } = {}) {
  let suite
  await mkdir(destination, { recursive: true })
  await mergeJsonFile(join(destination, 'suite.json'), previous => {
    const prior = previous?.version === 1 && Array.isArray(previous.rows) ? previous.rows : []
    const kept = replaceE2e ? prior.filter(row => typeof row.id === 'string' && row.id.startsWith('walkthrough:')) : prior
    const merged = new Map(kept.map(row => [row.id, row]))
    for (const row of rows) merged.set(row.id, row)
    const all = [...merged.values()]
    const totals = {}
    for (const row of all) totals[row.status] = (totals[row.status] ?? 0) + 1
    suite = { version: 1, runner: previous?.runner ?? 'e2e', rows: all, totals, unmatched: previous?.unmatched ?? 0, ...extra }
    return suite
  })
  return suite
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [destination, ...reports] = process.argv.slice(2)
  if (!destination) throw Error('Usage from the test project: node journey-suite.mjs SUITE_DIRECTORY [REPORT.json ...]')
  const suite = await importSuite(await discover(), reports, resolve(destination))
  console.log(JSON.stringify({ discovered: suite.rows.length, ...suite.totals, unmatched: suite.unmatched }))
}
