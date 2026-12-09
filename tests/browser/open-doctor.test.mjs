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
    env: { ...process.env, INSPECTOR_CANVAS_HOME: join(root, 'bindings') },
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
