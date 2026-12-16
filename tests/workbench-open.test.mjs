import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { listenerPids } from '../local-listener.mjs'
import { workbenchStates } from '../scripts/workbench/fixtures.mjs'
import { isGeneratedMirror, isNestedWorkbenchCanvas, sampleAppInstalled } from '../scripts/workbench/open.mjs'

const project = fileURLToPath(new URL('../', import.meta.url))
const openScript = join(project, 'scripts/workbench/open.mjs')

async function freePort() {
  const server = createServer()
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

test('workbench launcher refuses a checkout marked as a generated publish mirror', async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'inspector-mirror-check-')))
  t.after(() => rm(temp, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q'], { cwd: temp })
  assert.equal(isGeneratedMirror(temp), false)
  execFileSync('git', ['config', 'lathe.generatedMirror', 'true'], { cwd: temp })
  assert.equal(isGeneratedMirror(temp), true)

  // Copy the launcher into the marked mirror checkout and run it from there.
  await mkdir(join(temp, 'scripts/workbench'), { recursive: true })
  await mkdir(join(temp, 'scripts/flow'), { recursive: true })
  await cp(openScript, join(temp, 'scripts/workbench/open.mjs'))
  for (const file of ['fixtures.mjs', 'recipes.mjs']) await cp(join(project, 'scripts/workbench', file), join(temp, 'scripts/workbench', file))
  await symlink(join(project, 'local-listener.mjs'), join(temp, 'local-listener.mjs'))
  for (const file of ['canvas.mjs', 'recipe-links.mjs']) await symlink(join(project, 'scripts/flow', file), join(temp, 'scripts/flow', file))

  const child = spawn(process.execPath, [join(temp, 'scripts/workbench/open.mjs')], { cwd: temp, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const [code] = await once(child, 'close')
  assert.equal(code, 1)
  assert.match(stderr, /generated publish mirror/i)
})

test('workbench launcher refuses when the workbench port is already occupied', {
  skip: isGeneratedMirror(project) && 'generated publish mirror refuses workbench launch',
}, async t => {
  const blocker = createServer((_, response) => response.end('busy'))
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => blocker.close(resolve)))
  const occupied = blocker.address().port
  const outerPort = await freePort()

  const child = spawn(process.execPath, [openScript, '--workbench-port', String(occupied), '--port', String(outerPort)],
    { cwd: project, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const [code] = await once(child, 'close')
  assert.equal(code, 1)
  assert.match(stderr, new RegExp('Port ' + occupied + ' is already in use'))
})

test('workbench launcher starts Inner Lathe inside Outer Lathe, prints one ready line, and frees both ports on SIGINT', { timeout: 60000,
  skip: (isGeneratedMirror(project) && 'generated publish mirror refuses workbench launch') || (!sampleAppInstalled(project) && 'designs/shadcn-admin dependencies are not installed') }, async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'inspector-wb-open-')))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const workbenchPort = await freePort()
  const outerPort = await freePort()
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(temp, 'state'), INSPECTOR_CANVAS_HOME: join(temp, 'links'), INSPECTOR_SKIP_CAPTURE: '1' }

  const child = spawn(process.execPath, [openScript, '--workbench-port', String(workbenchPort), '--port', String(outerPort), '--no-ai'],
    { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await closed
  })

  const lines = createInterface({ input: child.stdout })
  const [line] = await Promise.race([
    once(lines, 'line'),
    closed.then(([code]) => { throw Error('Exited early (' + code + '): ' + stderr) }),
  ])
  lines.close()

  const ready = JSON.parse(line)
  assert.equal(ready.ok, true)
  assert.equal(ready.mode, 'proxy-canvas')
  assert.equal(ready.port, outerPort)
  // Outer Lathe lives on its own path; Inner Lathe's /__inspector-flow/ passes through to Inner.
  assert.equal(ready.url, 'http://127.0.0.1:' + outerPort + '/__lathe-outer/')
  assert.equal(ready.workbenchOrigin, 'http://127.0.0.1:' + workbenchPort)
  assert.equal((await fetch(ready.url)).status, 200)
  const inner = await fetch('http://127.0.0.1:' + outerPort + '/__inspector-flow', { redirect: 'manual' })
  assert.equal(inner.status, 307)
  assert.equal(inner.headers.get('location'), '/__inspector-flow/')
  assert.match(await (await fetch('http://127.0.0.1:' + outerPort + '/__inspector-flow/')).text(), /<title>App flows<\/title>/)
  assert.equal(ready.workbenchPort, workbenchPort)
  assert.equal(ready.appRoot, await realpath(project))
  assert.equal(ready.temporaryCanvas, true)
  assert.ok(existsSync(join(ready.innerCanvas, 'map.json')))
  assert.equal(existsSync(join(ready.innerCanvas, 'edits.sqlite')), false)

  child.kill('SIGINT')
  const [exitCode] = await closed
  assert.equal(exitCode, 0)
  assert.deepEqual(await listenerPids(workbenchPort), [])
  assert.deepEqual(await listenerPids(outerPort), [])
  // Inner's disposable canvas copy is removed with the run.
  assert.equal(existsSync(ready.innerCanvas), false)
})

test('workbench launcher ignores an older linked fake-workbench canvas and uses the connected workbench map instead', { timeout: 60000,
  skip: (isGeneratedMirror(project) && 'generated publish mirror refuses workbench launch') || (!sampleAppInstalled(project) && 'designs/shadcn-admin dependencies are not installed') }, async t => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'inspector-wb-old-canvas-')))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const oldCanvas = join(temp, 'old-canvas')
  await mkdir(join(oldCanvas, 'variants'), { recursive: true })
  await writeFile(join(oldCanvas, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(oldCanvas, 'map.json'), JSON.stringify({
    projectName: 'Old fake workbench', origin: 'http://127.0.0.1:5490',
    frames: [{ id: 'canvas', route: '/canvas', label: 'Canvas', steps: [], checkpoint: [] }],
  }))
  assert.equal(await isNestedWorkbenchCanvas(oldCanvas), false)

  const newCanvas = join(temp, 'new-canvas')
  await mkdir(newCanvas, { recursive: true })
  await writeFile(join(newCanvas, 'map.json'), JSON.stringify({
    projectName: 'Real workbench', origin: 'http://127.0.0.1:5490',
    frames: [{ id: 'live', route: '/__inspector-flow', label: 'Live app', steps: [], checkpoint: [] }],
  }))
  assert.equal(await isNestedWorkbenchCanvas(newCanvas), true)

  const linksDir = join(temp, 'links')
  await mkdir(linksDir, { recursive: true })
  const repoRoot = await realpath(project)
  await writeFile(join(linksDir, 'canvases.json'), JSON.stringify({ [repoRoot]: oldCanvas }))
  const workbenchPort = await freePort()
  const outerPort = await freePort()
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(temp, 'state'), INSPECTOR_CANVAS_HOME: linksDir, INSPECTOR_SKIP_CAPTURE: '1' }
  const child = spawn(process.execPath, [openScript, '--workbench-port', String(workbenchPort), '--port', String(outerPort), '--no-ai'],
    { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await closed
  })
  const lines = createInterface({ input: child.stdout })
  const [line] = await Promise.race([
    once(lines, 'line'),
    closed.then(([code]) => { throw Error('Exited early (' + code + '): ' + stderr) }),
  ])
  lines.close()
  const ready = JSON.parse(line)
  assert.equal(ready.temporaryCanvas, true, 'fell back to the temporary workbench map instead of the stale fake-workbench canvas')
  const map = await (await fetch('http://127.0.0.1:' + outerPort + '/__lathe-outer/map.json')).json()
  assert.deepEqual(map.frames.slice(0, 9).map(frame => frame.id), workbenchStates.map(([id]) => id))
  assert.equal(map.connections.length, map.frames.length - 1)
  assert.ok(map.frames.every(frame => frame.route.startsWith('/__inspector-flow')))
  assert.equal(existsSync(join(oldCanvas, 'map.json')), true, 'the old canvas on disk is left untouched')
  child.kill('SIGINT')
  await closed
})
