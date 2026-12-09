// Layer 2: Story-free auto-generated Component Matrix for any React + Vite/vite-plus repo.
import { createRequire } from 'node:module'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { discoverComponentCatalog } from '../../component-catalog.mjs'
import { captureContext, captureGuard } from './capture-context.mjs'
import { withoutViteProxy } from './proxy-paths.mjs'
import { captureDataSettings } from './repo-config.mjs'
import { encodeThumb } from './capture-previews.mjs'
import { createAuditCapture, writeAudit } from './capture-variables.mjs'
import { claimFrameId, frameKey } from './frame-id.mjs'
import { componentPreviewSites } from './component-preview-sites.mjs'
import { SPECIMEN_ENTRY, SPECIMEN_PATH, specimenEntryCode, specimenRuntime } from './component-specimen.mjs'
import { discoverProjectSetup } from './setup.mjs'

const VIRTUAL_ENTRY = '/__inspector-components/entry.js'
const MATRIX_PATH = '/__inspector-components'

// combine: false sweeps one option at a time, the compact set a card preview shows.
export function buildVariantCases(definition, maxCases = 36, { combine = true } = {}) {
  const options = Object.entries(definition.options ?? {}).filter(([, vals]) => Array.isArray(vals) && vals.length)
  const defaults = definition.defaults ?? {}
  if (!options.length) return [{ label: 'default', props: { ...defaults } }]
  const totalProduct = options.reduce((acc, [, vals]) => acc * vals.length, 1)
  const cases = []
  if (combine && totalProduct <= Math.min(24, maxCases)) {
    const walk = (index, current, parts) => {
      if (index === options.length) {
        cases.push({ label: parts.join(' · ') || 'default', props: current })
        return
      }
      const [key, vals] = options[index]
      for (const val of vals) walk(index + 1, { ...current, [key]: val }, [...parts, `${key}=${String(val)}`])
    }
    walk(0, { ...defaults }, [])
    return cases
  }
  const seen = new Set()
  const addCase = (label, props) => {
    const sig = JSON.stringify(props)
    if (seen.has(sig) || cases.length >= maxCases) return
    seen.add(sig)
    cases.push({ label, props })
  }
  addCase('default', { ...defaults })
  for (const [key, vals] of options) {
    for (const val of vals) addCase(`${key}=${String(val)}`, { ...defaults, [key]: val })
  }
  return cases
}

export async function buildComponentMatrixSpec(repoRoot, { maxGroups = 48, maxCasesPerComponent = 36 } = {}) {
  const setup = await discoverProjectSetup(repoRoot)
  const { appRoot } = setup
  const officialDirs = setup.official.componentDirs
  const catalog = await discoverComponentCatalog(appRoot, { officialDirs })
  const candidates = officialDirs.length
    ? catalog.definitions.filter(d => d.role === 'primitive')
    : catalog.definitions
  const bySource = new Map()
  for (const def of candidates) {
    if (!bySource.has(def.source)) bySource.set(def.source, [])
    bySource.get(def.source).push({
      name: def.name,
      source: def.source,
      fields: def.fields,
      markers: def.markers,
      hasChildren: def.fields.includes('children'),
      cases: buildVariantCases(def, maxCasesPerComponent),
      specimenCases: buildVariantCases(def, 12, { combine: false }),
    })
  }
  const groups = [...bySource.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(0, maxGroups)
    .map(([source, components]) => ({
      id: source.replace(/^src\/components\/ui\/|^components\/ui\//, '').replace(/\.[jt]sx?$/, ''),
      source,
      components,
    }))
  return {
    appRoot,
    appRelative: setup.appRelative,
    projectName: basename(appRoot),
    styleSheets: setup.official.styleSheets,
    officialDirs,
    groups,
  }
}

function matrixEntryCode(spec) {
  const cssImports = spec.styleSheets.map(sheet => `import ${JSON.stringify('/' + sheet.replace(/^\/+/, ''))};`).join('\n')
  return `
import React, { Component, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
${cssImports}

const SPEC = ${JSON.stringify(spec)};

${specimenRuntime}

function SpecimenCard({ comp, mod }) {
  const Target = mod?.[comp.name];
  if (!isComponent(Target)) return null;
  const Root = findGroupRoot(comp, mod);
  return React.createElement('section', {
    'data-li-specimen': comp.name,
    style: { border: '1px solid rgba(128,128,128,0.22)', borderRadius: 10, padding: 14, display: 'flex', flexDirection: 'column', gap: 10 },
  },
    React.createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 } },
      React.createElement('strong', { style: { fontSize: 13, fontWeight: 600 } }, comp.name),
      React.createElement('span', { style: { fontSize: 11, opacity: 0.6 } }, comp.source + ' · ' + comp.cases.length + ' states')
    ),
    React.createElement('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 } },
      comp.cases.map((item, idx) => React.createElement('div', {
        key: idx,
        style: { display: 'inline-flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' },
      },
        renderCase(comp, Target, Root, item),
        React.createElement('span', { style: { fontSize: 10, opacity: 0.55, fontFamily: 'monospace' } }, item.label)
      ))
    )
  );
}

function MatrixApp() {
  const params = new URLSearchParams(location.search);
  const filterGroup = params.get('group');
  const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
  const groups = filterGroup ? SPEC.groups.filter(g => g.id === filterGroup) : SPEC.groups;
  const [modules, setModules] = useState({});
  const [done, setDone] = useState(false);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.style.colorScheme = theme;
  }, [theme]);

  useEffect(() => {
    let alive = true;
    Promise.all(groups.map(async group => {
      try {
        const mod = await import(/* @vite-ignore */ '/' + group.source.replace(/^\\/+/, ''));
        return [group.source, { mod }];
      } catch (error) {
        return [group.source, { error: String(error?.message || error) }];
      }
    })).then(entries => {
      if (!alive) return;
      setModules(Object.fromEntries(entries));
      setDone(true);
    });
    return () => { alive = false; };
  }, [filterGroup]);

  useEffect(() => {
    if (!done) return;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const rendered = document.querySelectorAll('[data-li-specimen]').length;
      const contextOnly = document.querySelectorAll('[data-li-matrix-context]').length;
      window.__liComponentMatrixReady = { rendered, contextOnly, groups: groups.length, theme };
    }));
  }, [done, theme, groups.length]);

  return React.createElement('main', {
    style: { padding: 24, display: 'flex', flexDirection: 'column', gap: 18, minHeight: '100vh', boxSizing: 'border-box' },
  },
    React.createElement('header', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' } },
      React.createElement('h1', { style: { fontSize: 18, fontWeight: 600, margin: 0 } },
        filterGroup ? ('Component · ' + filterGroup + (theme === 'dark' ? ' (Dark)' : '')) : ('Components (' + groups.length + ')' + (theme === 'dark' ? ' · Dark' : ''))
      ),
      React.createElement('span', { style: { fontSize: 12, opacity: 0.65 } }, SPEC.officialDirs.join(', ') || 'All components')
    ),
    groups.map(group => {
      const loaded = modules[group.source];
      if (!loaded) return React.createElement('div', { key: group.source, style: { fontSize: 12, opacity: 0.5 } }, 'Loading ' + group.id + '…');
      if (loaded.error) return React.createElement('div', { key: group.source, 'data-li-matrix-error': 'true', style: { fontSize: 12, color: '#b91c1c' } }, group.id + ': ' + loaded.error);
      return React.createElement('div', { key: group.source, style: { display: 'flex', flexDirection: 'column', gap: 12 } },
        group.components.map(comp => React.createElement(SpecimenCard, { key: comp.name, comp, mod: loaded.mod }))
      );
    })
  );
}

createRoot(document.getElementById('li-matrix-root')).render(React.createElement(MatrixApp));
`
}

export function componentMatrixPlugin(spec) {
  const pages = new Map([[MATRIX_PATH, [VIRTUAL_ENTRY, 'Components']], [MATRIX_PATH + '/', [VIRTUAL_ENTRY, 'Components']],
    [SPECIMEN_PATH, [SPECIMEN_ENTRY, 'Component specimen']]])
  return {
    name: 'localhost-inspector-component-matrix',
    enforce: 'pre',
    resolveId(id) { if (id === VIRTUAL_ENTRY || id === SPECIMEN_ENTRY) return id },
    load(id) {
      if (id === VIRTUAL_ENTRY) return matrixEntryCode(spec)
      if (id === SPECIMEN_ENTRY) return specimenEntryCode(spec)
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const page = pages.get(req.url?.split('?')[0])
        if (!page) return next()
        const [entry, title] = page
        const root = entry === VIRTUAL_ENTRY ? 'li-matrix-root' : 'li-specimen-root'
        const rawHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><div id="${root}"></div><script type="module" src="${entry}"></script></body></html>`
        const html = await server.transformIndexHtml(req.url, rawHtml)
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html)
      })
    },
  }
}

async function resolveViteCreateServer(appRoot) {
  const localRequire = createRequire(join(appRoot, 'package.json'))
  for (const pkg of ['vite', 'vite-plus']) {
    try {
      const mod = await import(pathToFileURL(localRequire.resolve(pkg)).href)
      if (mod.createServer) return mod.createServer
    } catch { /* Try next bundler package. */ }
  }
  throw Error('Could not resolve vite or vite-plus from ' + appRoot)
}

export async function captureComponentMatrix(repoRoot, canvasDir, options = {}) {
  const { themes = ['light', 'dark'], perGroup = false, maxGroups = 48, viewport = { width: 1440, height: 900 } } = options
  const spec = await buildComponentMatrixSpec(repoRoot, { maxGroups })
  const output = resolve(canvasDir)
  await mkdir(output, { recursive: true })
  const appRoot = await realpath(spec.appRoot)
  const createServer = await resolveViteCreateServer(appRoot)
  const synthetic = (await captureDataSettings(appRoot, options.data ? { data: options.data } : {})).data === 'synthetic'
  const prevCwd = process.cwd()
  process.chdir(appRoot)
  const server = await createServer({
    root: appRoot,
    plugins: [componentMatrixPlugin(spec), componentPreviewSites(appRoot), ...(synthetic ? [withoutViteProxy()] : [])],
    server: { host: '127.0.0.1', port: 0, open: false },
    logLevel: 'silent',
  })
  let browser
  try {
    await server.listen()
    const port = server.httpServer.address().port
    const origin = `http://127.0.0.1:${port}`
    browser = await chromium.launch({ headless: true })
    const guard = synthetic ? await captureGuard(appRoot, origin, options.data ? { data: options.data } : {}) : null
    const context = await captureContext(browser, origin, viewport, 1, { allowSameOriginWebSocket: true, guard })
    const audit = await createAuditCapture(context, appRoot)
    const page = await context.newPage()

    let map = await readFile(join(output, 'map.json'), 'utf8').then(JSON.parse).catch(() => null)
    const existingAudit = await readFile(join(output, 'audit.json'), 'utf8').then(JSON.parse).catch(() => ({ scans: [] }))
    if (!map) {
      map = { projectName: spec.projectName, origin, viewport, frames: [], connections: [], gaps: [], coverage: {} }
    }
    const takenIds = new Set(map.frames.map(f => f.id))
    const targets = perGroup
      ? spec.groups.flatMap(g => themes.map(theme => ({ theme, route: `${MATRIX_PATH}?group=${encodeURIComponent(g.id)}&theme=${theme}`, label: `Component · ${g.id}${theme === 'dark' ? ' (Dark)' : ''}` })))
      : themes.map(theme => ({ theme, route: `${MATRIX_PATH}?theme=${theme}`, label: `Components (${spec.groups.length})${theme === 'dark' ? ' · Dark' : ''}` }))

    const encoder = await context.newPage()
    const results = []
    for (const target of targets) {
      await page.goto(new URL(target.route, origin).href, { waitUntil: 'domcontentloaded', timeout: 25000 })
      const ready = await page.waitForFunction(() => window.__liComponentMatrixReady, undefined, { timeout: 25000 }).then(h => h.jsonValue())
      // A re-run replaces the same matrix screen instead of appending a duplicate.
      const key = frameKey({ scenario: 'component-matrix', route: target.route, theme: target.theme })
      const previous = map.frames.findIndex(item => item.frameKey === key)
      const id = previous >= 0 ? map.frames[previous].id : claimFrameId(key, takenIds)
      const image = id + '.png'
      const thumb = id + '-thumb.webp'
      const png = await page.screenshot({ animations: 'disabled', timeout: 10000 })
      await writeFile(join(output, image), png)
      await encodeThumb(encoder, png, join(output, thumb))
      const frame = { id, frameKey: key, route: target.route, label: target.label, steps: [], checkpoint: [], heading: target.label, image, thumb, theme: target.theme, kind: 'component-matrix' }
      if (previous >= 0) map.frames[previous] = frame
      else map.frames.push(frame)
      const scan = await audit(page, frame, origin).catch(() => null)
      if (scan) existingAudit.scans.push(scan)
      results.push({ id, ...target, ...ready })
    }
    await encoder.close().catch(() => {})
    map.coverage = {
      ...(map.coverage ?? {}),
      componentMatrixGroups: spec.groups.length,
      componentMatrixFrames: results.length,
    }
    await writeAudit(output, existingAudit.scans)
    await writeFile(join(output, 'map.json'), JSON.stringify(map, null, 2))
    return { spec, captured: results }
  } finally {
    process.chdir(prevCwd)
    await browser?.close()
    await server.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [repo, canvasDir, ...flags] = process.argv.slice(2)
  if (!repo || !canvasDir) throw Error('Usage: node scripts/flow/component-matrix.mjs REPO CANVAS_DIR [--per-group] [--themes light,dark]')
  const perGroup = flags.includes('--per-group')
  const themeIdx = flags.indexOf('--themes')
  const themes = themeIdx >= 0 && flags[themeIdx + 1] ? flags[themeIdx + 1].split(',') : ['light', 'dark']
  const { captured } = await captureComponentMatrix(repo, canvasDir, { perGroup, themes })
  console.log('Captured component matrix:', JSON.stringify(captured, null, 2))
}
