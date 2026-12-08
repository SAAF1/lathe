import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { importSuite } from '../scripts/flow/journey-suite.mjs'

test('a mixed suite publishes passing evidence and accounts for failures and unrun tests', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-journey-suite-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'results'))
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3foAAAAASUVORK5CYII=', 'base64')
  await writeFile(join(root, 'results', 'frame.png'), png)
  const pairs = ['flow', 'still', 'no-picture', 'failed', 'unselected', 'missing-file'].map(id =>
    ({ id, titlePath: [id], file: id + '.test.ts', target: 'web' }))
  const artifact = { id: 'photo', kind: 'screenshot', mediaType: 'image/png', path: 'frame.png' }
  const assertion = { kind: 'assertion', status: 'passed', api: 'expect.toBeVisible', label: 'Receipt' }
  const capture = label => ({ status: 'passed', api: 'app.screenshot', label, artifacts: ['photo'] })
  const result = (id, steps) => ({
    id, selected: true, file: id + '.test.ts', titlePath: [id], testId: id, targetId: 'web', status: 'passed',
    attempts: [{ status: 'passed', artifacts: [artifact], steps }],
  })
  const file = join(root, 'report.json')
  await writeFile(file, JSON.stringify({ schemaVersion: 'report-1', run: { id: 'run', status: 'failed', results: [
    result('flow', [capture('start'), assertion, capture('end'), assertion]),
    result('still', [assertion, capture('final')]),
    result('no-picture', [assertion]),
    { id: 'failed', selected: true, status: 'failed', attempts: [{ error: { code: 'ASSERTION_FAILED' } }] },
    { ...result('unselected', []), selected: false },
    { ...result('missing-file', [capture('missing')]), attempts: [{ status: 'passed',
      artifacts: [{ ...artifact, path: 'not-there.png' }], steps: [capture('missing')] }] },
  ] } }))
  const output = join(root, 'suite')
  const suite = await importSuite(pairs, [file], output)
  assert.deepEqual(suite.totals, { flow: 1, 'single-checkpoint': 1, 'no-checkpoints': 1,
    failed: 1, 'not-run': 1, unimportable: 1 })
  const [flow] = suite.rows
  assert.equal(flow.assertionsAfterLastCapture, 1)
  assert.equal(flow.checkpointsWithoutAssertions, 1)
  assert.equal(suite.rows.find(row => row.id === 'failed').reason, 'ASSERTION_FAILED')
  const journey = JSON.parse(await readFile(join(output, 'journeys', flow.journey, 'journey.json'), 'utf8'))
  assert.deepEqual(journey.frames.map(frame => frame.label), ['start', 'end'])
  assert.equal(journey.connections.length, 1)
})
