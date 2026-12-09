import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fixtureReady, startDevApp } from './fixtures/dev-app.mjs'

// Disposable React 18.3.1 + Parcel 2.13 kitchen-sink proof app. The test copies it and never edits it in place.
const fixtureDir = process.env.LATHE_KITCHEN_SINK_FIXTURE || '/tmp/lathe-kitchen-sink-proof'
const ready = fixtureReady(fixtureDir, ['package.json', 'node_modules/.bin/parcel', 'src/LatheKitchenSink.tsx'])

test('an unrelated Switch click keeps untouched Buttons locatable with prop controls, edit and Undo', {
  skip: !ready && 'Kitchen-sink React 18 fixture not present at ' + fixtureDir, timeout: 120_000,
}, async t => {
  const app = await startDevApp(t, {
    fixtureDir, path: '/lathe-kitchen-sink.html', allowDirectWrite: true,
    copy: ['package.json', 'index.html', 'lathe-kitchen-sink.html', '.postcssrc', 'tsconfig.json', 'src'],
    server: (dir, port) => [join(dir, 'node_modules', '.bin', 'parcel'),
      ['lathe-kitchen-sink.html', '--port', String(port), '--hmr-port', String(port), '--no-cache', '--dist-dir', join(dir, 'dist')]],
  })
  const { page, inspector, cmdClick } = app
  const sourcePath = join(app.dir, 'src', 'LatheKitchenSink.tsx')
  const original = await readFile(sourcePath, 'utf8')
  await app.load()
  const located = testId => page.getByTestId(testId).evaluate(node => window.LocalhostInspector.locateSource(node)?.component ?? null)
  const variant = inspector.getByRole('button', { name: 'Variant', exact: true })
  const size = inspector.getByRole('button', { name: 'Size', exact: true })

  await cmdClick('[data-testid="ks-btn-outline"]')
  await variant.waitFor()
  assert.equal((await located('ks-btn-outline'))?.name, 'Button')

  // An unrelated state update re-renders only the Switch. Untouched Buttons keep single-copy fibers whose
  // return pointers can reach the previous HostRoot copy.
  const toggle = page.getByTestId('ks-switch-off')
  await toggle.click()
  await page.waitForFunction(() => document.querySelector('[data-testid="ks-switch-off"]').getAttribute('aria-checked') === 'true')

  const destructive = await located('ks-btn-destructive')
  assert.equal(destructive?.name, 'Button')
  assert.equal(destructive.props.variant, 'destructive')
  assert.equal(destructive.file.endsWith('src/LatheKitchenSink.tsx'), true)

  await cmdClick('[data-testid="ks-btn-destructive"]')
  await variant.waitFor()
  await size.waitFor()
  assert.match(await variant.textContent(), /destructive/)

  await size.click()
  await inspector.getByRole('menuitemradio', { name: 'lg', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[data-testid="ks-btn-destructive"]')?.getAttribute('data-size') === 'lg')
  assert.match(await readFile(sourcePath, 'utf8'), /data-testid="ks-btn-destructive" variant="destructive" size="lg"/)
  assert.equal(await toggle.getAttribute('aria-checked'), 'true', 'Fast Refresh kept the unrelated Switch state')

  await inspector.getByRole('tab', { name: /Edits/ }).click()
  await inspector.locator('#undo-last-source').click()
  await page.waitForFunction(() => document.querySelector('[data-testid="ks-btn-destructive"]')?.getAttribute('data-size') === 'md')
  assert.equal(await readFile(sourcePath, 'utf8'), original)
})
