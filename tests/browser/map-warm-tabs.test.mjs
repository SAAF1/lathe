import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { captureContext } from '../../scripts/flow/capture-context.mjs'
import { mergeJsonFile } from '../../scripts/flow/json-merge.mjs'

const exec = promisify(execFile)

function startApp(log) {
  const server = createServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname
    if (!path.endsWith('.ico')) log.push(path)
    const heading = path === '/' ? 'Home' : path.slice(1).replace('/', ' ')
    const orders = Array.from({ length: 80 }, (_, i) => `<a href="/orders/${i + 1}">Order ${i + 1}</a>`).join('')
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<main><h1>${heading}</h1>
      ${path === '/' ? `<a href="/reports">Reports</a><a href="/billing">Billing</a>${orders}
      <button onclick="document.getElementById('invite').showModal()">Invite</button>
      <dialog id="invite" aria-label="Invite people">Invite form</dialog>` : ''}</main>`)
  })
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)))
}

const json = async (dir, file) => JSON.parse(await readFile(join(dir, file), 'utf8'))
function webpWidth(bytes) {
  const chunk = bytes.toString('latin1', 12, 16)
  if (chunk === 'VP8X') return 1 + bytes.readUIntLE(24, 3)
  if (chunk === 'VP8L') return 1 + (bytes.readUInt32LE(21) & 0x3fff)
  return bytes.readUInt16LE(26) & 0x3fff
}

test('warm tabs shoot every base route before probing, collapse detail URLs and keep IDs stable across runs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-warm-tabs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const log = []
  const server = await startApp(log)
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const first = join(root, 'first'), second = join(root, 'second')
  await exec(process.execPath, ['scripts/flow/map.mjs', root, origin, first, '--presets', 'desktop'], { timeout: 60000 })
  const map = await json(first, 'map.json')
  const bases = map.frames.filter(frame => !frame.steps.length)
  assert.deepEqual(bases.map(frame => frame.route), ['/', '/reports', '/billing', '/orders/1', '/orders/2'])
  assert.ok(map.gaps.some(gap => gap.route === '/orders/:id' && gap.skipped === 78), 'detail pages collapsed to two examples')
  const invite = map.frames.find(frame => frame.label === 'Invite')
  assert.deepEqual(invite?.checkpoint, [{ role: 'dialog', label: 'Invite people' }])
  for (const frame of map.frames) {
    assert.match(frame.id, /^frame-\d{12}$/)
    assert.equal(frame.status, 'captured')
    assert.equal(frame.image, frame.id + '-desktop.webp')
    assert.equal(frame.thumb, frame.id + '-thumb.webp')
    assert.match(frame.imageHash, /^[0-9a-f]{64}$/)
  }
  assert.equal(map.capturing, undefined, 'a batch map has no streaming flag')
  const files = await readdir(first)
  assert.equal(files.filter(name => name.endsWith('.png')).length, 0, 'no legacy frame-N.png duplicate')
  const desktop = await readFile(join(first, bases[0].image))
  assert.equal(bases[0].imageHash, createHash('sha256').update(desktop).digest('hex'), 'the stored hash matches the final picture')
  assert.equal(desktop.toString('latin1', 8, 12), 'WEBP')
  assert.equal(webpWidth(desktop), 1440, 'the desktop WebP keeps the full 1440px width')
  assert.equal(webpWidth(await readFile(join(first, bases[0].thumb))), 640)
  const previews = await json(first, 'previews.json')
  assert.ok(previews[invite.id].desktop.fixed && previews[bases[0].id].desktop.sharp, 'Pass 2 added 2x desktop pictures')
  // Probing reopens Home only after every base screen was requested.
  const lastBase = Math.max(...['/reports', '/billing', '/orders/1', '/orders/2'].map(path => log.indexOf(path)))
  const homeVisits = log.flatMap((path, index) => path === '/' ? [index] : [])
  assert.ok(homeVisits.length >= 2 && homeVisits[1] > lastBase, 'base routes come before modal probing: ' + log.join(' '))

  await exec(process.execPath, ['scripts/flow/map.mjs', root, origin, second, '--pass1-only', '--concurrency', '2'], { timeout: 60000 })
  const again = await json(second, 'map.json')
  assert.deepEqual(again.frames.map(frame => frame.id).sort(), map.frames.map(frame => frame.id).sort(), 'IDs repeat across runs')
  await assert.rejects(readFile(join(second, 'previews.json')), 'Pass 1 alone defers previews')

  // Pass 2 rerun merges into existing manifests while another writer adds entries.
  await writeFile(join(second, 'previews.json'), JSON.stringify({ 'frame-1': { desktop: { fixed: 'frame-1-desktop.webp' } } }))
  await writeFile(join(second, 'component-previews.json'), JSON.stringify([{ source: 'src/Other.jsx', componentName: 'Other', image: 'a.webp' }]))
  const pass2 = exec(process.execPath, ['scripts/flow/capture-previews.mjs', second], { timeout: 60000 })
  for (let i = 0; i < 20; i++) {
    await mergeJsonFile(join(second, 'previews.json'), current => ({ ...current, ['recapture-' + i]: { desktop: {} } }), { fallback: {} })
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  await pass2
  const merged = await json(second, 'previews.json')
  assert.ok(merged['frame-1'] && again.frames.every(frame => merged[frame.id]?.desktop?.fixed))
  assert.equal(Object.keys(merged).filter(id => id.startsWith('recapture-')).length, 20, 'no concurrent entry was lost')
  assert.deepEqual((await json(second, 'component-previews.json')).map(photo => photo.componentName), ['Other'])
})

test('stream mode lists pending screens first, then flips them to captured frames', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-stream-map-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const server = await startApp([])
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const output = join(root, 'map')
  const child = spawn(process.execPath, ['scripts/flow/map.mjs', root, origin, output, '--stream', '--presets', 'desktop',
    '--routes', '/,/reports,/billing'], { stdio: 'ignore' })
  const exited = once(child, 'exit')
  const snapshots = []
  while (child.exitCode === null) {
    const text = await readFile(join(output, 'map.json'), 'utf8').catch(() => null)
    if (text && snapshots.at(-1) !== text) snapshots.push(text)
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.deepEqual(await exited, [0, null])
  const parsed = snapshots.map(text => JSON.parse(text))
  const firstSeen = parsed[0]
  assert.equal(firstSeen.capturing, true)
  assert.deepEqual(firstSeen.frames.map(frame => [frame.route, frame.status]), [['/', 'pending'], ['/reports', 'pending'], ['/billing', 'pending']])
  const final = await json(output, 'map.json')
  assert.equal(final.capturing, false)
  const bases = final.frames.filter(frame => !frame.steps.length)
  assert.deepEqual(bases.map(frame => [frame.route, frame.status]), [['/', 'captured'], ['/reports', 'captured'], ['/billing', 'captured']])
  assert.deepEqual(bases.map(frame => frame.id), firstSeen.frames.map(frame => frame.id), 'a pending card and its capture share one ID')
})

test('blocked WebSockets send zero upgrades and do not fire immediate close loops', async t => {
  let upgrades = 0
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
      '<main><h1>OK</h1></main><script>const ws = new WebSocket("ws://" + location.host + "/hmr"); ws.addEventListener("close", () => { window.__wsClosed = true })</script>',
    )
  })
  server.on('upgrade', () => { upgrades++ })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const context = await captureContext(browser, origin, { width: 800, height: 600 }, 1, {})
  try {
    const page = await context.newPage()
    await page.goto(origin + '/', { waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(250)
    assert.equal(upgrades, 0, 'blocked WebSocket must never reach the server')
    assert.equal(await page.evaluate(() => window.__wsClosed ?? false), false, 'holding unconnected avoids Vite HMR immediate-close error storms')
  } finally {
    await context.close()
  }
})

test('stream mode drops non-auth redirect placeholders while keeping auth-redirect gaps', async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-stream-redirect-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/issues' && !url.search) {
      res.writeHead(302, { location: '/issues?status=open' }).end()
      return
    }
    if (url.pathname === '/secret') {
      res.writeHead(302, { location: '/login' }).end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<main><h1>${url.pathname + url.search}</h1></main>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const output = join(root, 'map')
  await exec(process.execPath, ['scripts/flow/map.mjs', root, origin, output, '--stream', '--pass1-only',
    '--routes', '/,/issues,/secret'], { timeout: 60000 })
  const map = await json(output, 'map.json')
  assert.equal(map.frames.some(frame => frame.route === '/issues' && frame.status === 'gap'), false, 'non-auth redirect leaves no bogus gap card')
  assert.equal(map.frames.some(frame => frame.route === '/issues?status=open' && frame.status === 'captured'), true, 'redirect destination is captured')
  assert.equal(map.frames.some(frame => frame.route === '/secret' && frame.status === 'gap'), true, 'auth redirect stays visible as a gap')
})
