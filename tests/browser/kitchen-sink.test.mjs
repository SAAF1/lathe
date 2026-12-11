import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { fixtureReady, freePort, startDevApp } from './fixtures/dev-app.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)
// Disposable React 18.3.1 + Parcel 2.13 + Tailwind v4 proof app. The test copies it and never edits it in place.
const fixtureDir = process.env.LATHE_KITCHEN_SINK_FIXTURE || '/tmp/lathe-kitchen-sink-proof'
const ready = fixtureReady(fixtureDir, ['package.json', 'node_modules/.bin/parcel', 'src/components/ui/button.tsx'])
const generator = new URL('../../scripts/flow/kitchen-sink.mjs', import.meta.url).pathname
const handWritten = ['lathe-kitchen-sink.html', 'src/lathe-kitchen-sink.tsx', 'src/LatheKitchenSink.tsx', 'src/lathe-kitchen-sink.css']
const git = (dir, ...args) => exec('git', ['-C', dir, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', ...args]).then(result => result.stdout)
// The helper's private state folder sits in the disposable copy; everything else must stay clean.
const status = dir => git(dir, 'status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude).lathe-state')

test('generated kitchen sink compiles under Parcel, stays git-clean, and edits a Button with Undo', {
  skip: !ready && 'Kitchen-sink React 18 fixture not present at ' + fixtureDir, timeout: 180_000,
}, async t => {
  let generated
  const app = await startDevApp(t, {
    fixtureDir, path: '/lathe-kitchen-sink.html', allowDirectWrite: true,
    copy: ['package.json', 'index.html', '.gitignore', '.postcssrc', 'tsconfig.json', 'src'],
    async prepare(dir) {
      for (const file of handWritten) await rm(join(dir, file), { force: true })
      await git(dir, 'init', '-q')
      await git(dir, 'add', '-A')
      await git(dir, 'commit', '-qm', 'fixture')
      generated = JSON.parse((await exec(process.execPath, [generator, dir, '--json'])).stdout)
    },
    server: (dir, port) => [join(dir, 'node_modules', '.bin', 'parcel'),
      ['index.html', 'lathe-kitchen-sink.html', '--port', String(port), '--hmr-port', String(port), '--no-cache', '--dist-dir', join(dir, 'dist')]],
  })
  const { page, inspector, cmdClick, dir } = app
  assert.equal(generated.ok, true)
  assert.deepEqual(generated.components.map(item => item.name), ['Badge', 'Button', 'Input', 'Switch'])
  assert.equal(await status(dir), '', 'generated files are hidden by .git/info/exclude')
  const specimensPath = join(dir, 'src', 'LatheKitchenSink.tsx'), buttonPath = join(dir, 'src', 'components', 'ui', 'button.tsx')
  const [specimens, button] = await Promise.all([readFile(specimensPath, 'utf8'), readFile(buttonPath, 'utf8')])

  const errors = []
  page.on('pageerror', error => errors.push('pageerror: ' + error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push('console: ' + message.text()) })
  await app.load()

  // 1. The generated sheet compiled, rendered every card, and picked up the app's Tailwind v4 theme.
  assert.equal(await page.locator('[data-lathe-component]').count(), 4)
  const cell = label => page.locator(`[data-lathe-specimen="${label}"]`)
  const primary = cell('variant=primary · size=md').getByRole('button')
  assert.equal(await primary.evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(79, 70, 229)', '--color-brand from @theme')
  assert.equal(await cell('variant=primary · size=lg').getByRole('button').evaluate(node => getComputedStyle(node).height), '48px')

  // 2. Live specimens: Button variants and sizes render, and a Switch toggles.
  const buttons = page.locator('[data-lathe-component="Button"] button')
  assert.equal(await buttons.count(), 12)
  assert.deepEqual(await buttons.evaluateAll(nodes => [...new Set(nodes.map(node => node.dataset.variant + '/' + node.dataset.size))].length), 9)
  assert.equal(await cell('variant=outline · disabled').getByRole('button').isDisabled(), true)
  const toggle = cell('off').getByRole('switch')
  await toggle.click()
  await page.waitForFunction(() => document.querySelector('[data-lathe-specimen="off"] [role="switch"]').getAttribute('aria-checked') === 'true')
  assert.deepEqual(errors, [], 'no console or page errors')
  assert.equal(await status(dir), '')

  // 3. Command-click a generated Button, change its Size, then Undo. Only the generated call site changes.
  const target = cell('variant=destructive · size=md').getByRole('button')
  await cmdClick(target)
  const variant = inspector.getByRole('button', { name: 'Variant', exact: true })
  const size = inspector.getByRole('button', { name: 'Size', exact: true })
  await variant.waitFor()
  assert.match(await variant.textContent(), /destructive/)
  await size.click()
  await inspector.getByRole('menuitemradio', { name: 'lg', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[data-lathe-specimen="variant=destructive · size=md"] button')?.getAttribute('data-size') === 'lg')
  assert.match(await readFile(specimensPath, 'utf8'), /<Specimen label="variant=destructive · size=md"><Button variant="destructive" size="lg">/)
  assert.equal(await readFile(buttonPath, 'utf8'), button, 'button.tsx is never touched')
  assert.equal(await toggle.getAttribute('aria-checked'), 'true', 'Fast Refresh kept the Switch state')
  assert.equal(await status(dir), '', 'the edit lands in the git-excluded specimens file')

  await inspector.getByRole('tab', { name: /Edits/ }).click()
  await inspector.locator('#undo-last-source').click()
  await page.waitForFunction(() => document.querySelector('[data-lathe-specimen="variant=destructive · size=md"] button')?.getAttribute('data-size') === 'md')
  assert.equal(await readFile(specimensPath, 'utf8'), specimens)

  await app.load('/')
  await page.getByTestId('app-heading').waitFor()
  assert.equal(await page.getByTestId('app-counter').evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(79, 70, 229)')

  // 4. --clean removes only the generated files and their exclude lines.
  const cleaned = JSON.parse((await exec(process.execPath, [generator, dir, '--clean', '--json'])).stdout)
  assert.deepEqual(cleaned.removed.sort(), [...handWritten].sort())
  assert.equal(handWritten.some(file => existsSync(join(dir, file))), false)
  assert.doesNotMatch(await readFile(join(dir, '.git', 'info', 'exclude'), 'utf8'), /lathe-kitchen-sink/)
  assert.equal(await status(dir), '')
  assert.deepEqual(errors, [], 'no console or page errors')
})

test('Proxy-Canvas Design System Sheet shows the generated sheet in a card; Command-click inspects and edits it live', {
  skip: !ready && 'Kitchen-sink React 18 fixture not present at ' + fixtureDir, timeout: 180_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lathe-sheet-')))
  const dir = join(root, 'app'), canvas = join(root, 'canvas')
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state'), INSPECTOR_CANVAS_HOME: join(root, 'links') }
  const children = []
  let browser
  try {
    for (const entry of ['package.json', 'index.html', '.gitignore', '.postcssrc', 'tsconfig.json', 'src']) await cp(join(fixtureDir, entry), join(dir, entry), { recursive: true })
    await symlink(join(fixtureDir, 'node_modules'), join(dir, 'node_modules'))
    for (const file of handWritten) await rm(join(dir, file), { force: true })
    await git(dir, 'init', '-q')
    await git(dir, 'add', '-A')
    await git(dir, 'commit', '-qm', 'fixture')
    assert.equal(JSON.parse((await exec(process.execPath, [generator, dir, '--json'])).stdout).ok, true)
    const specimensPath = join(dir, 'src', 'LatheKitchenSink.tsx')
    const specimens = await readFile(specimensPath, 'utf8')

    const appPort = await freePort(), port = await freePort()
    const parcel = spawn(join(dir, 'node_modules', '.bin', 'parcel'), ['index.html', 'lathe-kitchen-sink.html', '--port', String(appPort),
      '--hmr-port', String(appPort), '--no-cache', '--dist-dir', join(dir, 'dist')], { cwd: dir, stdio: 'ignore', detached: true })
    children.push(parcel)
    for (const deadline = Date.now() + 45_000; ;) {
      if (await fetch(`http://127.0.0.1:${appPort}/lathe-kitchen-sink.html`).then(r => r.ok, () => false)) break
      if (Date.now() > deadline) throw Error('Parcel did not start')
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    await mkdir(join(canvas, 'variants'), { recursive: true })
    await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
    await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:' + appPort, connections: [], viewport: { width: 1280, height: 800 },
      frames: [{ id: 'home', route: '/', label: 'Home', heading: 'Portal dashboard', steps: [], checkpoint: [], checkpointVersion: 2 }] }))
    const open = spawn(process.execPath, ['scripts/flow/open.mjs', 'http://127.0.0.1:' + appPort, '--app', dir, '--canvas', canvas,
      '--port', String(port), '--allow-direct-write'], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    children.push(open)
    let stderr = ''
    open.stderr.on('data', chunk => { stderr += chunk })
    const [line] = await Promise.race([once(createInterface({ input: open.stdout }), 'line'), once(open, 'close').then(() => { throw Error(stderr) })])
    const launched = JSON.parse(line)
    assert.equal(launched.mode, 'proxy-canvas')

    const served = (await (await fetch(new URL('api/design-system', launched.url))).json()).value
    assert.deepEqual(served.previewSources.components, { url: '/lathe-kitchen-sink.html', components: 4 })
    const item = served.sections.flatMap(section => section.items).find(entry => entry.name === 'Button')
    assert.deepEqual(item.preview, { source: 'components', frames: [{ label: 'Button sheet', url: '/lathe-kitchen-sink.html#lathe-component=Button' }] })

    browser = await launchBrowser({ headless: true })
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
    page.setDefaultTimeout(20_000)
    page.on('pageerror', error => t.diagnostic('pageerror: ' + error.message))
    await page.addInitScript(() => {
      const attach = Element.prototype.attachShadow
      Element.prototype.attachShadow = function (init) { return attach.call(this, this.id === 'localhost-inspector' ? { ...init, mode: 'open' } : init) }
    })
    await page.goto(launched.url + '#context=1&frame=home&page=%2F&view=canvas')
    await page.locator('body[data-workspace-ready]').waitFor()
    await page.getByRole('button', { name: 'Open Inspector', exact: true }).click()
    await page.locator('#workspace-sidebar').getByRole('button', { name: 'Variables', exact: true }).click()
    const sheet = page.locator('#design-system-sheet')
    await sheet.locator('.ds-board').first().waitFor()
    assert.equal(await sheet.getByRole('link', { name: 'Component sheet' }).getAttribute('href'), '/lathe-kitchen-sink.html')
    await sheet.getByRole('button', { name: 'Grid view' }).click()
    const card = sheet.locator('.ds-frame[data-preview="components"]', { has: page.getByRole('button', { name: 'Open feedback for Button', exact: true }) })
    await card.scrollIntoViewIfNeeded()
    assert.equal(await card.locator('.ds-provenance').textContent(), 'Component sheet')
    await card.locator('.ds-preview-iframe[data-measured]').waitFor()
    const frame = card.locator('.ds-preview-iframe').contentFrame()
    assert.equal(await frame.locator('[data-lathe-component]').count(), 1, 'the card frame shows only its own component')
    const target = frame.locator('[data-lathe-specimen="variant=destructive · size=md"] button')
    await target.click({ modifiers: ['Meta'] })
    const dock = page.locator('#localhost-inspector-dock')
    const variant = dock.getByRole('button', { name: 'Variant', exact: true })
    await variant.waitFor()
    assert.match(await variant.textContent(), /destructive/)
    await dock.getByRole('button', { name: 'Size', exact: true }).click()
    await dock.getByRole('menuitemradio', { name: 'lg', exact: true }).click()
    await frame.locator('[data-lathe-specimen="variant=destructive · size=md"] button[data-size="lg"]').waitFor()
    assert.match(await readFile(specimensPath, 'utf8'), /<Specimen label="variant=destructive · size=md"><Button variant="destructive" size="lg">/)
    await dock.getByRole('tab', { name: /Edits/ }).click()
    await dock.locator('#undo-last-source').click()
    await frame.locator('[data-lathe-specimen="variant=destructive · size=md"] button[data-size="md"]').waitFor()
    assert.equal(await readFile(specimensPath, 'utf8'), specimens)
  } finally {
    await browser?.close().catch(() => {})
    // Each child leads its own process group (Parcel workers; open.mjs with its helper and canvas host).
    const signal = name => children.forEach(child => { try { process.kill(-child.pid, name) } catch {} })
    const exited = () => Promise.all(children.map(child => child.exitCode === null && child.signalCode === null
      ? new Promise(resolve => { child.once('exit', resolve); setTimeout(resolve, 5000) }) : null))
    signal('SIGTERM')
    await exited()
    signal('SIGKILL')
    await rm(root, { recursive: true, force: true })
  }
})
