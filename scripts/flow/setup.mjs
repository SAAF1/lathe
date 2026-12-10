// Deterministic repo onboarding: detect web app root, official styles/components, routes & tests.
import { opendir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { discoverComponentCatalog } from '../../component-catalog.mjs'
import { extractCssTokens } from '../../css-tokens.mjs'
import { styleSheets } from '../../variables-catalog.mjs'
import { routeTopology } from './discover.mjs'

const ignoredDirs = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.git', 'vendor'])

async function readJson(path) {
  try {
    const raw = await readFile(path, 'utf8')
    const clean = raw.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '').replace(/,\s*([}\]])/g, '$1')
    return JSON.parse(clean)
  } catch { return null }
}

async function exists(path) {
  return Boolean(await stat(path).catch(() => null))
}

async function expandWorkspacePatterns(repoRoot) {
  const patterns = new Set()
  const pkg = await readJson(join(repoRoot, 'package.json'))
  const ws = Array.isArray(pkg?.workspaces) ? pkg.workspaces : pkg?.workspaces?.packages
  if (Array.isArray(ws)) for (const item of ws) patterns.add(item)
  const pnpmWs = await readFile(join(repoRoot, 'pnpm-workspace.yaml'), 'utf8').catch(() => '')
  for (const item of pnpmPackagePatterns(pnpmWs)) patterns.add(item)
  const dirs = new Set()
  for (const raw of patterns) {
    if (!raw || raw.startsWith('!')) continue
    const clean = raw.replace(/^\.\//, '').replace(/\/+$/, '')
    if (clean.endsWith('/*')) {
      const parent = join(repoRoot, clean.slice(0, -2))
      if (!(await exists(parent))) continue
      for await (const entry of await opendir(parent)) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) dirs.add(join(parent, entry.name))
      }
    } else {
      const full = join(repoRoot, clean)
      if ((await stat(full).catch(() => null))?.isDirectory()) dirs.add(full)
    }
  }
  // A workspace entry for the repo itself ('.') is the root app, which is always scored separately.
  dirs.delete(repoRoot)
  return [...dirs].sort()
}

const unquote = item => item.trim().replace(/^(['"])(.*)\1$/, '$2').trim()

// Only the list under the top-level `packages:` key names workspaces; other lists such as
// onlyBuiltDependencies hold package names. Accepts block items or an inline [..] list.
export function pnpmPackagePatterns(yaml) {
  const patterns = []
  let inPackages = false
  for (const line of yaml.split(/\r?\n/)) {
    const text = line.replace(/\s+#.*$|^#.*$/, '')
    if (!text.trim()) continue
    const key = /^(['"]?)([\w-]+)\1\s*:\s*(.*)$/.exec(text)
    if (key) {
      inPackages = key[2] === 'packages'
      const inline = inPackages && /^\[(.*)\]$/.exec(key[3].trim())
      if (inline) patterns.push(...inline[1].split(',').map(unquote).filter(Boolean))
      continue
    }
    const item = inPackages && /^\s*-\s*(.+)$/.exec(text)
    if (item) patterns.push(unquote(item[1]))
  }
  return patterns
}

async function scoreWebCandidate(dir, repoRoot) {
  const pkg = await readJson(join(dir, 'package.json'))
  const deps = { ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) }
  const rel = relative(repoRoot, dir) || '.'
  const name = rel.split(/[\\/]/).at(-1)
  let score = 0
  if (deps['react-native'] || deps.expo) score -= 12
  if (deps['react-dom'] || deps.next) score += 5
  if (await exists(join(dir, 'index.html'))) score += 3
  const config = await configBundler(dir)
  if (config || deps.parcel || deps.webpack) score += 3
  if (await exists(join(dir, 'components.json'))) score += 2
  if (await exists(join(dir, 'src/routeTree.gen.ts')) || await exists(join(dir, 'app')) || await exists(join(dir, 'src/app'))) score += 2
  if (/^(?:web|app|frontend|client)$/.test(name)) score += 2
  if (/^(?:marketing|docs|landing|mobile|desktop|server)$/.test(name)) score -= 2
  return { dir, relative: rel, name: pkg?.name ?? name, score, pkg }
}

export async function resolveWebAppRoot(repoRoot) {
  const root = resolve(repoRoot)
  const workspaces = await expandWorkspacePatterns(root)
  const rootScore = await scoreWebCandidate(root, root)
  if (!workspaces.length) {
    return {
      repoRoot: root, appRoot: root, appRelative: '.', isMonorepo: false,
      candidates: [{ path: rootScore.relative, name: rootScore.name, score: rootScore.score }],
    }
  }
  const scored = [rootScore, ...(await Promise.all(workspaces.map(dir => scoreWebCandidate(dir, root))))]
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.relative.localeCompare(b.relative))
  const chosen = scored[0] ?? rootScore
  return {
    repoRoot: root,
    appRoot: chosen.dir,
    appRelative: chosen.relative,
    isMonorepo: true,
    candidates: scored.map(({ relative: rel, name, score }) => ({ path: rel, name, score })),
  }
}

export function candidateList(entry) {
  return 'Multiple web apps found in ' + entry.repoRoot + ':\n' +
    entry.candidates.map(candidate => '  ' + candidate.path).join('\n')
}

function resolveAliasPath(alias, tsconfig) {
  if (!alias) return null
  const paths = tsconfig?.compilerOptions?.paths ?? {}
  const baseUrl = tsconfig?.compilerOptions?.baseUrl ?? '.'
  for (const [pattern, targets] of Object.entries(paths)) {
    if (!Array.isArray(targets) || !targets.length) continue
    const star = pattern.indexOf('*')
    const prefix = star >= 0 ? pattern.slice(0, star) : pattern
    const suffix = star >= 0 ? pattern.slice(star + 1) : ''
    if (star < 0 ? alias === prefix : alias.startsWith(prefix) && alias.endsWith(suffix)) {
      const inner = star < 0 ? '' : alias.slice(prefix.length, alias.length - suffix.length)
      return join(baseUrl, targets[0].replace('*', inner)).replace(/^\.\//, '')
    }
  }
  return alias.replace(/^\.\//, '')
}

async function configBundler(dir) {
  const files = await readdir(dir)
  if (files.includes('.parcelrc')) return 'parcel'
  for (const name of ['next', 'webpack', 'vite']) {
    if (files.some(file => file.startsWith(name + '.config.'))) return name
  }
}

async function detectBundler(dir, pkg) {
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies }
  const config = await configBundler(dir)
  if (config && config !== 'vite') return config
  if (deps['vite-plus'] || /\bvp\s+(?:dev|build)\b/.test(Object.values(pkg?.scripts ?? {}).join(' '))) return 'vite-plus'
  return config || ['next', 'parcel', 'webpack', 'vite'].find(name => deps[name])
}

// The in-process host compiles JSX with React-only tooling through the app's own
// Vite config. Any other app (Vue, Svelte, Astro, plain Vite) opens through Proxy-Canvas.
export async function usesReactViteHost(appRoot) {
  const files = await readdir(appRoot).catch(() => [])
  if (!files.some(file => /^vite\.config\.[cm]?[jt]s$/.test(file))) return false
  const pkg = await readJson(join(appRoot, 'package.json'))
  return ['dependencies', 'devDependencies', 'peerDependencies'].some(field => Boolean(pkg?.[field]?.['react-dom']))
}

export async function detectProjectEntry(repoRoot, selectedApp, detected) {
  const workspace = detected ?? await resolveWebAppRoot(repoRoot)
  const root = workspace.repoRoot
  const appRoot = selectedApp ?? workspace.appRoot
  const appPkg = await readJson(join(appRoot, 'package.json'))
  const rootPkg = appRoot === root ? appPkg : await readJson(join(root, 'package.json'))
  const bundler = await detectBundler(appRoot, appPkg) ||
    (appRoot !== root && await detectBundler(root, rootPkg)) || 'unknown'
  const hasModules = async dir => (await stat(join(dir, 'node_modules')).catch(() => null))?.isDirectory()
  const hasNodeModules = Boolean(await hasModules(appRoot) || (appRoot !== root && await hasModules(root)))
  return { ...workspace, appRoot, appRelative: relative(root, appRoot) || '.', bundler, reactViteHost: await usesReactViteHost(appRoot),
    hasNodeModules, packageManager: rootPkg?.packageManager ?? appPkg?.packageManager }
}

async function countStateSuites(appRoot) {
  const counts = { browserTests: 0, playwrightSpecs: 0, stories: 0 }
  async function walk(dir) {
    for await (const item of await opendir(dir)) {
      if (item.name.startsWith('.') || ignoredDirs.has(item.name)) continue
      const full = join(dir, item.name)
      if (item.isDirectory()) await walk(full)
      else if (item.isFile()) {
        if (/\.browser\.test\.[jt]sx?$/.test(item.name)) counts.browserTests++
        else if (/\.spec\.[jt]sx?$/.test(item.name)) counts.playwrightSpecs++
        else if (/\.stories\.[jt]sx?$/.test(item.name)) counts.stories++
      }
    }
  }
  await walk(appRoot)
  return counts
}

async function collectOfficialCssGraph(appRoot, seeds) {
  const visited = new Set(), queue = [...seeds]
  while (queue.length) {
    const rel = queue.shift().replace(/^\.\//, '')
    if (visited.has(rel)) continue
    const full = resolve(appRoot, rel)
    if (!full.startsWith(appRoot + '/') && full !== appRoot) continue
    const css = await readFile(full, 'utf8').catch(() => null)
    if (css === null) continue
    visited.add(rel)
    for (const match of css.matchAll(/@import\s+(?:url\()?['"](\.[^'"]+)['"]\)?/g)) {
      const target = match[1].endsWith('.css') ? match[1] : match[1] + '.css'
      const next = relative(appRoot, resolve(dirname(full), target))
      if (!next.startsWith('..')) queue.push(next)
    }
  }
  return visited
}

export async function discoverProjectSetup(repoRoot) {
  const workspace = await detectProjectEntry(repoRoot)
  const { appRoot, bundler } = workspace
  const [rootPkg, appPkg, componentsJson, tsconfig] = await Promise.all([
    readJson(join(workspace.repoRoot, 'package.json')),
    readJson(join(appRoot, 'package.json')),
    readJson(join(appRoot, 'components.json')),
    readJson(join(appRoot, 'tsconfig.json')),
  ])

  const seedCss = componentsJson?.tailwind?.css ? [componentsJson.tailwind.css] : []
  const officialStyleCandidates = await collectOfficialCssGraph(appRoot, seedCss)
  const styleSheetsSummary = []
  for await (const { source, css } of styleSheets(appRoot)) {
    const tokens = extractCssTokens(css)
    const total = tokens.colorCatalog.length + tokens.spacingCatalog.length +
      tokens.textStyleCatalog.length + tokens.typographyScale.families.length + tokens.typographyScale.sizes.length
    if (!total && !officialStyleCandidates.has(source)) continue
    styleSheetsSummary.push({
      source,
      recommendedOfficial: officialStyleCandidates.has(source),
      themeColors: tokens.themeColors.length,
      totalColors: tokens.colorCatalog.length,
      spacing: tokens.spacingCatalog.length,
      textStyles: tokens.textStyleCatalog.length,
      typographyScale: {
        families: tokens.typographyScale.families.length,
        sizes: tokens.typographyScale.sizes.length,
      },
    })
  }
  styleSheetsSummary.sort((a, b) => Number(b.recommendedOfficial) - Number(a.recommendedOfficial) || b.totalColors - a.totalColors)

  const officialDirs = new Set()
  const uiAlias = resolveAliasPath(componentsJson?.aliases?.ui, tsconfig)
  if (uiAlias && await exists(join(appRoot, uiAlias))) officialDirs.add(uiAlias)
  for (const fallback of ['src/components/ui', 'components/ui', 'src/ui']) {
    if (await exists(join(appRoot, fallback))) officialDirs.add(fallback)
  }
  const dirList = [...officialDirs].sort()
  const components = await discoverComponentCatalog(appRoot, { officialDirs: dirList })
  const primitives = components.definitions.filter(d => d.role === 'primitive')
  const topology = await routeTopology(appRoot)
  const suites = await countStateSuites(appRoot)

  return {
    version: 1,
    repoRoot: workspace.repoRoot,
    appRoot,
    appRelative: workspace.appRelative,
    isMonorepo: workspace.isMonorepo,
    workspaceCandidates: workspace.candidates,
    bundler,
    packageManager: rootPkg?.packageManager ?? appPkg?.packageManager ?? null,
    nodeEngine: rootPkg?.engines?.node ?? appPkg?.engines?.node ?? null,
    official: {
      styleSheets: styleSheetsSummary.filter(s => s.recommendedOfficial).map(s => s.source),
      componentDirs: dirList,
      ignoredTokens: [],
    },
    discovery: {
      styleSheets: styleSheetsSummary,
      components: {
        total: components.definitions.length,
        officialPrimitives: primitives.length,
        featureComponents: components.definitions.length - primitives.length,
        skippedFiles: components.skippedFiles,
      },
      routes: {
        router: topology.router,
        total: topology.routes.length,
        static: topology.staticRoutes,
        dynamicNeedingSeeds: topology.dynamicRoutes,
        surfaceFiles: topology.surfaces.length,
      },
      stateSuites: suites,
    },
    dynamicRouteSeeds: Object.fromEntries(topology.dynamicRoutes.map(r => [r, null])),
  }
}

export async function writeSetupManifest(repoRoot, outFile) {
  const manifest = await discoverProjectSetup(repoRoot)
  await writeFile(outFile, JSON.stringify(manifest, null, 2) + '\n')
  return manifest
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [repo, outFile] = process.argv.slice(2)
  if (!repo) throw Error('Usage: node scripts/flow/setup.mjs REPO [OUT_JSON]')
  const manifest = outFile ? await writeSetupManifest(repo, outFile) : await discoverProjectSetup(repo)
  console.log(JSON.stringify(manifest, null, 2))
}
