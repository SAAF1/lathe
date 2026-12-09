import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { discoverVisualTests, vitestHarvestSetupSource } from '../scripts/flow/test-harvest.mjs'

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
