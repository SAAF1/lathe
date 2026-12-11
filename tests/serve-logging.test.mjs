import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

test('missing optional assets stay silent and unexpected map errors have one sanitized log line', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'private-map-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sock = createServer().listen(0, '127.0.0.1')
  await once(sock, 'listening')
  const { port } = sock.address()
  await new Promise(done => sock.close(done))
  const child = spawn(process.execPath, ['scripts/flow/serve.mjs', dir, String(port), dir])
  const exit = once(child, 'exit')
  t.after(async () => { child.kill(); await exit })
  let logs = ''
  child.stderr.on('data', data => { logs += data })
  await Promise.race([once(child.stdout, 'data'), exit.then(() => { throw Error(logs) })])
  const origin = 'http://127.0.0.1:' + port
  const map = '/__inspector-flow/map.json'
  for (const path of ['/favicon.ico', '/__inspector-flow/previews.json'])
    assert.equal((await fetch(origin + path)).status, 404)
  await writeFile(join(dir, 'map.json'), 'private-content')
  assert.equal((await fetch(origin + map + '?token=private-secret')).status, 500)
  await writeFile(join(dir, 'map.json'), JSON.stringify({ frames: [], origin: 'http://other' }))
  assert.equal((await fetch(origin + map)).status, 500)
  await writeFile(join(dir, 'map.json'), JSON.stringify({ frames: [{ route: '/legacy/' }], origin }))
  assert.equal((await fetch(origin + map)).status, 200)
  child.kill()
  await exit
  assert.deepEqual(logs.split('\n').filter(line => line.startsWith('[serve]')), [
    '[serve] GET ' + map + ': Invalid JSON', '[serve] GET ' + map + ': Map belongs to another app',
    '[serve] Legacy map contains non-canonical routes',
  ])
  assert.doesNotMatch(logs, /private-content|private-secret|private-map-/)
})
