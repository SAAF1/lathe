import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { promisify } from 'node:util'
import { inspectorModules } from '../extension/inspector-modules.js'
import { outerStorageKeys, rewriteAssets } from '../scripts/flow/nested-assets.mjs'
import { assets } from '../scripts/flow/workspace-assets.mjs'

const exec = promisify(execFile)
const sha = data => createHash('sha256').update(data).digest('hex')

// Serves every workspace asset in a fresh process with only the given role variables set.
const serveAll = `
const { assets, serveWorkspaceAsset } = await import('./scripts/flow/workspace-assets.mjs')
const { flowPath } = await import('./scripts/flow/flow-path.mjs')
const { outerStorageKeys } = await import('./scripts/flow/nested-assets.mjs')
const { createHash } = await import('node:crypto')
const out = {}
for (const name of [...assets.keys(), 'variant-runtime.mjs']) {
  let body
  serveWorkspaceAsset(flowPath + name, { writeHead: () => ({ end: data => { body = Buffer.from(data) } }) })
  const text = body.toString()
  out[name] = { sha: createHash('sha256').update(body).digest('hex'), flow: text.includes('/__inspector-flow/'),
    namespace: text.includes('LocalhostInspector'), chrome: text.includes('localhost-inspector'), closedPanel: text.includes("host.attachShadow({ mode: 'closed' })"),
    openPanel: text.includes("host.attachShadow({ mode: 'open' })"), innerMarker: text.includes("host.setAttribute('data-lathe-inner', '')"), unprefixedKeys: outerStorageKeys.filter(key => text.includes("'" + key + "'")) }
}
console.log(JSON.stringify({ flowPath, out }))
`
async function served(roleEnv) {
  const env = { ...process.env }
  for (const name of ['INSPECTOR_FLOW_PATH', 'LATHE_INNER_OPEN_SHADOW', 'LATHE_INNER_PUBLIC_ORIGIN']) delete env[name]
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', serveAll], { env: { ...env, ...roleEnv }, maxBuffer: 8e6 })
  return JSON.parse(stdout)
}

test('a normal launch serves every workspace asset byte-identical to its file, with a closed panel', async () => {
  const { flowPath, out } = await served({})
  assert.equal(flowPath, '/__inspector-flow/')
  for (const [name, [file]] of assets) assert.equal(out[name].sha, sha(await readFile(new URL('../scripts/flow/' + file, import.meta.url))), name)
  const runtime = await Promise.all(inspectorModules.filter(file => file !== 'bridge.js').map(file => readFile(new URL('../extension/' + file, import.meta.url), 'utf8')))
  assert.equal(out['variant-runtime.mjs'].sha, sha(runtime.join('\n;\n')))
  assert.equal(out['variant-runtime.mjs'].closedPanel, true)
  assert.deepEqual(Object.keys(out).filter(name => out[name].innerMarker), [], 'only Inner Lathe marks its panel host')
})

test('Outer Lathe serves its assets under its own path, namespace, chrome ids and storage keys', async () => {
  const { flowPath, out } = await served({ INSPECTOR_FLOW_PATH: '/__lathe-outer/' })
  assert.equal(flowPath, '/__lathe-outer/')
  const leaks = Object.entries(out).filter(([, asset]) => asset.flow || asset.namespace || asset.chrome || asset.unprefixedKeys.length)
  assert.deepEqual(leaks, [])
  // Outer's own panel stays closed.
  assert.equal(out['variant-runtime.mjs'].closedPanel, true)
  assert.ok(outerStorageKeys.length)
})

test('Inner Lathe opens only its panel shadow root and needs an exact pinned loopback origin', async () => {
  const normal = (await served({})).out
  const { out } = await served({ LATHE_INNER_OPEN_SHADOW: '1', LATHE_INNER_PUBLIC_ORIGIN: 'http://127.0.0.1:5485' })
  assert.equal(out['variant-runtime.mjs'].openPanel, true)
  assert.equal(out['variant-runtime.mjs'].closedPanel, false)
  assert.deepEqual(Object.keys(out).filter(name => out[name].innerMarker), ['variant-runtime.mjs'], 'Inner marks its own panel host')
  const changed = Object.keys(out).filter(name => out[name].sha !== normal[name].sha).sort()
  assert.deepEqual(changed, ['variant-runtime.mjs', 'workspace-sidebar.mjs', 'workspace.mjs'])

  for (const origin of [undefined, 'http://example.com:5485', 'http://127.0.0.1:5485/', 'http://user@127.0.0.1:5485', 'https://127.0.0.1:5485']) {
    await assert.rejects(served({ LATHE_INNER_OPEN_SHADOW: '1', ...(origin && { LATHE_INNER_PUBLIC_ORIGIN: origin }) }), /LATHE_INNER_PUBLIC_ORIGIN/, String(origin))
  }
  await assert.rejects(served({ INSPECTOR_FLOW_PATH: '/Outer/' }), /INSPECTOR_FLOW_PATH/)
  await assert.rejects(served({ INSPECTOR_FLOW_PATH: '/__lathe-outer/', LATHE_INNER_OPEN_SHADOW: '1', LATHE_INNER_PUBLIC_ORIGIN: 'http://127.0.0.1:5485' }), /either Outer Lathe/)
})

test('a nested rewrite fails loudly when its source text no longer matches', () => {
  const files = () => new Map([['a.mjs', { type: 'text/javascript', data: Buffer.from("const key = 'old'") }], ['b.css', { type: 'text/css', data: Buffer.from('p{}') }]])
  assert.throws(() => rewriteAssets(files(), [{ from: "'old'", to: "'new'", requiredIn: ['b.css'] }]), /no longer matches b\.css/)
  assert.throws(() => rewriteAssets(files(), [{ from: "'gone'", to: "'new'", requiredIn: [] }]), /matched no served asset/)
  const twice = new Map([['a.mjs', { type: 'text/javascript', data: Buffer.from('x x') }]])
  assert.throws(() => rewriteAssets(twice, [{ from: 'x', to: 'y', requiredIn: ['a.mjs'], once: true }]), /matched 2 times/)
  const ok = files()
  rewriteAssets(ok, [{ from: "'old'", to: "'new'", requiredIn: ['a.mjs'] }])
  assert.equal(ok.get('a.mjs').data, "const key = 'new'")
})
