import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fixtureReady, startDevApp } from './fixtures/dev-app.mjs'

// Disposable React 19.3 + MUI 5.18 + components-common + webpack 5 proof app with its own TypeScript 5.9.
const fixtureDir = process.env.LATHE_REACT19_FIXTURE || '/tmp/lathe-ab-props-proof'
const ready = fixtureReady(fixtureDir, ['package.json', 'webpack.config.js', 'tsconfig.json', 'node_modules/webpack-dev-server',
  'node_modules/typescript', 'src/pages/Dashboard.tsx', 'src/theme-augment.d.ts'])
const skip = !ready && 'React 19 webpack fixture not present at ' + fixtureDir
const runner = new URL('./fixtures/webpack-runner.mjs', import.meta.url).pathname
const dashboard = 'src/pages/Dashboard.tsx'
const sha = text => createHash('sha256').update(text).digest('hex')

// Hash every source file plus the library declarations the options come from.
async function fingerprint(dir) {
  const files = {}
  async function walk(path) {
    for (const entry of await readdir(join(dir, path), { withFileTypes: true })) {
      const child = path + '/' + entry.name
      if (entry.isDirectory()) await walk(child)
      else files[child] = sha(await readFile(join(dir, child)))
    }
  }
  await walk('src')
  for (const file of ['node_modules/@mui/material/Button/Button.d.ts', 'node_modules/components-common/dist/index.d.ts', 'node_modules/components-common/dist/index.js']) {
    files[file] = sha(await readFile(join(dir, file)))
  }
  return files
}

test('React 19 MUI and shared-kit call sites get TypeScript dropdowns that edit the app file and Undo byte for byte', {
  skip, timeout: 240_000,
}, async t => {
  const app = await startDevApp(t, {
    fixtureDir, path: '/', allowDirectWrite: true,
    copy: ['package.json', 'webpack.config.js', 'babel.config.json', 'tsconfig.json', 'src'], link: ['node_modules', 'vendor'],
    server: (_dir, port) => [process.execPath, [runner, 'eval-source-map', String(port)]],
    // Re-render the app on hot updates (as the locate proof does) so source edits show without a reload.
    prepare: async dir => {
      const index = join(dir, 'src', 'index.tsx')
      const source = await readFile(index, 'utf8')
      const start = source.indexOf('createRoot(')
      await writeFile(index, source.slice(0, start) + `const root = createRoot(document.getElementById('root')!);
const render = () => root.render(
  <React.StrictMode>
    <ThemeProvider theme={theme}>
      <CssBaseline />
      <App />
    </ThemeProvider>
  </React.StrictMode>
);
render();
import.meta.webpackHot?.accept('./App', render);
`)
    },
  })
  const { page, inspector, cmdClick } = app
  await app.load()
  const file = join(app.dir, dashboard)
  const original = await readFile(file, 'utf8')
  const before = await fingerprint(app.dir)
  const rows = async () => inspector.locator('.li-component-prop > .li-caption').allTextContents()
  const menuOptions = async label => {
    await inspector.getByRole('button', { name: label, exact: true }).click()
    const names = await inspector.getByRole('menuitemradio').allTextContents()
    await page.keyboard.press('Escape')
    return names
  }

  async function flip({ button, label, from, to, liveClass, revertedClass, sourceFrom, sourceTo }) {
    const target = page.getByRole('button', { name: button, exact: true })
    await cmdClick(target)
    const trigger = inspector.getByRole('button', { name: label, exact: true })
    await trigger.waitFor({ timeout: 30_000 })
    assert.equal((await trigger.textContent()).trim(), from)
    await trigger.click()
    await inspector.getByRole('menuitemradio', { name: to, exact: true }).click()
    await page.waitForFunction(([name, cls]) => [...document.querySelectorAll('button')]
      .some(node => node.textContent === name && node.classList.contains(cls)), [button, liveClass])
    const edited = await readFile(file, 'utf8')
    assert.equal(edited, original.replace(sourceFrom, sourceTo), 'only the selected call site changed')

    await inspector.locator('#edits-tab').click()
    await inspector.getByRole('button', { name: 'Undo last', exact: true }).click()
    await page.waitForFunction(([name, cls]) => [...document.querySelectorAll('button')]
      .some(node => node.textContent === name && node.classList.contains(cls)), [button, revertedClass])
    assert.equal(await readFile(file, 'utf8'), original, 'Undo restores the file byte for byte')
    assert.deepEqual(await fingerprint(app.dir), before, 'no other source or library file changed')
    await inspector.locator('#design-tab').click()
  }

  // MUI <Button>: options come from the app's own TypeScript, including the theme augmentation.
  await cmdClick(page.getByRole('button', { name: 'Save', exact: true }))
  await inspector.getByRole('button', { name: 'Variant', exact: true }).waitFor({ timeout: 30_000 })
  assert.deepEqual((await rows()).sort(), ['Color', 'Full width', 'Size', 'Variant'], 'disabled, ripple and DOM props stay out')
  assert.deepEqual(await menuOptions('Variant'), ['text', 'contained', 'outlined', 'dashed'])
  assert.ok((await menuOptions('Color')).includes('brand'))
  assert.equal((await inspector.getByRole('button', { name: 'Color', exact: true }).textContent()).trim(), 'Default')

  // components-common <PrimaryButton>: the kit's own Tone union.
  await cmdClick(page.getByRole('button', { name: 'Delete', exact: true }))
  await inspector.getByRole('button', { name: 'Tone', exact: true }).waitFor({ timeout: 30_000 })
  assert.deepEqual((await rows()).sort(), ['Full width', 'Size', 'Tone'])
  assert.deepEqual(await menuOptions('Tone'), ['primary', 'danger', 'neutral'])

  await flip({ button: 'Save', label: 'Variant', from: 'contained', to: 'outlined', liveClass: 'MuiButton-outlined', revertedClass: 'MuiButton-contained',
    sourceFrom: '<Button variant="contained" size="small">Save</Button>', sourceTo: '<Button variant="outlined" size="small">Save</Button>' })
  await flip({ button: 'Delete', label: 'Tone', from: 'danger', to: 'neutral', liveClass: 'MuiButton-colorInherit', revertedClass: 'MuiButton-colorError',
    sourceFrom: '<PrimaryButton tone="danger" size="md">Delete</PrimaryButton>', sourceTo: '<PrimaryButton tone="neutral" size="md">Delete</PrimaryButton>' })

  // Identical Export buttons stay ambiguous: no dropdowns are offered.
  await cmdClick(page.getByRole('button', { name: 'Export', exact: true }).first())
  await page.waitForTimeout(1500)
  assert.equal(await inspector.getByRole('button', { name: 'Variant', exact: true }).count(), 0)
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-inspector-error]').length), 0)
})
