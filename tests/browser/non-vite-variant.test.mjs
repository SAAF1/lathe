import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { fixture } from './fixtures/proxy-project.mjs'
import { variantJournal } from '../../scripts/flow/variant-journal.mjs'

const exec = promisify(execFile)
const parcel = '/tmp/localhost-inspector-parcel-fixture'
const markup = '<!doctype html><link rel="stylesheet" href="./page.css"><main><h1>Reports</h1><button id="review">Review</button><output></output></main><script type="module" src="./page.js"></script>'

async function prove(t, useParcel) {
  const { root, create, open, target, origin, env } = await fixture(t)
  const { repo, app } = await create('repo')
  const canvas = join(root, 'canvas'), proposal = join(root, 'draft')
  const runProposal = async (...args) => JSON.parse((await exec(process.execPath, ['scripts/proposal.mjs', ...args], { env })).stdout)
  const config = JSON.parse(await readFile(join(repo, 'inspector.config.json')))
  // Own the upstream separately so that the public Canvas and helper outlive it.
  delete config.start
  const program = 'document.querySelector("#review").onclick = () => document.querySelector("output").textContent = "Opened " + location.pathname'
  await writeFile(join(app, 'page.css'), '#review { border-radius:4px; }')
  await writeFile(join(app, 'page.js'), program)
  await writeFile(join(app, 'index.html'), markup)
  let cmd = process.execPath, args = ['app.mjs']
  if (useParcel) {
    await symlink(join(parcel, 'node_modules'), join(app, 'node_modules'), 'dir')
    await copyFile(join(parcel, 'package.json'), join(app, 'package.json'))
    await copyFile(join(parcel, 'package-lock.json'), join(app, 'package-lock.json'))
    assert.match(JSON.parse(await readFile(join(app, 'node_modules/parcel/package.json'))).version, /^2\.13\./)
    cmd = join(app, 'node_modules/.bin/parcel')
    args = ['index.html', '--port', String(config.upstream), '--hmr-port', String(config.upstream), '--no-cache', '--no-autoinstall']
    config.build = { command: 'node_modules/.bin/parcel build index.html --dist-dir frozen --no-cache --no-autoinstall --no-source-maps', output: 'frozen' }
  } else {
    await writeFile(join(app, 'export.mjs'), `import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
      mkdirSync('frozen/reports', {recursive:true})
      writeFileSync('frozen/index.html', '<h1>Home</h1>')
      for (const file of ['index.html', 'page.css', 'page.js']) copyFileSync(file, 'frozen/reports/' + file)`)
    config.build = { command: 'node export.mjs', output: 'frozen' }
  }
  await writeFile(join(repo, 'inspector.config.json'), JSON.stringify(config))
  await writeFile(join(repo, '.gitignore'), 'node_modules\n.parcel-cache/\ndist/\n')
  await exec('git', ['init', '-q'], { cwd: repo })
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: target, frames: [{ id: 'reports', label: 'Reports',
    route: '/reports', steps: [], checkpoint: [] }], connections: [], viewport: { width: 900, height: 600 } }))

  const upstream = spawn(cmd, args, { cwd: app, env: { ...env, PORT: String(config.upstream) }, stdio: ['ignore', 'ignore', 'pipe'] })
  let errors = ''
  upstream.stderr.on('data', data => { errors += data })
  const closed = once(upstream, 'close')
  const stop = async () => { upstream.kill('SIGTERM'); await closed }
  t.after(stop)
  const deadline = Date.now() + 30000
  while (!(await fetch(target).catch(() => null))?.ok) {
    if (upstream.exitCode !== null || Date.now() > deadline) throw Error('Fixture startup failed: ' + errors)
    await delay(100)
  }
  const { ready } = await open(repo, ['--canvas', canvas, '--approve-commands'])
  const view = ready.url + '#context=1&frame=reports&page=%2Freports&view=canvas'
  assert.equal(new URL(view).origin, origin)
  await runProposal('create', app, proposal, '--canvas', canvas, view)
  const { id, url } = await runProposal('publish', proposal, 'Frozen', 'Alternatives', 'Check offline review')
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  page.setDefaultTimeout(10000)
  await page.addInitScript(() => {
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (options) {
      return attach.call(this, this.id === 'localhost-inspector' ? { ...options, mode: 'open' } : options)
    }
  })
  // Save a live edit at the same route and inspect its actual durable journal.
  await page.goto(origin + '/reports')
  const heading = page.getByRole('heading').first()
  await heading.click({ modifiers: ['Meta'] })
  const size = page.locator('#localhost-inspector').getByRole('spinbutton', { name: 'Font size', exact: true })
  await size.fill('31')
  await size.press('Enter')
  await page.locator('#localhost-inspector').getByRole('tab', { name: 'Edits 1', exact: true }).waitFor()
  const pairing = JSON.parse(await readFile(join(canvas, 'paired-helper.local.json')))
  const originalFile = join(pairing.state, pairing.id + '-changes.json')
  const original = await readFile(originalFile, 'utf8')
  assert.equal(JSON.parse(original).edits.length, 1)
  await page.goto('about:blank')
  await stop()
  await assert.rejects(fetch(target))
  await page.goto(url)
  const selector = '[data-variant="' + id + '"]'
  const frame = page.frameLocator(selector + ' iframe')
  const button = frame.getByRole('button', { name: 'Review', exact: true })
  await button.waitFor()
  const radius = () => button.evaluate(node => getComputedStyle(node).borderTopLeftRadius)
  assert.equal(await radius(), '4px')
  // A fresh browser navigation to the published origin exercises ordinary
  // clicks outside Canvas's selection cover, with no dev-server assets cached.
  const offline = await browser.newPage()
  const address = await button.evaluate(() => location.href)
  assert.equal(new URL(address).pathname, '/reports')
  await offline.goto(address)
  await offline.getByRole('button', { name: 'Review' }).click()
  await offline.getByText('Opened /reports', { exact: true }).waitFor()
  await offline.close()
  const relative = await button.evaluate(node => {
    const r = node.getBoundingClientRect()
    return { x: (r.left + r.width / 2) / innerWidth, y: (r.top + r.height / 2) / innerHeight }
  })
  await page.waitForFunction(({ selector, x, y }) => {
    const cover = document.querySelector(selector + ' > button')
    const box = cover?.getBoundingClientRect()
    return box && document.elementFromPoint(box.x + box.width * x, box.y + box.height * y) === cover
  }, { selector, ...relative })
  const box = await button.boundingBox()
  await page.keyboard.down('Meta')
  try { await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2) } finally { await page.keyboard.up('Meta') }
  const properties = page.frameLocator('iframe[title="Variant properties"]')
  const input = properties.getByRole('textbox', { name: 'Corner radius', exact: true })
  await input.fill('18')
  await input.press('Enter')
  const edits = properties.getByRole('tab', { name: 'Edits 1', exact: true })
  await edits.waitFor()
  assert.equal(await radius(), '18px')
  const journal = variantJournal(join(canvas, 'variants', id), id)
  assert.equal((await journal.status()).hasEdits, true)
  assert.equal(await readFile(originalFile, 'utf8'), original)
  await edits.click()
  await properties.getByRole('button', { name: 'Undo last preview' }).click()
  await properties.getByRole('tab', { name: 'Edits', exact: true }).waitFor()
  assert.equal(await radius(), '4px')
  await button.click()
  await frame.getByText('Opened /reports', { exact: true }).waitFor()
  const after = await journal.status()
  assert.equal(after.hasEdits, false)
  assert.equal(after.revision, 2)
  assert.equal(await readFile(originalFile, 'utf8'), original)
}

test('mock-built non-Vite Variant serves a nested static page, edits and undoes offline', { timeout: 90000 }, t => prove(t, false))
test('real Parcel 2.13 publishes a frozen interactive Variant with isolated offline Undo', {
  timeout: 120000, skip: !existsSync(join(parcel, 'node_modules/parcel/package.json')) && 'Disposable Parcel fixture unavailable',
}, t => prove(t, true))
