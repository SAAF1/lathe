import { opendir, readFile, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { packageBoundary } from './package-boundary.mjs'
import { observePage } from './page-state.mjs'

const skippedDirs = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.git', 'public'])
const pageFile = /^page\.[jt]sx?$/
const codeFile = /\.[cm]?[jt]sx?$/
const testFile = /(?:\.d|\.stories|\.test|\.spec)\.[cm]?[jt]sx?$/
const surfacePattern = /<((?:Alert)?Dialog|Modal|Sheet|Drawer|Popover|DropdownMenu|ContextMenu|CommandDialog|Tabs)\b|<dialog\b|\bpopover=/g
const edgePatterns = {
  empty: /<(?:\w*Empty\w*|NoResults|NoData)\b|\bisEmpty\b|\bNo [a-z]+ (?:yet|found)\b|\bNothing (?:here|to show)\b/,
  error: /<(?:\w*Error(?:State|Message|Boundary|Alert|Fallback)\w*)\b|\bisError\b|\bcomponentDidCatch\b|\b(?:Something went wrong|Failed to load|Could not load)\b/i,
}
const staticLinkPattern = /\b(?:to|href)\s*=\s*['"`](\/[^'"`$?#\s]*)/g

async function exists(path) {
  return Boolean(await stat(path).catch(() => null))
}

// Nested standalone packages (not workspace members of root) are skipped.
async function walkFiles(root, dir, predicate, out = [], isForeignPackage = null) {
  if (!(await exists(dir))) return out
  isForeignPackage ??= await packageBoundary(root)
  for await (const item of await opendir(dir)) {
    if (item.name.startsWith('.') || skippedDirs.has(item.name)) continue
    const full = join(dir, item.name)
    if (item.isDirectory()) {
      if (!(await isForeignPackage(relative(root, full)))) await walkFiles(root, full, predicate, out, isForeignPackage)
    }
    else if (item.isFile() && predicate(item.name, full)) out.push(full)
  }
  return out
}

function normalizeRoute(path) {
  const clean = ('/' + path.replace(/^\/+|\/+$/g, '')).replace(/\/+/g, '/')
  return clean === '' ? '/' : clean
}

function nextSegmentsToRoute(relDir) {
  const parts = relDir.split(sep).filter(Boolean).filter(part => !/^\([^)]+\)$/.test(part))
  const mapped = parts.map(part => {
    const catchAll = /^\[\[\.\.\.([^\]]+)\]\]$|^\[\.\.\.([^\]]+)\]$/.exec(part)
    if (catchAll) return '$' + (catchAll[1] || catchAll[2])
    const dyn = /^\[([^\]]+)\]$/.exec(part)
    return dyn ? '$' + dyn[1] : part
  })
  return normalizeRoute(mapped.join('/'))
}

async function tanstackRoutes(root) {
  const source = await readFile(join(root, 'src/routeTree.gen.ts'), 'utf8').catch(() => '')
  if (!source) return null
  const routes = [...new Set(Array.from(source.matchAll(/^\s+fullPath:\s*['"]([^'"]+)['"]/gm), match => match[1]))].sort()
  return routes.length ? { router: 'tanstack-router', routes } : null
}

async function nextAppRoutes(root) {
  for (const base of ['app', 'src/app']) {
    const dir = join(root, base)
    if (!(await exists(dir))) continue
    const pages = await walkFiles(root, dir, name => pageFile.test(name))
    if (!pages.length) continue
    const routes = [...new Set(pages.map(file => nextSegmentsToRoute(relative(dir, join(file, '..')))))].sort()
    return { router: 'next-app', routes }
  }
  return null
}

async function nextPagesRoutes(root) {
  for (const base of ['pages', 'src/pages']) {
    const dir = join(root, base)
    if (!(await exists(dir))) continue
    const files = await walkFiles(root, dir, (name, full) => {
      const rel = relative(dir, full)
      return codeFile.test(name) && !testFile.test(name) && !name.startsWith('_') && !rel.startsWith('api' + sep)
    })
    if (!files.length) continue
    const routes = [...new Set(files.map(file => {
      const rel = relative(dir, file).replace(codeFile, '').replace(/(?:^|\/)index$/, '')
      return nextSegmentsToRoute(rel)
    }))].sort()
    return { router: 'next-pages', routes }
  }
  return null
}

async function reactRouterRoutes(root) {
  const srcDir = (await exists(join(root, 'src'))) ? join(root, 'src') : root
  const files = await walkFiles(root, srcDir, name => codeFile.test(name) && !testFile.test(name))
  const found = new Set()
  for (const file of files) {
    const info = await stat(file).catch(() => null)
    if (!info || info.size > 512 * 1024) continue
    const text = await readFile(file, 'utf8')
    if (!text.includes('react-router') && !text.includes('<Route')) continue
    for (const match of text.matchAll(/<Route\b[^>]*\bpath\s*=\s*['"]([^'"]+)['"]/g)) {
      const raw = match[1].trim()
      if (!raw || raw === '*') continue
      found.add(normalizeRoute(raw.replace(/:([a-zA-Z0-9_]+)/g, '$$$1')))
    }
    if (text.includes('createBrowserRouter') || text.includes('createMemoryRouter') || text.includes('useRoutes')) {
      for (const match of text.matchAll(/\bpath\s*:\s*['"](\/[^'"]*)['"]/g)) {
        const raw = match[1].trim()
        if (!raw || raw === '*') continue
        found.add(normalizeRoute(raw.replace(/:([a-zA-Z0-9_]+)/g, '$$$1')))
      }
    }
  }
  return found.size ? { router: 'react-router', routes: [...found].sort() } : null
}

// Next.js file routes apply only to an app that declares next itself or has its
// own next.config. A plain React app may still keep components in src/pages.
async function isNextApp(root) {
  let pkg = null
  try { pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) } catch { /* No readable manifest. */ }
  if (['dependencies', 'devDependencies', 'peerDependencies'].some(field => pkg?.[field]?.next)) return true
  for (const ext of ['js', 'mjs', 'cjs', 'ts']) if (await exists(join(root, 'next.config.' + ext))) return true
  return false
}

export async function discoverRouterRoutes(root) {
  const next = await isNextApp(root)
  return (await tanstackRoutes(root)) ??
    (next ? await nextAppRoutes(root) : null) ??
    (next ? await nextPagesRoutes(root) : null) ??
    (await reactRouterRoutes(root)) ??
    { router: 'unknown', routes: [] }
}

export async function repoRoutes(root) {
  return (await discoverRouterRoutes(root)).routes
}

export async function routeTopology(root) {
  const { router, routes } = await discoverRouterRoutes(root)
  const staticRoutes = routes.filter(route => !route.includes('$'))
  const dynamicRoutes = routes.filter(route => route.includes('$'))
  const known = new Set(routes)
  const srcDir = (await exists(join(root, 'src'))) ? join(root, 'src') :
    (await exists(join(root, 'app'))) ? join(root, 'app') : root
  const files = await walkFiles(root, srcDir, name => codeFile.test(name) && !testFile.test(name))
  const links = new Set()
  const surfaces = []
  const edgeStates = []
  for (const file of files) {
    const info = await stat(file).catch(() => null)
    if (!info || info.size > 512 * 1024) continue
    const text = await readFile(file, 'utf8')
    for (const match of text.matchAll(staticLinkPattern)) {
      const path = normalizeRoute(match[1])
      if (known.has(path)) links.add(path)
    }
    const kinds = new Set()
    for (const match of text.matchAll(surfacePattern)) {
      kinds.add(match[1] ?? (match[0].startsWith('<dialog') ? 'dialog' : 'popover'))
    }
    if (kinds.size) surfaces.push({ source: relative(root, file), kinds: [...kinds].sort() })
    const edges = Object.keys(edgePatterns).filter(kind => edgePatterns[kind].test(text))
    if (edges.length) edgeStates.push({ source: relative(root, file), kinds: edges })
  }
  return {
    router,
    routes,
    staticRoutes,
    dynamicRoutes,
    linkedRoutes: [...links].sort(),
    surfaces: surfaces.sort((a, b) => a.source.localeCompare(b.source)),
    edgeStates: edgeStates.sort((a, b) => a.source.localeCompare(b.source)),
  }
}

export { observePage }

// The one control lookup for saved { role, label, inMain, popup, nth } steps: page-state's
// observePage('control'), the exact search the Canvas replays with. The mapper, Pass 2 previews,
// recapture and the workbench all click through it, so a disabled first row, an uppercase-styled
// label or a hidden shortcut hint can never make them pick different elements.
// Resolves to an ElementHandle, or null when the control is missing or ambiguous.
export async function findTrigger(page, step, { includeHidden = false } = {}) {
  const handle = await page.evaluateHandle(observePage, { mode: 'control', find: step, includeHidden })
  const element = handle.asElement()
  if (!element) await handle.dispose()
  return element
}

// Polls for the step's control for up to `timeout` ms (0 checks once).
export async function waitForTrigger(page, step, { timeout = 0, includeHidden = false } = {}) {
  const deadline = Date.now() + timeout
  for (;;) {
    const element = await findTrigger(page, step, { includeHidden })
    if (element || Date.now() >= deadline) return element
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

// Clicks the step's control as a person would. False when it never appeared; a control that
// re-renders between lookup and click is looked up again.
export async function clickTrigger(page, step, { timeout = 0, clickTimeout = 1500 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const element = await waitForTrigger(page, step, { timeout })
    if (!element) return false
    try {
      await element.click({ timeout: clickTimeout })
      return true
    } catch (error) {
      if (attempt >= 2 || !/not attached|detached/i.test(error.message)) throw error
    } finally {
      await element.dispose().catch(() => {})
    }
  }
}

// Walkthrough actions (fill, select, click by accessible name) use Playwright's role locators,
// which pierce open shadow roots as observePage does. Saved map steps use findTrigger instead.
export function locateTrigger(page, trigger, includeHidden = false) {
  const scope = trigger.inMain ? page.locator('main, [role="main"]').first() : page
  const named = scope.getByRole(trigger.role, { name: trigger.label, exact: true, includeHidden })
  const control = trigger.popup ? named.and(page.locator('button[aria-haspopup]:not(th button), button[popovertarget]:not(th button)')) : named
  return Number.isInteger(trigger.nth) ? control.nth(trigger.nth) : control
}
