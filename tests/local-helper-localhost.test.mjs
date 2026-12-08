import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const helperPath = new URL('../local-helper.mjs', import.meta.url).pathname

async function freePort() {
  const srv = createServer()
  await new Promise(ok => srv.listen(0, '127.0.0.1', ok))
  const { port } = srv.address()
  await new Promise(ok => srv.close(ok))
  return port
}

async function spawnDummyApp(cwd, port) {
  const child = spawn(process.execPath, ['-e', `
    const http = require('node:http');
    const server = http.createServer((req, res) => res.end('ok'));
    server.listen(${port}, '127.0.0.1', () => console.log('READY'));
  `], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { if (String(chunk).includes('READY')) resolve() })
    child.on('exit', code => reject(Error('Dummy app exited early: ' + code)))
  })
  return child
}

async function spawnHelper(stateDir, helperPort, extraArgs = []) {
  const child = spawn(process.execPath, [helperPath, stateDir, 'serve', ...extraArgs], {
    env: { ...process.env, INSPECTOR_HELPER_PORT: String(helperPort) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  await new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { if (String(chunk).includes('listening')) resolve() })
    child.stderr.on('data', chunk => { void chunk })
    child.on('exit', code => reject(Error('Helper exited early: ' + code)))
  })
  return child
}

async function postHelper(helperPort, key, body) {
  const response = await fetch(`http://127.0.0.1:${helperPort}/inspector`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify(body),
  })
  return { status: response.status, data: await response.json() }
}

test('local-helper supports localhost parity, --replace fresh binding IDs, --no-ai, and verified applyComponentProp', async () => {
  const work = await mkdtemp(join(tmpdir(), 'li-helper-localhost-'))
  const stateDir = join(work, 'state')
  const appA = join(work, 'app-a')
  const appB = join(work, 'app-b')
  const appPort = await freePort()
  const helperPort = await freePort()
  let appProc
  let helperProc
  try {
    await mkdir(join(appA, 'src', 'pages'), { recursive: true })
    await mkdir(join(appA, 'src', 'components', 'ui'), { recursive: true })
    await mkdir(join(appA, 'lib', 'ui-components'), { recursive: true })
    await mkdir(join(appB, 'src'), { recursive: true })
    await writeFile(join(appA, 'package.json'), JSON.stringify({ name: 'app-a' }))
    await writeFile(join(appA, 'src', 'components', 'ui', 'button.tsx'), [
      "export type ButtonVariant = 'default' | 'outline' | 'destructive' | 'ghost'",
      "export type ButtonSize = 'default' | 'sm' | 'lg'",
      "export function Button({ variant = 'default', size = 'default' }: { variant?: ButtonVariant; size?: ButtonSize }) {",
      '  return <button data-variant={variant} data-size={size} />',
      '}',
      '',
    ].join('\n'))
    await writeFile(join(appA, 'src', 'pages', 'Home.tsx'), [
      "import { Button } from '../components/ui/button'",
      'export function Home() {',
      '  return <Button variant="outline">Save</Button>',
      '}',
      '',
    ].join('\n'))
    await writeFile(join(appA, 'src', 'pages', 'Unresolved.tsx'), [
      'export function Unresolved() {',
      '  return <Button variant="outline">Orphan</Button>',
      '}',
      '',
    ].join('\n'))
    await writeFile(join(appA, 'lib', 'ui-components', 'Button.tsx'), [
      'export function Button({ variant = "default" }) {',
      '  return <button data-variant={variant} />',
      '}',
      '',
    ].join('\n'))
    await writeFile(join(appB, 'package.json'), JSON.stringify({ name: 'app-b' }))

    appProc = await spawnDummyApp(appA, appPort)
    const bindA = JSON.parse((await exec(process.execPath, [helperPath, stateDir, 'bind', String(appPort), appA, '--no-ai'])).stdout)
    assert.equal(bindA.allowAiFallback, false)

    // Explicit --replace on the SAME directory still rotates bindingId.
    const bindA2 = JSON.parse((await exec(process.execPath, [helperPath, stateDir, 'bind', String(appPort), appA, '--replace', '--no-ai'])).stdout)
    assert.notEqual(bindA2.id, bindA.id)

    helperProc = await spawnHelper(stateDir, helperPort, ['--no-ai'])
    const key = (await readFile(join(stateDir, 'pairing-key'), 'utf8')).trim()

    // 1. http://localhost:<port> matches canonical 127.0.0.1 binding
    const checkLocalhost = await postHelper(helperPort, key, { type: 'check', origin: `http://localhost:${appPort}` })
    assert.equal(checkLocalhost.status, 200)
    assert.equal(checkLocalhost.data.value.id, bindA2.id)

    const status = await postHelper(helperPort, key, { type: 'applyStatus', origin: `http://localhost:${appPort}` })
    assert.equal(status.status, 200)
    assert.equal(status.data.value.allowAiFallback, false)
    assert.equal(status.data.value.autoSave, true)

    // 2. inspectComponentCallSite returns verified fileSha256 and server catalog options
    const siteRes = await postHelper(helperPort, key, {
      type: 'inspectComponentCallSite',
      origin: `http://localhost:${appPort}`,
      expectedBindingId: bindA2.id,
      request: { file: 'src/pages/Home.tsx', line: 3, column: 10, columnBase: 1, componentName: 'Button' },
    })
    assert.equal(siteRes.status, 200)
    assert.equal(siteRes.data.value.ok, true)
    assert.ok(siteRes.data.value.fileSha256)
    assert.deepEqual(siteRes.data.value.props.variant.options, ['default', 'outline', 'destructive', 'ghost'])

    // 3. Rejects out-of-catalog option (even with no client validOptions), stale hash, and unresolved import
    const badOpt = await postHelper(helperPort, key, {
      type: 'applyComponentProp',
      origin: `http://localhost:${appPort}`,
      expectedBindingId: bindA2.id,
      request: {
        file: 'src/pages/Home.tsx', line: 3, column: 10, columnBase: 1, componentName: 'Button',
        prop: 'variant', authored: 'present', before: 'outline', requested: 'not-in-catalog',
        fileSha256: siteRes.data.value.fileSha256,
      },
    })
    assert.equal(badOpt.data.value.applied, false)
    assert.equal(badOpt.data.value.reason, 'invalid-prop-option')

    const missingHash = await postHelper(helperPort, key, {
      type: 'applyComponentProp', origin: `http://localhost:${appPort}`, expectedBindingId: bindA2.id,
      request: { file: 'src/pages/Home.tsx', line: 3, column: 10, componentName: 'Button',
        prop: 'variant', authored: 'present', before: 'outline', requested: 'ghost' },
    })
    assert.equal(missingHash.data.value.reason, 'stale-file-version')
    assert.deepEqual(missingHash.data.value.snapshots, [])

    const staleHash = await postHelper(helperPort, key, {
      type: 'applyComponentProp',
      origin: `http://localhost:${appPort}`,
      expectedBindingId: bindA2.id,
      request: {
        file: 'src/pages/Home.tsx', line: 3, column: 10, columnBase: 1, componentName: 'Button',
        prop: 'variant', authored: 'present', before: 'outline', requested: 'destructive',
        fileSha256: 'deadbeef',
      },
    })
    assert.equal(staleHash.data.value.applied, false)
    assert.equal(staleHash.data.value.reason, 'stale-file-version')

    const unresolved = await postHelper(helperPort, key, {
      type: 'applyComponentProp',
      origin: `http://localhost:${appPort}`,
      expectedBindingId: bindA2.id,
      request: {
        file: 'src/pages/Unresolved.tsx', line: 2, column: 10, columnBase: 1, componentName: 'Button',
        prop: 'variant', authored: 'present', before: 'outline', requested: 'destructive',
      },
    })
    assert.equal(unresolved.data.value.applied, false)
    assert.equal(unresolved.data.value.reason, 'unresolved-component-import')

    // 4. Verified applyComponentProp succeeds (also accepts in-repo absolute path) and blocks lib/ui-components
    const propOk = await postHelper(helperPort, key, {
      type: 'applyComponentProp',
      origin: `http://localhost:${appPort}`,
      expectedBindingId: bindA2.id,
      request: {
        file: join(appA, 'src', 'pages', 'Home.tsx'), line: 3, column: 10, columnBase: 1, componentName: 'Button',
        prop: 'variant', authored: 'present', before: 'outline', requested: 'destructive',
        fileSha256: siteRes.data.value.fileSha256,
      },
    })
    assert.equal(propOk.status, 200)
    assert.equal(propOk.data.value.applied, true, propOk.data.value.reason)
    assert.match(await readFile(join(appA, 'src', 'pages', 'Home.tsx'), 'utf8'), /variant="destructive"/)

    const propBlocked = await postHelper(helperPort, key, {
      type: 'applyComponentProp',
      origin: `http://localhost:${appPort}`,
      expectedBindingId: bindA2.id,
      request: {
        file: 'lib/ui-components/Button.tsx', line: 2, column: 10, columnBase: 1, componentName: 'button',
        prop: 'variant', authored: 'omitted', requested: 'destructive',
      },
    })
    assert.equal(propBlocked.status, 200)
    assert.equal(propBlocked.data.value.applied, false)
    assert.equal(propBlocked.data.value.reason, 'protected-ui-root')

    // 5. Port reuse without --replace fails; with --replace issues a fresh bindingId and rejects stale expectedBindingId
    appProc.kill('SIGTERM')
    await new Promise(ok => appProc.once('exit', ok))
    appProc = await spawnDummyApp(appB, appPort)

    await assert.rejects(
      exec(process.execPath, [helperPath, stateDir, 'bind', String(appPort), appB]),
      /already paired to a different working copy/,
    )

    const bindB = JSON.parse((await exec(process.execPath, [helperPath, stateDir, 'bind', String(appPort), appB, '--replace'])).stdout)
    assert.notEqual(bindB.id, bindA2.id)

    const staleReq = await postHelper(helperPort, key, {
      type: 'check', origin: `http://localhost:${appPort}`, expectedBindingId: bindA2.id,
    })
    assert.equal(staleReq.status, 409)
    assert.match(staleReq.data.error, /binding changed/i)

    const freshReq = await postHelper(helperPort, key, {
      type: 'check', origin: `http://localhost:${appPort}`, expectedBindingId: bindB.id,
    })
    assert.equal(freshReq.status, 200)
    assert.equal(freshReq.data.value.id, bindB.id)
  } finally {
    helperProc?.kill('SIGTERM')
    appProc?.kill('SIGTERM')
    await rm(work, { recursive: true, force: true })
  }
})
