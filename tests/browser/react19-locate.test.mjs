import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fixtureReady, startDevApp } from './fixtures/dev-app.mjs'

// Disposable React 19.3 + MUI 5 + Emotion + webpack 5 proof app (no Lathe bundler plugin). Copied per test.
const fixtureDir = process.env.LATHE_REACT19_FIXTURE || '/tmp/lathe-ab-props-proof'
const ready = fixtureReady(fixtureDir, ['package.json', 'webpack.config.js', 'node_modules/webpack-dev-server', 'src/pages/Dashboard.tsx'])
const skip = !ready && 'React 19 webpack fixture not present at ' + fixtureDir
const runner = new URL('./fixtures/webpack-runner.mjs', import.meta.url).pathname
const dashboard = 'src/pages/Dashboard.tsx'
const memberList = 'src/features/members/MemberList.tsx'

function startWebpack(t, devtool, prepare) {
  return startDevApp(t, {
    fixtureDir, path: '/', copy: ['package.json', 'webpack.config.js', 'babel.config.json', 'tsconfig.json', 'src'],
    link: ['node_modules', 'vendor'], prepare,
    server: (_dir, port) => [process.execPath, [runner, devtool, String(port)]],
  })
}

// Line after a `T<n>` marker comment, as in the proof's truth table.
async function marker(dir, file, name) {
  const lines = (await readFile(join(dir, file), 'utf8')).split('\n')
  const index = lines.findIndex(line => new RegExp('(?:\\{/\\*|//) ' + name + '\\b').test(line))
  assert.ok(index >= 0, name)
  const line = index + 2
  return { line, column: lines[line - 1].search(/\S/) + 1 }
}

// Ask the helper through the page's own Proxy-Canvas bridge, exactly as the Inspector does.
const locate = locator => locator.evaluate(node => {
  const ui = window.LocalhostInspector
  ui.remoteSource.invalidate()
  return ui.remoteSource.ensure(node, message => window.phaseABridge(message))
})

async function editCornerRadius(app, value) {
  const field = app.inspector.getByRole('textbox', { name: 'Corner radius', exact: true })
  await field.fill(String(value))
  await field.press('Enter')
  await app.inspector.locator('#inspector-panel:not([aria-busy="true"])').waitFor({ state: 'attached' })
}

test('React 19 wrappers are skipped, identical buttons stay ambiguous, rows report their count, and the 10k stack budget refuses', {
  skip, timeout: 180_000,
}, async t => {
  // Production JSX (no source literal) with a line-only map: only exact tag + live-props matching applies.
  const app = await startWebpack(t, 'eval-cheap-module-source-map', dir => writeFile(join(dir, 'babel.config.json'), JSON.stringify({
    presets: [['@babel/preset-env', { targets: { chrome: '120' } }], ['@babel/preset-react', { runtime: 'automatic', development: false }], '@babel/preset-typescript'],
  })))
  const { page, cmdClick } = app
  await app.load()
  const save = page.getByRole('button', { name: 'Save', exact: true })
  await save.waitFor()

  const t1 = await marker(app.dir, dashboard, 'T1')
  const saved = await locate(save)
  assert.equal(saved.located, true, JSON.stringify(saved))
  assert.deepEqual([saved.sourcePath, saved.line, saved.column, saved.tag, saved.mode, saved.ambiguous], [dashboard, t1.line, t1.column, 'Button', 'props-only', false])
  assert.equal(saved.lineOnlyMap, true, 'the cheap map position was not trusted')
  assert.ok(saved.skipped.length >= 4 && saved.skipped.every(hop => hop.reason === 'node_modules'), JSON.stringify(saved.skipped))
  assert.ok(saved.skipped.some(hop => hop.name === 'ButtonBase'))

  const t7 = await marker(app.dir, dashboard, 'T7')
  const styled = await locate(page.getByRole('button', { name: 'Submit claim', exact: true }))
  assert.deepEqual([styled.sourcePath, styled.line, styled.tag], [dashboard, t7.line, 'SubmitButton'])

  const [t10a, t10b] = [await marker(app.dir, dashboard, 'T10a'), await marker(app.dir, dashboard, 'T10b')]
  const exportButton = page.getByRole('button', { name: 'Export', exact: true }).first()
  const exported = await locate(exportButton)
  assert.equal(exported.ambiguous, true)
  assert.equal(exported.line, undefined, 'no single line was chosen')
  assert.deepEqual(exported.candidates.map(c => c.line), [t10a.line, t10b.line])

  const t5 = await marker(app.dir, memberList, 'T5')
  const row = await locate(page.getByRole('button', { name: 'View' }).nth(1))
  assert.deepEqual([row.sourcePath, row.line, row.inMap, row.repeatedCount], [memberList, t5.line, true, 3])

  // Journal attachment: the ambiguous edit keeps candidates only; the unique edit keeps a relative location.
  await cmdClick(exportButton)
  await editCornerRadius(app, 12)
  await cmdClick(save)
  await editCornerRadius(app, 6)
  const { edits } = await app.journal()
  const operations = edits.filter(edit => !edit.group || edit.group === edit.id)
  assert.equal(operations.length, 2)
  const [ambiguous, unique] = operations
  for (const edit of edits) assert.deepEqual(edit.target, (edit.group === unique.group ? unique : ambiguous).target)
  assert.equal(ambiguous.target.sourceLocation, undefined)
  assert.deepEqual(ambiguous.target.sourceLocator, { provider: 'react19-stack', mode: 'props-only', hop: exported.hop, repeatedCount: 1, ambiguous: true,
    candidates: [`${dashboard}:${t10a.line}:${t10a.column}`, `${dashboard}:${t10b.line}:${t10b.column}`], candidateCount: 2 })
  assert.equal(unique.target.sourceLocation, `${dashboard}:${t1.line}:${t1.column}`)
  assert.deepEqual([unique.target.sourceColumnBase, unique.target.expectedTag], [1, 'Button'])
  assert.deepEqual(unique.target.sourceLocator, { provider: 'react19-stack', mode: 'props-only', hop: saved.hop, repeatedCount: 1 })
  assert.ok(!JSON.stringify(edits).includes(app.dir), 'journal paths are relative')

  // After 10,000 elements React shares one placeholder owner stack. Rows rendered after the stress grid refuse.
  await app.load('/?stress')
  const refused = await locate(page.getByRole('button', { name: 'View' }).nth(1))
  assert.deepEqual([refused.located, refused.reason], [false, 'react-owner-stack-budget'])
  // Save's own host is created by Emotion after the budget ran out: no positive library verdict, so no climb.
  const stressedSave = await locate(page.getByRole('button', { name: 'Save', exact: true }))
  assert.deepEqual([stressedSave.located, stressedSave.reason, stressedSave.hop], [false, 'react-owner-stack-budget', 0])
  // The header renders before the stress grid and still locates.
  const t6 = await marker(app.dir, 'src/components/AppHeader.tsx', 'T6')
  const header = await locate(page.getByRole('button', { name: 'Notifications' }))
  assert.deepEqual([header.sourcePath, header.line, header.tag], ['src/components/AppHeader.tsx', t6.line, 'IconButton'])
})

test('locate, edit, HMR update, locate again and Undo read fresh bundles each time', { skip, timeout: 180_000 }, async t => {
  const app = await startWebpack(t, 'eval-source-map', async dir => {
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
  })
  const { page, inspector, cmdClick } = app
  await app.load()
  const save = page.getByRole('button', { name: 'Save', exact: true })
  const before = await marker(app.dir, dashboard, 'T1')

  await cmdClick(save)
  const first = await locate(save)
  assert.deepEqual([first.sourcePath, first.line, first.column, first.mode], [dashboard, before.line, before.column, 'jsxdev-literal'])
  await editCornerRadius(app, 10)
  assert.equal((await app.journal()).edits[0].target.sourceLocation, `${dashboard}:${before.line}:${before.column}`)

  // An HMR update replaces the module in a new hot-update chunk while main.js keeps its URL.
  await page.evaluate(() => {
    window.saveCreatorFrame = () => {
      const node = [...document.querySelectorAll('button')].find(button => button.textContent === 'Save')
      let fiber = node?.[Object.keys(node).find(key => key.startsWith('__reactFiber$'))]
      for (; fiber; fiber = fiber.return) {
        const frame = /Dashboard\.tsx:\d+:\d+/.exec(fiber._debugStack?.stack ?? '')
        if (frame) return frame[0]
      }
      return null
    }
  })
  const creatorBefore = await page.evaluate(() => window.saveCreatorFrame())
  assert.ok(creatorBefore)
  const file = join(app.dir, dashboard)
  await writeFile(file, '// shifted\n// twice\n' + await readFile(file, 'utf8'))
  await page.waitForFunction(() => performance.getEntriesByType('resource').some(entry => entry.name.includes('.hot-update.js')))
  const after = await marker(app.dir, dashboard, 'T1')
  assert.equal(after.line, before.line + 2)
  await page.waitForFunction(previous => window.saveCreatorFrame() !== previous, creatorBefore)
  await cmdClick(save)
  await page.waitForFunction(() => getComputedStyle([...document.querySelectorAll('button')].find(b => b.textContent === 'Save')).borderTopLeftRadius === '10px')
  const second = await locate(save)
  assert.deepEqual([second.sourcePath, second.line, second.column, second.mode], [dashboard, after.line, after.column, 'jsxdev-literal'])

  await inspector.locator('#edits-tab').click()
  await inspector.getByRole('button', { name: 'Undo last preview', exact: true }).click()
  await page.waitForFunction(() => getComputedStyle([...document.querySelectorAll('button')].find(b => b.textContent === 'Save')).borderTopLeftRadius !== '10px')
  assert.deepEqual((await app.journal()).edits, [])
  const third = await locate(save)
  assert.deepEqual([third.line, third.column], [after.line, after.column])
  assert.equal(await page.evaluate(() => document.querySelectorAll('[data-inspector-error]').length), 0)
})
