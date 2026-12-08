import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const helper = fileURLToPath(new URL('../local-helper.mjs', import.meta.url))

test('bound helper CLI migrates registrations and shares verdict revisions across audit and handoff', {
  skip: process.platform !== 'darwin', timeout: 15000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bound-token-policy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const state = join(dir, 'state')
  const start = async (args, options = {}) => {
    const child = spawn(process.execPath, args, { cwd: dir, ...options, stdio: ['ignore', 'pipe', 'inherit'] })
    t.after(() => { child.kill() })
    const output = once(child.stdout, 'data')
    return Promise.race([output.then(([chunk]) => chunk.toString()), once(child, 'exit').then(([code]) => {
      throw Error('Fixture exited before startup with code ' + code)
    })])
  }
  await writeFile(join(dir, 'theme.css'), ':root { --brand: #123; --experiment: #456; --space: 8px }')
  const port = (await start(['-e', "const s=require('node:http').createServer();s.listen(0,'127.0.0.1',()=>console.log(s.address().port))"])).trim()
  const available = createServer()
  available.listen(0, '127.0.0.1')
  await once(available, 'listening')
  const helperPort = available.address().port
  await new Promise(resolve => available.close(resolve))
  const env = { ...process.env, INSPECTOR_HELPER_PORT: String(helperPort) }
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [helper, state, ...args], { env })).stdout)
  const binding = await cli('bind', port, dir)
  await cli('register-colors', port, 'theme.css', '--brand')
  await cli('register-spacing', port, 'theme.css', '--space')
  const initial = await cli('token-policy', port)
  assert.deepEqual(initial.tokens.map(t => t.name).sort(), ['--brand', '--space'])
  assert.deepEqual(JSON.parse(await readFile(join(state, binding.id + '-tokens.json'))).tokens.map(t => t.verdict), ['use', 'use'])
  await start([helper, state, 'serve'], { env })
  const patch = join(dir, 'verdicts.json')
  await writeFile(patch, JSON.stringify({ expectedRevision: initial.revision,
    tokens: [{ id: initial.tokens.find(t => t.name === '--brand').id, verdict: 'phase-out' }] }))
  const changed = await cli('token-policy', port, patch)
  assert.equal(changed.status.color, 'not-set-up')
  await assert.rejects(cli('token-policy', port, patch), /Token policy changed/)
  const key = (await readFile(join(state, 'pairing-key'), 'utf8')).trim()
  const res = await fetch('http://127.0.0.1:' + helperPort + '/inspector', { method: 'POST',
    headers: { authorization: 'Bearer ' + key }, body: JSON.stringify({ origin: binding.origin, type: 'variablesCatalog' }) })
  assert.equal(res.status, 200)
  const { value } = await res.json()
  assert.equal(value.tokenPolicyRevision, changed.revision)
  assert.equal(value.colorCatalog.configured, false)
  assert.deepEqual(value.spacingCatalog.names, ['--space'])
  assert.deepEqual((await cli('handoff', port)).tokenPolicy, changed)
})
