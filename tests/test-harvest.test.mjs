import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright'
import { createTestHarvester, discoverVisualTests, mergeHarvestedStates, vitestHarvestSetupSource } from '../scripts/flow/test-harvest.mjs'

test('discoverVisualTests separates visual UI tests from logic and hook-only browser tests', async t => {
  const root = await mkdtemp(join(tmpdir(), 'harvest-discover-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'src/components/ui'), { recursive: true })
  await mkdir(join(root, 'src/hooks'), { recursive: true })
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'demo', dependencies: { 'react-dom': '19.0.0' } }))
  await writeFile(join(root, 'src/components/ui/dialog.browser.test.tsx'), `
    import { it } from 'vite-plus/test'
    it('opens modal', async () => { await render(<Dialog defaultOpen><DialogPopup /></Dialog>) })
    it('closes modal', async () => { await render(<Dialog />) })
  `)
  await writeFile(join(root, 'src/storage.browser.test.ts'), `
    import { it } from 'vite-plus/test'
    it('persists key', () => { localStorage.setItem('a', '1') })
  `)
  await writeFile(join(root, 'src/hooks/useStable.browser.test.tsx'), `
    import { it } from 'vitest'
    it('keeps ref', async () => { await render(<Harness />) })
  `)
  await writeFile(join(root, 'src/checkout.spec.ts'), `
    import { test } from '@playwright/test'
    test('completes flow', async ({ page }) => { await page.goto('/checkout') })
  `)

  const info = await discoverVisualTests(root)
  assert.equal(info.totalScanned, 4)
  assert.equal(info.visual.length, 2)
  assert.equal(info.skippedCount, 2)
  assert.deepEqual(info.visual.map(v => [v.group, v.runner, v.testCount]), [
    ['checkout', 'playwright', 1],
    ['ui/dialog', 'vitest-browser', 2],
  ])
  assert.match(vitestHarvestSetupSource('/tmp/out'), /afterEach/)
})

test('createTestHarvester deduplicates identical DOM structures and merges cleanly into an existing canvas', async t => {
  const work = await mkdtemp(join(tmpdir(), 'harvest-merge-'))
  t.after(() => rm(work, { recursive: true, force: true }))
  const harvestDir = join(work, 'harvest')
  const canvasDir = join(work, 'canvas')
  await mkdir(canvasDir, { recursive: true })
  await writeFile(join(canvasDir, 'map.json'), JSON.stringify({
    projectName: 'demo',
    origin: 'http://127.0.0.1:5489',
    viewport: { width: 1440, height: 900 },
    frames: [{ id: 'frame-1', route: '/', label: 'Home', steps: [], checkpoint: [], image: 'frame-1.png' }],
    connections: [],
    gaps: [],
    coverage: { staticRoutesTotal: 4, staticRoutesCaptured: 4 },
  }))

  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
  const harvester = createTestHarvester(harvestDir, { maxPerGroup: 4 })

  await page.setContent('<main><button data-slot="button">Open</button></main>')
  const first = await harvester.capturePageState(page, { group: 'ui/dialog', label: 'Closed state', source: 'dialog.browser.test.tsx' })
  assert.ok(first)

  // Different copy, identical DOM structure -> deduplicated!
  await page.setContent('<main><button data-slot="button">Launch</button></main>')
  const dup = await harvester.capturePageState(page, { group: 'ui/dialog', label: 'Duplicate layout', source: 'dialog.browser.test.tsx' })
  assert.equal(dup, null)

  // Distinct state (dialog open) -> captured!
  await page.setContent('<main><button data-slot="button">Open</button><dialog open data-slot="dialog-popup">Confirm?</dialog></main>')
  const second = await harvester.capturePageState(page, { group: 'ui/dialog', label: 'Open dialog', source: 'dialog.browser.test.tsx' })
  assert.ok(second)
  await harvester.saveManifest()

  const merged = await mergeHarvestedStates(canvasDir, harvester.records, { visualTestFilesTotal: 12 })
  assert.equal(merged.addedCount, 2)
  assert.equal(merged.totalFrames, 3)
  assert.equal(merged.coverage.harvestedTestStates, 2)
  assert.equal(merged.coverage.visualTestFilesTotal, 12)

  // Idempotent re-merge adds 0 duplicates!
  const again = await mergeHarvestedStates(canvasDir, harvester.records)
  assert.equal(again.addedCount, 0)
  assert.equal(again.totalFrames, 3)

  const finalMap = JSON.parse(await readFile(join(canvasDir, 'map.json'), 'utf8'))
  // Harvested states get stable digits-only IDs instead of max+1 numbering.
  const harvested = finalMap.frames.filter(frame => frame.kind === 'test-harvest')
  assert.ok(harvested.every(frame => /^frame-\d{12}$/.test(frame.id) && frame.image === frame.id + '.png'))
  assert.equal(finalMap.connections.length, 1)
  assert.equal(finalMap.connections[0].from, harvested[0].id)
  assert.equal(finalMap.connections[0].to, harvested[1].id)
})
