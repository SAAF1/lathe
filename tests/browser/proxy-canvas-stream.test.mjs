import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { frameKey, stableFrameId } from '../../scripts/flow/frame-id.mjs'
import { fixture } from './fixtures/proxy-project.mjs'

test('Proxy-Canvas open --stream fills a canvas beside its helper pairing and keeps synthetic backend paths closed', { timeout: 120000 }, async t => {
  const { root, origin, target, create, open } = await fixture(t)
  const { repo } = await create('streamed')
  // The backend prefix is a private setting beside the opened repo's state.
  const state = join(root, 'state', 'projects', createHash('sha256').update(repo).digest('hex').slice(0, 16))
  await mkdir(state, { recursive: true })
  await writeFile(join(state, 'config.json'), JSON.stringify({ api: ['/api'] }))
  const canvas = join(root, 'canvas')
  const launcher = await open(repo, ['--approve-commands', '--stream', '--canvas', canvas, '--data', 'synthetic'])
  assert.equal(launcher.ready.mode, 'proxy-canvas')
  await access(join(canvas, 'paired-helper.local.json'))

  const homeId = stableFrameId(frameKey({ route: '/' }))
  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const pageErrors = []
  page.on('pageerror', error => pageErrors.push(error.message))
  await page.goto(launcher.ready.url)
  await page.waitForFunction(frameId => {
    const button = document.querySelector(`#map [data-frame="${frameId}"]`)
    const image = button?.querySelector('img')
    return button && !button.hasAttribute('data-capturing') && image && !image.hidden && image.complete && image.naturalWidth > 0
  }, homeId, { timeout: 60000 })
  let map
  for (let i = 0; i < 50 && !map?.frames.some(frame => frame.id === homeId && frame.status === 'captured'); i++) {
    map = JSON.parse(await readFile(join(canvas, 'map.json'), 'utf8'))
    await delay(100)
  }
  assert.equal(map.frames.find(frame => frame.id === homeId)?.label, 'Home')

  const blocked = await fetch(origin + '/api/records?page=1')
  assert.equal(blocked.status, 403)
  assert.match((await blocked.json()).error, /Synthetic data mode blocked an unmocked backend request to \/api\/records/)
  assert.match(await (await fetch(origin + '/checkout')).text(), /Checkout/)
  assert.equal((await fetch(origin + '/hmr.js')).status, 200)
  assert.equal((await fetch(origin + '/__inspector-flow/map.json')).status, 200)
  const upstreamPaths = await (await fetch(target + '/paths')).json()
  assert.ok(upstreamPaths.includes('/checkout'))
  assert.ok(!upstreamPaths.some(path => path.startsWith('/api')), 'no backend request reached the upstream app')
  assert.deepEqual(pageErrors, [])
})
