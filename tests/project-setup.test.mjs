import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { discoverRouterRoutes, routeTopology } from '../scripts/flow/discover.mjs'
import { discoverProjectSetup, resolveWebAppRoot } from '../scripts/flow/setup.mjs'

test('setup auto-detects monorepo web app, traces @import official styles, and separates primitives', async t => {
  const root = await mkdtemp(join(tmpdir(), 'setup-monorepo-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "apps/*"\n')
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'acme-mono', packageManager: 'pnpm@10.0.0' }))
  await mkdir(join(root, 'apps/mobile'), { recursive: true })
  await writeFile(join(root, 'apps/mobile/package.json'), JSON.stringify({ name: 'mobile', dependencies: { 'react-native': '0.79.0' } }))
  await mkdir(join(root, 'apps/web/src/styles'), { recursive: true })
  await mkdir(join(root, 'apps/web/src/components/ui'), { recursive: true })
  await mkdir(join(root, 'apps/web/src/features'), { recursive: true })
  await writeFile(join(root, 'apps/web/package.json'), JSON.stringify({
    name: 'web', dependencies: { react: '19.0.0', 'react-dom': '19.0.0' }, devDependencies: { vite: '6.0.0' },
  }))
  await writeFile(join(root, 'apps/web/index.html'), '<!doctype html>')
  await writeFile(join(root, 'apps/web/components.json'), JSON.stringify({
    tailwind: { css: 'src/styles/index.css' }, aliases: { ui: '@/components/ui' },
  }))
  await writeFile(join(root, 'apps/web/tsconfig.json'), JSON.stringify({
    compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } },
  }))
  await writeFile(join(root, 'apps/web/src/styles/index.css'), "@import './theme.css';\n")
  await writeFile(join(root, 'apps/web/src/styles/theme.css'), ':root { --brand: #112233; --space-md: 16px; }\n')
  await writeFile(join(root, 'apps/web/src/features/rogue.css'), ':root { --rogue: #ff0000; }\n')
  await writeFile(join(root, 'apps/web/src/components/ui/button.tsx'),
    "export function Button({ tone }: { tone: 'primary' | 'ghost' }) { return <button data-slot='button' className={tone} /> }\n")
  await writeFile(join(root, 'apps/web/src/features/modal.tsx'),
    "export function BillingView({ open }: { open?: boolean }) { return <section>{open && <Dialog>Hi</Dialog>}</section> }\n")

  const setup = await discoverProjectSetup(root)
  assert.equal(setup.isMonorepo, true)
  assert.equal(setup.appRelative, 'apps/web')
  assert.equal(setup.bundler, 'vite')
  assert.deepEqual(setup.official.styleSheets.sort(), ['src/styles/index.css', 'src/styles/theme.css'])
  assert.deepEqual(setup.official.componentDirs, ['src/components/ui'])
  assert.equal(setup.discovery.components.officialPrimitives, 1)
  assert.equal(setup.discovery.components.featureComponents, 1)
  assert.equal(setup.discovery.routes.surfaceFiles, 1)
})

test('router discovery supports Next.js App Router, Next.js Pages Router, and React Router', async t => {
  const nextApp = await mkdtemp(join(tmpdir(), 'routes-next-app-'))
  const nextPages = await mkdtemp(join(tmpdir(), 'routes-next-pages-'))
  const reactRouter = await mkdtemp(join(tmpdir(), 'routes-react-router-'))
  t.after(async () => {
    await Promise.all([nextApp, nextPages, reactRouter].map(dir => rm(dir, { recursive: true, force: true })))
  })

  await writeFile(join(nextApp, 'package.json'), JSON.stringify({ dependencies: { next: '15.0.0', react: '19.0.0' } }))
  await mkdir(join(nextApp, 'src/app/(marketing)/pricing'), { recursive: true })
  await mkdir(join(nextApp, 'src/app/projects/[projectId]'), { recursive: true })
  await writeFile(join(nextApp, 'src/app/page.tsx'), 'export default function Home() { return <main /> }')
  await writeFile(join(nextApp, 'src/app/(marketing)/pricing/page.tsx'), 'export default function Pricing() { return <main /> }')
  await writeFile(join(nextApp, 'src/app/projects/[projectId]/page.tsx'), 'export default function Project() { return <main /> }')
  assert.deepEqual(await discoverRouterRoutes(nextApp), {
    router: 'next-app', routes: ['/', '/pricing', '/projects/$projectId'],
  })

  // An app folder with its own next.config counts, even without a manifest.
  await writeFile(join(nextPages, 'next.config.mjs'), 'export default {}')
  await mkdir(join(nextPages, 'pages/api'), { recursive: true })
  await mkdir(join(nextPages, 'pages/users'), { recursive: true })
  await writeFile(join(nextPages, 'pages/index.tsx'), '')
  await writeFile(join(nextPages, 'pages/_app.tsx'), '')
  await writeFile(join(nextPages, 'pages/api/health.ts'), '')
  await writeFile(join(nextPages, 'pages/users/[id].tsx'), '')
  assert.deepEqual(await discoverRouterRoutes(nextPages), {
    router: 'next-pages', routes: ['/', '/users/$id'],
  })

  await mkdir(join(reactRouter, 'src'), { recursive: true })
  await writeFile(join(reactRouter, 'src/App.tsx'), `
    import { Routes, Route, Link } from 'react-router-dom'
    export function App() {
      return <Routes><Route path="/" element={<Home />} /><Route path="/teams/:teamId" element={<Team />} /></Routes>
    }
  `)
  const topo = await routeTopology(reactRouter)
  assert.equal(topo.router, 'react-router')
  assert.deepEqual(topo.staticRoutes, ['/'])
  assert.deepEqual(topo.dynamicRoutes, ['/teams/$teamId'])
})

test('a non-Next React app keeping screens in src/pages is not read as Next.js file routes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'routes-not-next-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'src/pages'), { recursive: true })
  await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { react: '19.0.0', 'react-dom': '19.0.0', 'react-router-dom': '7.0.0' } }))
  await writeFile(join(root, 'src/pages/Dashboard.tsx'), 'export function Dashboard() { return <main /> }')
  await writeFile(join(root, 'src/pages/Settings.tsx'), 'export function Settings() { return <main /> }')
  await writeFile(join(root, 'src/App.tsx'), `
    import { Routes, Route } from 'react-router-dom'
    export function App() { return <Routes><Route path="/" element={<Dashboard />} /><Route path="/settings" element={<Settings />} /></Routes> }
  `)
  assert.deepEqual(await discoverRouterRoutes(root), { router: 'react-router', routes: ['/', '/settings'] })
  // A workspace root that declares next does not make this app a Next.js app.
  const workspace = await mkdtemp(join(tmpdir(), 'routes-not-next-ws-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  await writeFile(join(workspace, 'package.json'), JSON.stringify({ devDependencies: { next: '15.0.0' } }))
  await mkdir(join(workspace, 'web/src/pages'), { recursive: true })
  await writeFile(join(workspace, 'web/package.json'), JSON.stringify({ dependencies: { 'react-dom': '19.0.0' } }))
  await writeFile(join(workspace, 'web/src/pages/Home.tsx'), 'export const Home = () => null')
  assert.equal((await discoverRouterRoutes(join(workspace, 'web'))).router, 'unknown')
})

test("a single root app listed as pnpm workspace '.' is one app, not a monorepo collision", async t => {
  const root = await mkdtemp(join(tmpdir(), 'setup-root-workspace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'pnpm-workspace.yaml'),
    "packages:\n  - '.'\n\nonlyBuiltDependencies:\n  - esbuild\n  - src\nignoredBuiltDependencies: ['sharp']\n")
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'dashboard', dependencies: { next: '15.0.0', react: '19.0.0', 'react-dom': '19.0.0' } }))
  await mkdir(join(root, 'src/app'), { recursive: true })
  await writeFile(join(root, 'src/app/page.tsx'), 'export default function Home() { return <main /> }')

  const entry = await resolveWebAppRoot(root)
  assert.equal(entry.isMonorepo, false)
  assert.equal(entry.appRelative, '.')
  assert.deepEqual(entry.candidates.map(candidate => candidate.path), ['.'])
  const setup = await discoverProjectSetup(root)
  assert.equal(setup.isMonorepo, false)
  assert.equal(setup.appRelative, '.')
})

test('a pnpm monorepo still picks its web app when other YAML lists and a root entry are present', async t => {
  const root = await mkdtemp(join(tmpdir(), 'setup-pnpm-lists-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'pnpm-workspace.yaml'),
    "packages: ['.', 'apps/*'] # root tooling plus apps\nonlyBuiltDependencies:\n  - tools\n")
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'acme-mono' }))
  await mkdir(join(root, 'tools'))
  await writeFile(join(root, 'tools/package.json'), JSON.stringify({ name: 'tools', dependencies: { 'react-dom': '19.0.0' } }))
  await mkdir(join(root, 'apps/web'), { recursive: true })
  await mkdir(join(root, 'apps/docs'), { recursive: true })
  await writeFile(join(root, 'apps/web/package.json'), JSON.stringify({ name: 'web', dependencies: { 'react-dom': '19.0.0' }, devDependencies: { vite: '6.0.0' } }))
  await writeFile(join(root, 'apps/web/index.html'), '<!doctype html>')
  await writeFile(join(root, 'apps/docs/package.json'), JSON.stringify({ name: 'docs', dependencies: { 'react-dom': '19.0.0' } }))

  const entry = await resolveWebAppRoot(root)
  assert.equal(entry.isMonorepo, true)
  assert.equal(entry.appRelative, 'apps/web')
  assert.deepEqual(entry.candidates.map(candidate => candidate.path), ['apps/web', 'apps/docs'])
})

test('a pnpm workspace file with unindented list items under packages: still finds apps', async t => {
  const root = await mkdtemp(join(tmpdir(), 'setup-pnpm-unindented-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'pnpm-workspace.yaml'), "packages:\n- 'apps/*'\nonlyBuiltDependencies:\n- esbuild\n")
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'acme-unindented' }))
  await mkdir(join(root, 'apps/web'), { recursive: true })
  await writeFile(join(root, 'apps/web/package.json'), JSON.stringify({ name: 'web', dependencies: { 'react-dom': '19.0.0' }, devDependencies: { vite: '6.0.0' } }))
  await writeFile(join(root, 'apps/web/index.html'), '<!doctype html>')

  const entry = await resolveWebAppRoot(root)
  assert.equal(entry.isMonorepo, true)
  assert.equal(entry.appRelative, 'apps/web')
  assert.deepEqual(entry.candidates.map(candidate => candidate.path), ['apps/web'])
})
