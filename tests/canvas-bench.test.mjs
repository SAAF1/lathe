import assert from 'node:assert/strict'
import test from 'node:test'
import { parseArgs } from '../scripts/bench/canvas-bench.mjs'
import { pickExactFlags } from '../scripts/bench/fixture-metadata.mjs'
import { BUDGETS, collectSampledPeakHeapMb, evaluateBudgets, resolveProfile } from '../scripts/bench/profiles.mjs'
import { percentile } from '../scripts/bench/telemetry.mjs'

function makeCleanResult() {
  const okGesture = (p95Ms = 16.8, maxLongTaskMs = 0, heap = 90) => ({
    status: 'completed', cameraMoved: true, frames: 30, p95Ms, maxLongTaskMs, snap: { jsHeapMb: heap },
  })
  return {
    storage: { fileCount: 1000, totalBytes: 50 * 1048576 },
    open: {
      status: 'completed', canvasExpandedMs: 400, jsHeapMb: 80,
      mapJson: { status: 'completed', httpStatus: 200, ttfbMs: 25 },
      reviewContext: { status: 'completed', httpStatus: 200, ttfbMs: 40 },
    },
    nav: {
      reading: okGesture(16.8, 0, 95),
      midZoom: okGesture(18.2, 30, 120),
      transition: okGesture(21.0, 25, 140),
      fitZoom: okGesture(17.5, 20, 110),
    },
    live: {
      coldClick: { status: 'completed', elapsedMs: 180, wasCold: true },
      sse: { status: 'completed', elapsedMs: 90, maxLongTaskMs: 15 },
      baseline: { jsHeapMb: 100 },
      sweep: { status: 'completed', attempted: 5, opened: 5, failedOpens: 0 },
      sweepSteps: [{ opened: 5, jsHeapMb: 210 }],
      afterSweep: { jsHeapMb: 240 },
    },
    secondary: {
      layers: { status: 'completed', elapsedMs: 120, maxLongTaskMs: 0 },
      reviewGrid: { status: 'completed', elapsedMs: 140, maxLongTaskMs: 0 },
      tabEscape: { status: 'completed', elapsedMs: 80, maxLongTaskMs: 60 },
      afterTab: { jsHeapMb: 260 },
    },
  }
}

test('resolveProfile clamps dependent counts, sets default dpr=2, and rejects unknown names', () => {
  const small = resolveProfile('m', { variants: 5, sections: 40, uncapturedCount: 10, liveOpens: 12, identical: true })
  assert.equal(small.name, 'M')
  assert.equal(small.dpr, 2)
  assert.equal(small.sections, 5)
  assert.equal(small.uncapturedCount, 5)
  assert.equal(small.liveOpens, 5)
  assert.equal(small.identical, true)
  assert.throws(() => resolveProfile('XXL'), /Unknown profile/)
})

test('evaluateBudgets fails closed when required journeys fail, time out, or capture zero frames', () => {
  const clean = makeCleanResult()
  assert.equal(evaluateBudgets(clean).every(item => item.pass), true)

  // Withholding SSE, cold inspection, review-context, or gesture frames must never report all-green.
  const incomplete = makeCleanResult()
  incomplete.open.reviewContext = { status: 'failed', httpStatus: 400, ttfbMs: 5, error: 'HTTP 400' }
  incomplete.nav.reading = { status: 'completed', cameraMoved: true, frames: 0, p95Ms: 0, maxLongTaskMs: 0 }
  incomplete.live.coldClick = { status: 'failed', elapsedMs: null, error: 'editor not ready' }
  incomplete.live.sse = { status: 'failed', elapsedMs: 8000, maxLongTaskMs: 0, error: 'SSE not delivered' }
  incomplete.live.sweep = { status: 'failed', attempted: 5, opened: 3, failedOpens: 2 }

  const failedIds = evaluateBudgets(incomplete).filter(item => !item.pass).map(item => item.id).sort()
  assert.deepEqual(failedIds, ['coldInspect', 'liveSweep', 'navLongTask', 'readP95', 'reviewTtfb', 'sseStall'])
})

test('collectSampledPeakHeapMb checks intermediate navigation and secondary snapshots', () => {
  const spiked = makeCleanResult()
  spiked.nav.midZoom.snap.jsHeapMb = BUDGETS.heapMbMax + 200
  assert.equal(collectSampledPeakHeapMb(spiked), BUDGETS.heapMbMax + 200)
  const heapCheck = evaluateBudgets(spiked).find(item => item.id === 'heap')
  assert.equal(heapCheck.pass, false)
})

test('pickExactFlags achieves exact requested counts across fractional ratios', () => {
  const seventyFive = pickExactFlags(200, 0.75, 0)
  assert.equal(seventyFive.filter(Boolean).length, 150)
  const twenty = pickExactFlags(40, 0.2, 2)
  assert.equal(twenty.filter(Boolean).length, 8)
  assert.equal(pickExactFlags(50, 0).filter(Boolean).length, 0)
})

test('parseArgs rejects missing option values and supports --dpr and --fail-on-budget', () => {
  assert.throws(() => parseArgs(['--profile']), /Missing value for --profile/)
  assert.throws(() => parseArgs(['--json']), /Missing value for --json/)
  assert.throws(() => parseArgs(['--dpr', '0']), /Invalid value for --dpr/)
  const parsed = parseArgs(['--profile', 'S,L', '--dpr', '1', '--fail-on-budget', '--no-notes'])
  assert.deepEqual(parsed.profiles, ['S', 'L'])
  assert.equal(parsed.overrides.dpr, 1)
  assert.equal(parsed.overrides.notesRatio, 0)
  assert.equal(parsed.failOnBudget, true)
})

test('percentile handles empty and unsorted inputs accurately', () => {
  assert.equal(percentile([], 95), 0)
  assert.equal(percentile([40, 10, 30, 20], 50), 20)
  assert.equal(percentile([40, 10, 30, 20], 95), 40)
})
