// Sandbox mode never runs a capture path that would reach the app server outside the sandbox.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { captureComponentMatrix } from '../scripts/flow/component-matrix.mjs'
import { refuseUnattestedSession, resolveSessionOptions, signedInSession } from '../scripts/flow/map-sweeps.mjs'
import { privateRepoState } from '../scripts/flow/repo-config.mjs'

async function sandboxedRepo(t, config = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-sandbox-refusals-')))
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  t.after(async () => {
    if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  const app = join(root, 'app')
  await mkdir(join(app, '.git'), { recursive: true })
  await mkdir(join(app, 'src/components/ui'), { recursive: true })
  await writeFile(join(app, 'package.json'), JSON.stringify({ name: 'demo-app', dependencies: { 'react-dom': '19.0.0' } }))
  await writeFile(join(app, 'components.json'), JSON.stringify({ tailwind: { css: 'src/index.css' }, aliases: { ui: './src/components/ui' } }))
  await writeFile(join(app, 'src/index.css'), ':root { --primary: #112233; }\n')
  await writeFile(join(app, 'src/components/ui/button.tsx'), 'export function Button({ tone = "solid" }: { tone?: "solid" | "ghost" }) { return <button className={tone} /> }\n')
  await mkdir(privateRepoState(app), { recursive: true })
  await writeFile(join(privateRepoState(app), 'config.json'), JSON.stringify({ sandbox: 'declarative', ...config }))
  return { root, app }
}

test('sandbox capture refuses a sign-in bootstrap, a saved sign-in and a storage state before any browser starts', async t => {
  const { app } = await sandboxedRepo(t, { data: 'synthetic', signIn: { bootstrapUrl: 'http://localhost:5173/login' } })
  const guard = { synthetic: true, sandbox: {}, rules: [] }
  const refused = /Signed-in capture refused: sandbox mode never signs in/
  await assert.rejects(signedInSession(app, { guard }), refused)
  await assert.rejects(signedInSession(app, { bootstrapUrl: 'http://localhost:5173/login', guard }), refused)
  assert.throws(() => refuseUnattestedSession({ storageStatePath: '/tmp/state.json', guard, source: 'flag' }), refused)
  // A browser that must never be used: any call on it fails the test.
  const browser = new Proxy({}, { get: () => assert.fail('the sign-in bootstrap browser was started') })
  await assert.rejects(resolveSessionOptions(browser, new URL('http://localhost:5173/'), { width: 800, height: 600 },
    { bootstrapUrl: 'http://localhost:5173/login', guard, source: 'signIn' }), refused)
  // Without sign-in, sandbox capture proceeds as before.
  assert.deepEqual(await resolveSessionOptions(browser, new URL('http://localhost:5173/'), { width: 800, height: 600 }, { guard }), { guard })
})

test('component matrix capture is refused in sandbox mode before a dev server starts or anything is written', async t => {
  const { root, app } = await sandboxedRepo(t)
  const canvas = join(root, 'canvas')
  await assert.rejects(captureComponentMatrix(app, canvas), /Component matrix capture refused: sandbox mode is on/)
  assert.equal(existsSync(canvas), false)
})
