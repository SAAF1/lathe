// Launch a disposable copy of a real dev-server fixture behind the paired helper and Proxy-Canvas host.
// Sources are copied into a temporary directory; node_modules is symlinked so the fixture stays pristine.
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, readFile, realpath, rm, symlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { launchBrowser } from '../../../scripts/flow/browser-launch.mjs'
import { startProxyHost } from '../../../scripts/flow/proxy-host.mjs'

const exec = promisify(execFile)
const helperPath = new URL('../../../local-helper.mjs', import.meta.url).pathname

export const fixtureReady = (dir, entries) => entries.every(entry => existsSync(join(dir, entry)))

export async function freePort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

async function waitForHttp(url, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { if ((await fetch(url)).ok) return } catch { /* still starting */ }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  throw Error('Timed out waiting for ' + url)
}

function waitForOutput(child, pattern, label) {
  return new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { if (pattern.test(String(chunk))) resolve() })
    child.once('exit', code => reject(Error(label + ' exited early: ' + code)))
  })
}

// options: { fixtureDir, copy: [...entries], link: [...entries], prepare(dir), server(dir, port) -> [command, args], path }
export async function startDevApp(t, options) {
  const work = await mkdtemp(join(tmpdir(), 'lathe-dev-app-'))
  const dir = await realpath(work)
  const stateDir = join(dir, '.lathe-state')
  const children = []
  let proxy
  let browser
  t.after(async () => {
    await browser?.close().catch(() => {})
    await proxy?.close().catch(() => {})
    for (const child of children) child.kill('SIGTERM')
    await Promise.all(children.map(child => child.exitCode === null
      ? new Promise(resolve => { child.once('exit', resolve); setTimeout(resolve, 3000) }) : null))
    await rm(dir, { recursive: true, force: true })
  })
  for (const entry of options.copy) await cp(join(options.fixtureDir, entry), join(dir, entry), { recursive: true })
  for (const entry of options.link ?? ['node_modules']) await symlink(join(options.fixtureDir, entry), join(dir, entry))
  await options.prepare?.(dir)

  const [appPort, helperPort] = [await freePort(), await freePort()]
  const [command, args] = options.server(dir, appPort)
  const app = spawn(command, args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, BROWSER: 'none' } })
  children.push(app)
  app.stderr.on('data', chunk => t.diagnostic(String(chunk).trim().slice(0, 400)))
  await waitForHttp(`http://127.0.0.1:${appPort}${options.path}`)

  await exec(process.execPath, [helperPath, stateDir, 'bind', String(appPort), dir, '--no-ai'])
  const helper = spawn(process.execPath, [helperPath, stateDir, 'serve', '--no-ai'], {
    env: { ...process.env, INSPECTOR_HELPER_PORT: String(helperPort) }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  children.push(helper)
  await waitForOutput(helper, /listening/, 'Helper')
  proxy = await startProxyHost({ listenHost: 'localhost', listenPort: await freePort(), targetHost: '127.0.0.1',
    targetPort: appPort, stateDir, helperPort, allowDirectWrite: options.allowDirectWrite ?? false, noAi: true })

  browser = await launchBrowser({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  page.setDefaultTimeout(15_000)
  page.on('pageerror', error => t.diagnostic('pageerror: ' + error.message))
  await page.addInitScript(() => {
    const attachShadow = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (init) {
      return attachShadow.call(this, this.id === 'localhost-inspector' ? { ...init, mode: 'open' } : init)
    }
  })
  const inspector = page.locator('#localhost-inspector')
  async function load(path = options.path) {
    await page.goto(proxy.origin + path)
    await page.waitForFunction(() => Boolean(window.phaseAInspectorReady), null, { timeout: 30_000 })
    await page.evaluate(() => window.phaseAInspectorReady)
    await inspector.waitFor({ state: 'attached' })
  }
  async function cmdClick(target, clickOptions = {}) {
    const locator = typeof target === 'string' ? page.locator(target) : target
    await locator.click({ modifiers: ['Meta'], ...clickOptions })
    await inspector.locator('#inspector-panel').waitFor({ state: 'visible' })
  }
  async function journal() {
    const bindings = JSON.parse(await readFile(join(stateDir, 'bindings.json'), 'utf8'))
    const binding = Object.values(bindings)[0]
    return readFile(join(stateDir, binding.id + '-changes.json'), 'utf8').then(JSON.parse).catch(() => ({ edits: [] }))
  }
  return { dir, stateDir, page, inspector, proxy, load, cmdClick, journal }
}
