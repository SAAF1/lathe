import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { promisify } from 'node:util'
import { listenerPids } from '../../local-listener.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)
const open = 'scripts/flow/open.mjs'
const server = `
  const http = require('node:http')
  const [port, host, delay] = process.argv.slice(1)
  const app = http.createServer((req, res) => {
    if (req.url.includes('map.json')) return setTimeout(() => res.writeHead(404).end(), Number(delay))
    res.writeHead(200, { 'content-type': 'text/html' }).end('<main><h1>Invoice total</h1></main>')
  })
  app.listen(Number(port), host, () => console.log(app.address().port))
`

async function start(t, args, { executable = process.execPath, ...options }) {
  const child = spawn(executable, args, options)
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const closed = once(child, 'close')
  const stop = async () => { child.kill(); return (await closed)[0] }
  t.after(stop)
  const lines = createInterface({ input: child.stdout })
  const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw Error(stderr) })])
  return { line, stop, child, closed }
}

async function message(url, type, args = {}) {
  const origin = new URL(url).origin
  const response = await fetch(origin + '/__inspector-flow/proxy-api', { method: 'POST',
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ type, ...args }) })
  const data = await response.json()
  assert.equal(response.status, 200, JSON.stringify(data))
  return data.value
}

test('open keeps each project’s edits across port reuse, verifies IPv6 with doctor, and reaps both children', {
  skip: process.platform !== 'darwin', timeout: 90_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'open-proxy-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state'), INSPECTOR_NO_AI: '0' }
  const editId = randomUUID()
  const defaultBusy = (await listenerPids(5485)).length > 0
  let port = '0', firstId, proxyPort
  for (const [i, project] of ['first', 'second', 'first'].entries()) {
    const app = join(root, project)
    await mkdir(app, { recursive: true })
    await writeFile(join(app, 'index.html'), '')
    const upstream = await start(t, ['-e', server, port, i === 0 ? '::1' : '127.0.0.1', i === 0 ? '2100' : '0'], { cwd: app })
    port = upstream.line
    const target = 'http://127.0.0.1:' + port
    if (defaultBusy && !proxyPort) {
      await assert.rejects(exec(process.execPath, [open, target, '--app', app], { env }), /5485 is already in use.*--port/)
      const temporary = await start(t, ['-e', server, '0', '127.0.0.1', '0'], { cwd: app })
      proxyPort = Number(temporary.line)
      await temporary.stop()
    }
    // --page-only keeps the bare-origin page mode this test inspects (helper + page proxy children).
    const flags = ['--page-only', ...(defaultBusy ? ['--port', String(proxyPort)] : [])]
    const launcher = await start(t, [open, target, ...(i === 0 ? ['--app', app] : []), ...flags, ...(i === 2 ? ['--allow-ai'] : [])], { env })
    const ready = JSON.parse(launcher.line)
    proxyPort ??= 5485
    assert.deepEqual(ready, { ok: true, mode: 'proxy', url: 'http://127.0.0.1:' + proxyPort, port: proxyPort,
      targetUrl: target, appRoot: app, reused: false, editingPosture: { aiFallback: i === 2 ? 'allowed' : 'disabled', directSourceWrite: 'disabled' },
      capabilities: { componentProps: true, directSourceWrite: false } })
    const status = await message(ready.url, 'applyStatus')
    assert.equal(status.allowAiFallback, i === 2)
    assert.equal(status.allowDirectWrite, false)
    const hash = createHash('sha256').update(app).digest('hex').slice(0, 16)
    const bindings = JSON.parse(await readFile(join(env.INSPECTOR_STATE_DIR, 'projects', hash, 'bindings.json')))
    const { id, source } = bindings[new URL(target).origin]
    assert.equal(source, app)
    const { edits } = await message(ready.url, 'load', { route: '/invoices' })
    assert.deepEqual(edits.map(edit => edit.id), i === 2 ? [editId] : [])
    if (!i) {
      firstId = id
      const report = JSON.parse((await exec(process.execPath, ['scripts/flow/doctor.mjs', ready.url], { timeout: 45000 })).stdout)
      assert.ok(report.ok && report.checks.selection, JSON.stringify(report))
      await message(ready.url, 'save', { expectedRevision: 0, record: { id: editId, route: '/invoices',
        target: { id: 'title', tag: 'h1', key: null, slot: null }, property: 'font-size', requested: '20px', observed: '20px', before: '16px', restore: 'unique' } })
      await assert.rejects(exec(process.execPath, [open, target, '--app', app, '--port', String(proxyPort)], { env }), error => {
        const [first, second] = error.stderr.trim().split('\n')
        assert.deepEqual([JSON.parse(first).code, JSON.parse(first).intentional], ['PORT_IN_USE', true])
        assert.match(second, /already in use.*--port/)
        return true
      })
    } else assert.equal(id === firstId, i === 2)
    const { stdout } = await exec('/usr/bin/pgrep', ['-P', String(launcher.child.pid)])
    const children = stdout.trim().split(/\s+/)
    assert.equal(children.length, 2)
    const [proxyPid] = await listenerPids(proxyPort)
    const helperPid = children.find(pid => pid !== proxyPid)
    assert.ok(children.includes(proxyPid) && helperPid)
    const listeners = await exec('/usr/sbin/lsof', ['-nP', '-a', '-p', helperPid, '-iTCP', '-sTCP:LISTEN', '-Fn'])
    const helperPort = Number(listeners.stdout.match(/n127\.0\.0\.1:(\d+)/)[1])
    assert.notEqual(helperPort, 5188)
    if (i > 0) {
      process.kill(Number(i === 1 ? helperPid : proxyPid), 'SIGTERM')
      assert.equal((await launcher.closed)[0], 1)
    } else assert.equal(await launcher.stop(), 0)
    for (const pid of children) assert.throws(() => process.kill(Number(pid), 0), { code: 'ESRCH' })
    assert.deepEqual(await listenerPids(helperPort), [])
    assert.deepEqual(await listenerPids(proxyPort), [])
    await upstream.stop()
  }
  t.diagnostic('Verified stable proxy port ' + proxyPort + (defaultBusy ? ' (5485 was occupied)' : ' (default)'))
})

test('URL attach refuses an unidentified cwd and lists ambiguous workspace apps until one is specified', {
  skip: process.platform !== 'darwin', timeout: 30_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'open-ambiguous-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state') }
  const upstream = await start(t, ['-e', server, '0', '127.0.0.1', '0'], { cwd: root })
  const url = 'http://localhost:' + upstream.line
  await assert.rejects(exec(process.execPath, ['local-helper.mjs', join(root, 'busy-helper'), 'serve'],
    { env: { ...env, INSPECTOR_HELPER_PORT: upstream.line } }), error => {
    assert.match(error.stderr.trim(), /^Helper port \d+ is already in use\. Set INSPECTOR_HELPER_PORT to a free port\.$/)
    return true
  })
  await assert.rejects(exec(process.execPath, [open, url], { env }), /working directory.*\n.*npm run open -- .* --app <dir>/)
  await writeFile(join(root, 'package.json'), '{"workspaces":["apps/*"]}')
  for (const name of ['one', 'two']) {
    await mkdir(join(root, 'apps', name), { recursive: true })
    await writeFile(join(root, 'apps', name, 'index.html'), '')
  }
  await assert.rejects(exec(process.execPath, [open, url], { env }), /Multiple web apps[\s\S]*apps\/one[\s\S]*apps\/two[\s\S]*--app <dir> --repo/)
  const temporary = await start(t, ['-e', server, '0', '127.0.0.1', '0'], { cwd: root })
  await temporary.stop()
  const app = join(root, 'apps/two')
  const launcher = await start(t, ['run', '--silent', 'open', '--', url, '--app', app, '--repo', root, '--port', temporary.line],
    { executable: 'npm', env })
  const ready = JSON.parse(launcher.line)
  assert.equal(ready.appRoot, app)
  assert.equal((await message(ready.url, 'check')).id.length, 36)
  await launcher.stop()
  assert.deepEqual(await listenerPids(ready.port), [])
  // A server already running inside one monorepo app attaches without --app while keeping repo-root state.
  await mkdir(join(root, '.git'), { recursive: true })
  const appServer = await start(t, ['-e', server, '0', '127.0.0.1', '0'], { cwd: app })
  const inferred = await start(t, [open, 'http://localhost:' + appServer.line, '--port', temporary.line], { env })
  const inferredReady = JSON.parse(inferred.line)
  assert.equal(inferredReady.appRoot, app)
  await inferred.stop()
  await appServer.stop()
  assert.deepEqual(await listenerPids(inferredReady.port), [])
})

test('a bare URL opens the Proxy-Canvas workspace on a temporary empty canvas, and / still serves the page', {
  skip: process.platform !== 'darwin', timeout: 120_000,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'open-workspace-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state'), INSPECTOR_CANVAS_HOME: join(root, 'links') }
  const app = join(root, 'app')
  await mkdir(app)
  await writeFile(join(app, 'index.html'), '')
  const upstream = await start(t, ['-e', server, '0', '127.0.0.1', '0'], { cwd: app })
  const spare = await start(t, ['-e', server, '0', '127.0.0.1', '0'], { cwd: app })
  await spare.stop()
  const launcher = await start(t, [open, 'http://127.0.0.1:' + upstream.line, '--app', app, '--port', spare.line], { env })
  const ready = JSON.parse(launcher.line)
  const origin = 'http://127.0.0.1:' + spare.line
  assert.deepEqual([ready.mode, ready.url, ready.temporary, ready.pageUrl, ready.capabilities],
    ['proxy-canvas', origin + '/__inspector-flow/', true, origin + '/', { componentProps: true, directSourceWrite: false }])
  assert.deepEqual(JSON.parse(await readFile(join(ready.canvas, 'map.json'))).frames, [])
  // doctor Command-clicks real content inside #app-preview for the workspace, and on the top-level page at /.
  for (const [url, mode] of [[ready.url, 'canvas'], [ready.pageUrl, 'proxy']]) {
    const report = JSON.parse((await exec(process.execPath, ['scripts/flow/doctor.mjs', url], { timeout: 60000 })
      .catch(error => { throw Error(error.stdout + error.stderr) })).stdout)
    assert.ok(report.ok && report.checks.selection && report.mode === mode, JSON.stringify(report))
  }
  assert.equal(await launcher.stop(), 0)
  await assert.rejects(access(ready.canvas), { code: 'ENOENT' }, 'the temporary canvas is removed on exit')
})
