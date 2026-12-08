import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { importJourney, readJourneyReport } from '../scripts/flow/journey-import.mjs'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j3foAAAAASUVORK5CYII=', 'base64')

test('refreshing a test journey keeps frame identity and leaves the previous evidence intact on a bad import', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-journey-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const output = join(root, 'journey')
  const report = join(root, 'report.json')
  await writeFile(join(root, 'capture.png'), png)
  const manifest = {
    version: 1, status: 'passed',
    source: { runner: 'example', testKey: 'test.ts::checkout', target: 'desktop', title: 'Checkout', file: 'test.ts', runId: 'one' },
    checkpoints: [
      { key: 'review', label: 'Review', assertions: ['Order total is visible'], image: 'capture.png' },
      { key: 'paid', label: 'Paid', assertions: ['Receipt is visible'], image: 'capture.png' },
    ],
  }
  async function publish() {
    await writeFile(report, JSON.stringify(manifest))
    return importJourney(await readJourneyReport('manifest', report), output)
  }

  const first = await publish()
  manifest.source.runId = 'two'
  const second = await publish()
  assert.equal(second.source.runId, 'two')
  assert.deepEqual(second.frames, first.frames)
  assert.deepEqual(second.connections, [{ from: first.frames[0].id, to: first.frames[1].id, observed: true }])
  assert.deepEqual(await readFile(join(output, second.frames[0].image)), png)

  const saved = await readFile(join(output, 'journey.json'))
  manifest.checkpoints[1].sha256 = 'bad'
  await assert.rejects(publish, /Screenshot hash mismatch/)
  assert.deepEqual(await readFile(join(output, 'journey.json')), saved)
  manifest.checkpoints[1].sha256 = undefined
  manifest.source.testKey = 'test.ts::other'
  await assert.rejects(publish, /A different test already owns/)
  assert.deepEqual(await readFile(join(output, 'journey.json')), saved)
})
