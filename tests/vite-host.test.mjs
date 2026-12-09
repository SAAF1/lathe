import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadVite } from '../scripts/flow/load-vite.mjs'
import { detectProjectEntry, usesReactViteHost } from '../scripts/flow/setup.mjs'

async function app(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'inspector-vite-host-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true })
    await writeFile(join(root, path), typeof content === 'string' ? content : JSON.stringify(content))
  }
  return root
}

test('the shared Vite loader reads Vite 5 CommonJS and Vite 6+ ESM entries alike', async t => {
  // Vite 5's CommonJS entry assigns its functions dynamically, so they only exist on `default`.
  const cjs = await app(t, {
    'package.json': { name: 'vite5-app' },
    'node_modules/vite/package.json': { name: 'vite', version: '5.4.0', main: 'index.cjs' },
    'node_modules/vite/index.cjs': "for (const name of ['createServer', 'build', 'resolveConfig']) module.exports[name] = async () => name + ':cjs'\n",
  })
  const fromCjs = await loadVite(cjs)
  assert.equal(await fromCjs.createServer(), 'createServer:cjs')
  assert.equal(await fromCjs.build(), 'build:cjs')
  assert.equal(await fromCjs.resolveConfig(), 'resolveConfig:cjs')

  const esm = await app(t, {
    'package.json': { name: 'vite8-app' },
    'node_modules/vite/package.json': { name: 'vite', version: '8.0.0', type: 'module', exports: { '.': './index.js' } },
    'node_modules/vite/index.js': "export const createServer = async () => 'createServer:esm'\nexport const build = async () => 'build:esm'\nexport const resolveConfig = async () => 'resolveConfig:esm'\n",
  })
  const fromEsm = await loadVite(esm)
  assert.equal(await fromEsm.createServer(), 'createServer:esm')
  assert.equal(await fromEsm.build(), 'build:esm')

  const none = await app(t, { 'package.json': { name: 'no-vite' } })
  assert.equal(await loadVite(none, { required: false }), null)
  await assert.rejects(loadVite(none), /Could not resolve vite or vite-plus/)
})

test('only a React app with its own vite.config runs in the in-process Vite host', async t => {
  const react = await app(t, {
    'package.json': { dependencies: { react: '19.0.0', 'react-dom': '19.0.0' }, devDependencies: { vite: '7.0.0' } },
    'vite.config.ts': 'export default {}',
  })
  assert.equal(await usesReactViteHost(react), true)
  assert.equal((await detectProjectEntry(react)).reactViteHost, true)

  const peer = await app(t, { 'package.json': { peerDependencies: { 'react-dom': '19.0.0' } }, 'vite.config.mjs': 'export default {}' })
  assert.equal(await usesReactViteHost(peer), true, 'a react-dom peer dependency counts')

  const vue = await app(t, {
    'package.json': { dependencies: { vue: '3.5.0' }, devDependencies: { vite: '7.0.0', '@vitejs/plugin-vue': '5.0.0' } },
    'vite.config.ts': 'export default {}',
  })
  const astro = await app(t, {
    'package.json': { dependencies: { astro: '5.0.0', react: '19.0.0', 'react-dom': '19.0.0' }, devDependencies: { vite: '7.0.0' } },
    'astro.config.mjs': 'export default {}',
  })
  const plain = await app(t, { 'package.json': { devDependencies: { vite: '7.0.0' } }, 'index.html': '<h1>Plain</h1>' })
  for (const [name, root] of [['vue', vue], ['astro', astro], ['plain vite', plain]]) {
    assert.equal(await usesReactViteHost(root), false, name + ' opens through Proxy-Canvas')
    const entry = await detectProjectEntry(root)
    assert.equal(entry.reactViteHost, false, name)
    assert.equal(entry.bundler, 'vite', name + ' is still detected as Vite')
  }
})
