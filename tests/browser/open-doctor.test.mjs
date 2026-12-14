import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { promisify } from 'node:util'
import { startupFailure } from '../../scripts/flow/open.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)
const cli = (name, ...args) => exec(process.execPath, ['scripts/flow/' + name + '.mjs', ...args], { timeout: 60000 })

test('open serves a disposable live Vite app, verifies reuse, doctor selects, and signal cleans up', { timeout: 100000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-doctor-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'node_modules'))
  await symlink(resolve('node_modules/vite'), join(root, 'node_modules/vite'))
  await writeFile(join(root, 'package.json'), '{"name":"sample","type":"module","dependencies":{"react-dom":"*"},"devDependencies":{"vite":"*"}}')
  await writeFile(join(root, 'vite.config.mjs'), 'export default {}')
  await writeFile(join(root, 'index.html'), '<!doctype html><main><h1>Invoice total</h1></main>')
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = String(socket.address().port)
  await new Promise(done => socket.close(done))
  const child = spawn(process.execPath, ['scripts/flow/open.mjs', root, '--port', port], {
    env: { ...process.env, INSPECTOR_CANVAS_HOME: join(root, 'bindings'), INSPECTOR_NO_AI: '1' },
  })
  const closed = once(child, 'exit')
  t.after(async () => { child.kill(); await closed })
  let stderr = ''
  child.stderr.on('data', bytes => { stderr += bytes })
  const lines = createInterface({ input: child.stdout })
  const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw Error(stderr) })])
  const ready = JSON.parse(line)
  assert.equal(ready.mode, 'vite-canvas')
  assert.equal(ready.reused, false)
  assert.equal(ready.port, Number(port))
  assert.equal(ready.editingPosture.aiFallback, 'disabled')
  assert.deepEqual([ready.capabilities.componentProps, ready.capabilities.directSourceWrite], [false, true])
  assert.deepEqual(JSON.parse(await readFile(join(ready.canvas, 'map.json'))).frames, [])
  // A small uncaptured variant normally receives an eager preview listener.
  const variant = join(ready.canvas, 'variants', 'sample')
  await mkdir(variant)
  await writeFile(join(variant, 'frame.json'), '{"id":"sample","anchor":"home","label":"Variant","route":"/"}')
  for (const args of [[root, '--port', port], [ready.url], [ready.url.replace('127.0.0.1', 'localhost')]]) {
    const reused = JSON.parse((await cli('open', ...args)).stdout)
    assert.equal(reused.reused, true)
    assert.equal(reused.url, ready.url)
    assert.deepEqual(reused.editingPosture, ready.editingPosture)
  }
  const screenshot = join(root, 'smoke.png')
  const { stdout } = await cli('doctor', ready.url, '--screenshot', screenshot).catch(error => { throw Error([error.stdout, error.stderr, stderr].join('\n')) })
  const result = JSON.parse(stdout)
  assert.equal(result.ok, true, stdout)
  assert.equal(result.mode, 'canvas')
  assert.deepEqual(result.errors, [])
  assert.ok(result.checks.selection)
  assert.equal(result.checks.inspector, true)
  assert.equal(result.checks.liveContent, true)
  assert.equal(result.checks.pageErrors, 0)
  assert.equal((await readFile(screenshot)).subarray(1, 4).toString(), 'PNG')
  const stats = await fetch(ready.url + 'preview-origin-stats', { headers: { origin: new URL(ready.url).origin } })
  assert.equal((await stats.json()).activeCount, 0)
  child.kill('SIGTERM')
  assert.equal((await closed)[0], 0)
  await assert.rejects(access(ready.canvas), { code: 'ENOENT' })
  await assert.rejects(access(join(root, 'bindings')), { code: 'ENOENT' })
  await assert.rejects(fetch(ready.url))
})

test('startup failure separates a crashed canvas server from a timeout and points at Proxy Canvas', () => {
  const crashed = startupFailure({ port: 5485, code: 1, appRoot: '/work/app', repoRoot: '/work/app' })
  assert.match(crashed, /exited during startup \(exit code 1\)/)
  assert.doesNotMatch(crashed, /timed out/)
  assert.match(startupFailure({ port: 5485, signal: 'SIGKILL', appRoot: '/work/app' }), /exited during startup \(signal SIGKILL\)/)
  const slow = startupFailure({ port: 5485, appRoot: '/work/apps/web', repoRoot: '/work' })
  assert.match(slow, /timed out after 45 seconds without becoming ready on port 5485/)
  assert.doesNotMatch(slow, /exited/)
  for (const message of [crashed, slow]) {
    assert.match(message, /Proxy Canvas: start your app the way you normally do/)
    assert.match(message, /npm run open -- http:\/\/localhost:<port> --app /)
  }
  assert.match(slow, /--app '\/work\/apps\/web' --repo '\/work'/)
})

test('open reports a canvas server that crashes during startup with the Proxy Canvas fallback', { timeout: 60000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-crash-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'node_modules'))
  await symlink(resolve('node_modules/vite'), join(root, 'node_modules/vite'))
  await writeFile(join(root, 'package.json'), '{"name":"crash","type":"module","dependencies":{"react-dom":"*"},"devDependencies":{"vite":"*"}}')
  await writeFile(join(root, 'vite.config.mjs'), "throw new Error('synthetic config failure')")
  await writeFile(join(root, 'index.html'), '<!doctype html><main>Never served</main>')
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = String(socket.address().port)
  await new Promise(done => socket.close(done))
  const error = await exec(process.execPath, ['scripts/flow/open.mjs', root, '--port', port], {
    timeout: 50000, env: { ...process.env, INSPECTOR_CANVAS_HOME: join(root, 'bindings') },
  }).then(() => null, failure => failure)
  assert.ok(error, 'open should fail')
  assert.equal(error.code, 1)
  assert.match(error.stderr, /exited during startup \(exit code \d+\)/)
  assert.doesNotMatch(error.stderr, /timed out after/)
  assert.match(error.stderr, /Proxy Canvas/)
  assert.match(error.stderr, /--app /)
})
