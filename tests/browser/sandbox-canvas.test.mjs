import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { privateRepoState } from '../../scripts/flow/repo-config.mjs'
import { fixture } from './fixtures/proxy-project.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1'

const exec = promisify(execFile)

test('sandbox mode keeps the Proxy-Canvas usable under its same-origin CSP and refuses --page-only', { timeout: 120_000 }, async t => {
  const { root, env, target, create, open } = await fixture(t)
  const { repo } = await create('sandboxed')
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = env.INSPECTOR_STATE_DIR
  t.after(() => { if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR; else process.env.INSPECTOR_STATE_DIR = previous })
  await mkdir(privateRepoState(repo), { recursive: true })
  await writeFile(join(privateRepoState(repo), 'config.json'), JSON.stringify({ sandbox: 'declarative' }))

  const refused = await exec(process.execPath, ['scripts/flow/open.mjs', repo, '--approve-commands', '--page-only'], { env }).catch(error => error)
  assert.match(String(refused.stderr), /SANDBOX_NEEDS_CANVAS/)

  const canvas = join(root, 'canvas')
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: target, viewport: { width: 900, height: 600 }, connections: [],
    frames: [{ id: 'home', route: '/', label: 'Home', heading: 'Home', steps: [], checkpoint: [], checkpointVersion: 2 }] }))
  const { ready } = await open(repo, ['--approve-commands', '--canvas', canvas])
  assert.equal(ready.mode, 'proxy-canvas')
  assert.match((await fetch(ready.url)).headers.get('content-security-policy'), /connect-src 'self'/)

  const browser = await launchBrowser()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } })
  const violations = []
  page.on('console', message => { if (/Content Security Policy/i.test(message.text())) violations.push(message.text()) })
  page.on('pageerror', error => violations.push('pageerror: ' + error.message))
  await page.goto(ready.url + '#context=1&frame=home&page=%2F&view=canvas')
  await page.locator('body[data-workspace-ready]').waitFor({ timeout: 20_000 })
  const frame = page.frameLocator('#app-preview')
  await frame.getByRole('heading', { name: 'Home' }).waitFor({ timeout: 20_000 })
  const name = await frame.locator('body').evaluate(() => window.name)
  assert.match(name, /#lathe-sandbox=ls1\./)
  // The fixture app opens an HMR socket; sandbox mode refuses it, so the page never connects.
  assert.equal(await frame.locator('body').getAttribute('data-connected'), null)
  const appViolations = violations.filter(text => !/ws:\/\/|WebSocket/i.test(text))
  assert.deepEqual(appViolations, [])
})
