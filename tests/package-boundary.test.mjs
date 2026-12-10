import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { discoverComponentCatalog } from '../component-catalog.mjs'
import { scanComponentUsage } from '../scripts/flow/component-usage.mjs'
import { discoverRouterRoutes, routeTopology } from '../scripts/flow/discover.mjs'
import { packageBoundary } from '../scripts/flow/package-boundary.mjs'
import { discoverVariablesCatalog, styleSheets } from '../variables-catalog.mjs'

const button = name => `export function ${name}({ tone }: { tone: 'primary' | 'ghost' }) { return <button className={tone} /> }\n`
const routes = paths => `import { createBrowserRouter } from 'react-router'\nexport const router = createBrowserRouter([${
  paths.map(path => `{ path: '${path}' }`).join(', ')}])\n`

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'package-boundary-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [file, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), typeof content === 'string' ? content : JSON.stringify(content))
  }
  return root
}

async function scan(root) {
  const { definitions } = await discoverComponentCatalog(root)
  const sheets = []
  for await (const sheet of styleSheets(root)) sheets.push(sheet.source)
  return {
    components: definitions.map(item => item.source).sort(),
    sheets: sheets.sort(),
    colors: (await discoverVariablesCatalog(root)).colorCatalog.names,
    routes: (await discoverRouterRoutes(root)).routes,
  }
}

test('the repository root ignores the nested design app and string fixtures in .test.mjs files', async () => {
  const root = process.cwd()
  const { definitions } = await discoverComponentCatalog(root, { includeVisualRoots: true })
  assert.equal(definitions.filter(item => item.source.startsWith('designs/')).length, 0)
  const sheets = []
  for await (const sheet of styleSheets(root)) sheets.push(sheet.source)
  assert.equal(sheets.filter(source => source.startsWith('designs/')).length, 0)
  assert.equal(scanComponentUsage(root).components.filter(item => item.source.startsWith('designs/')).length, 0)
  const topology = await routeTopology(root)
  assert.equal([...topology.surfaces, ...topology.edgeStates].filter(item => /\.test\.mjs$|^designs\//.test(item.source)).length, 0)
  const isForeign = await packageBoundary(root)
  assert.equal(await isForeign('.'), false)
})

test('opening the nested design app directly still scans its own routes, components and tokens', async () => {
  const app = join(process.cwd(), 'designs/shadcn-admin')
  assert.ok((await discoverRouterRoutes(app)).routes.includes('/settings'))
  assert.ok((await discoverComponentCatalog(app)).definitions.length > 0)
  assert.ok((await discoverVariablesCatalog(app)).colorCatalog.names.length > 0)
})

test('a standalone nested package is skipped while folders named examples or docs without a manifest stay', async t => {
  const root = await fixture(t, {
    'package.json': { name: 'app', dependencies: { react: '19.0.0', 'react-router': '7.0.0' } },
    'src/router.tsx': routes(['/', '/docs']),
    'src/ui/button.tsx': button('Button'),
    'src/theme.css': ':root { --brand: #112233; }\n',
    'src/examples/card.tsx': button('ExampleCard'),
    'docs/notes.css': ':root { --docs-accent: #445566; }\n',
    'src/entry/package.json': { name: 'EntryButton', private: true, main: './index.tsx' },
    'src/entry/index.tsx': button('EntryButton'),
    'src/fixtures.test.mjs': "export const route = { path: '/from-test' }\nconst router = createBrowserRouter([])\n",
    'examples/demo/package.json': { name: 'demo', dependencies: { react: '19.0.0' } },
    'examples/demo/src/router.tsx': routes(['/demo-only']),
    'examples/demo/src/demo-button.tsx': button('DemoButton'),
    'examples/demo/src/demo.css': ':root { --demo: #ff0000; }\n',
  })
  const result = await scan(root)
  assert.deepEqual(result.components, ['src/entry/index.tsx', 'src/examples/card.tsx', 'src/ui/button.tsx'])
  assert.deepEqual(result.sheets, ['docs/notes.css', 'src/theme.css'])
  assert.deepEqual(result.colors, ['--brand', '--docs-accent'])
  assert.deepEqual(result.routes, ['/', '/docs'])
})

test('Next.js routes under app/docs and app/examples are kept', async t => {
  const root = await fixture(t, {
    'package.json': { dependencies: { next: '15.0.0', react: '19.0.0' } },
    'app/page.tsx': 'export default function Home() { return <main /> }',
    'app/docs/page.tsx': 'export default function Docs() { return <main /> }',
    'app/examples/page.tsx': 'export default function Examples() { return <main /> }',
  })
  assert.deepEqual((await discoverRouterRoutes(root)).routes, ['/', '/docs', '/examples'])
})

for (const [label, manifest] of [
  ['package.json workspaces array', { 'package.json': { name: 'mono', private: true, workspaces: ['packages/*'] } }],
  ['package.json brace workspaces', { 'package.json': { name: 'mono', private: true, workspaces: ['{apps,packages}/*'] } }],
  ['package.json workspaces.packages with zero-folder **', { 'package.json': { name: 'mono', private: true, workspaces: { packages: ['packages/**/ui'] } } }],
  ['pnpm-workspace.yaml indented', { 'package.json': { name: 'mono', private: true }, 'pnpm-workspace.yaml': "packages:\n  - 'packages/*' # kit\n  - \"!packages/legacy\"\n" }],
  ['pnpm-workspace.yaml unindented', { 'package.json': { name: 'mono', private: true }, 'pnpm-workspace.yaml': "\"packages\":\n# comment inside list\n- 'packages/*'\n" }],
  ['pnpm-workspace.yaml inline', { 'package.json': { name: 'mono', private: true }, 'pnpm-workspace.yaml': "packages: ['packages/*']\n" }],
]) {
  test(`a monorepo declared by ${label} keeps workspace packages and skips undeclared ones`, async t => {
    const root = await fixture(t, {
      ...manifest,
      'packages/ui/package.json': { name: '@mono/ui', peerDependencies: { react: '^19.0.0' } },
      'packages/ui/src/button.tsx': button('Button'),
      'packages/ui/src/theme.css': ':root { --brand: #112233; }\n',
      'examples/demo/package.json': { name: 'demo', dependencies: { react: '19.0.0' } },
      'examples/demo/src/demo-button.tsx': button('DemoButton'),
      'examples/demo/src/demo.css': ':root { --demo: #ff0000; }\n',
    })
    const result = await scan(root)
    assert.deepEqual(result.components, ['packages/ui/src/button.tsx'])
    assert.deepEqual(result.colors, ['--brand'])
  })
}

test('a negated pnpm workspace pattern removes that package from scope', async t => {
  const root = await fixture(t, {
    'package.json': { name: 'mono', private: true },
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n  - '!packages/legacy'\n",
    'packages/ui/package.json': { name: '@mono/ui', dependencies: { react: '19.0.0' } },
    'packages/ui/button.tsx': button('Button'),
    'packages/legacy/package.json': { name: '@mono/legacy', dependencies: { react: '19.0.0' } },
    'packages/legacy/old-button.tsx': button('OldButton'),
  })
  assert.deepEqual((await scan(root)).components, ['packages/ui/button.tsx'])
})
