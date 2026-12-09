#!/usr/bin/env node
// Multi-dimensional canvas performance benchmark runner.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { generateFixture } from './fixture-gen.mjs'
import { runJourneys } from './journeys.mjs'
import { collectSampledPeakHeapMb, evaluateBudgets, PROFILES, resolveProfile } from './profiles.mjs'

function usage() {
  return `Usage: node scripts/bench/canvas-bench.mjs [options]

Options:
  --profile S|M|L|XL|MAP2K  Profile(s) to run (comma-separated, default: M; MAP2K = 2,000 mapped screens)
  --all                Run all profiles (S, M, L, XL, MAP2K)
  --dpr 1|2            Browser deviceScaleFactor (default: 2)
  --identical          Reuse one WebP scene across all variants (shows dedup distortion)
  --no-notes           Set notesRatio=0 (A/B test WindowedVariant note opt-out)
  --archive            Also benchmark canvas.mjs export/import zip size & unpacked counts
  --fail-on-budget     Exit with code 2 when any SLO budget is breached (failed journeys always exit 1)
  --variants N         Override variant count
  --frames N           Override mapped flow frame count
  --sections N         Override section count
  --live-opens N       Override number of variants opened live in working-set sweep
  --notes-ratio R      Override fraction of variants with notes (0..1)
  --edits-ratio R      Override fraction of variants with SQLite edits (0..1)
  --marks-ratio R      Override fraction of variants with context.md + marks.json (0..1)
  --json PATH          Write structured JSON results to PATH
  --keep-temp          Keep generated temp fixture directory for manual inspection
  -h, --help           Show this help`
}

export function parseArgs(argv) {
  const opts = { profiles: [], overrides: {}, jsonPath: null, keepTemp: false, failOnBudget: false, help: false }
  const nextVal = (flag, index) => {
    const val = argv[index]
    if (val === undefined || val === '' || val.startsWith('-')) throw Error(`Missing value for ${flag}`)
    return val
  }
  const readNum = (flag, val, { min = 0, max = Infinity, int = false } = {}) => {
    const n = Number(val)
    if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
      throw Error(`Invalid value for ${flag}: ${val}`)
    }
    return n
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') { opts.help = true; return opts }
    else if (arg === '--all') opts.profiles.push(...Object.keys(PROFILES))
    else if (arg === '--identical') opts.overrides.identical = true
    else if (arg === '--no-notes') opts.overrides.notesRatio = 0
    else if (arg === '--archive') opts.overrides.archive = true
    else if (arg === '--fail-on-budget') opts.failOnBudget = true
    else if (arg === '--keep-temp') opts.keepTemp = true
    else if (arg === '--profile') {
      const list = nextVal(arg, ++i).split(',').filter(Boolean)
      if (!list.length) throw Error('Missing value for --profile')
      opts.profiles.push(...list)
    } else if (arg === '--dpr') opts.overrides.dpr = readNum(arg, nextVal(arg, ++i), { min: 1, max: 3, int: true })
    else if (arg === '--variants') opts.overrides.variants = readNum(arg, nextVal(arg, ++i), { min: 1, int: true })
    else if (arg === '--frames') opts.overrides.flowFrames = readNum(arg, nextVal(arg, ++i), { min: 1, int: true })
    else if (arg === '--sections') opts.overrides.sections = readNum(arg, nextVal(arg, ++i), { min: 1, int: true })
    else if (arg === '--live-opens') opts.overrides.liveOpens = readNum(arg, nextVal(arg, ++i), { min: 0, int: true })
    else if (arg === '--notes-ratio') opts.overrides.notesRatio = readNum(arg, nextVal(arg, ++i), { min: 0, max: 1 })
    else if (arg === '--edits-ratio') opts.overrides.editsRatio = readNum(arg, nextVal(arg, ++i), { min: 0, max: 1 })
    else if (arg === '--marks-ratio') opts.overrides.marksRatio = readNum(arg, nextVal(arg, ++i), { min: 0, max: 1 })
    else if (arg === '--json') opts.jsonPath = nextVal(arg, ++i)
    else throw Error(`Unknown option: ${arg}`)
  }
  if (!opts.profiles.length) opts.profiles.push('M')
  return opts
}

async function freePort() {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address()
  await new Promise(resolve => socket.close(resolve))
  return port
}

async function stopServe(child) {
  if (!child || child.exitCode != null) return
  child.kill('SIGTERM')
  let killTimer
  try {
    await Promise.race([
      once(child, 'exit'),
      new Promise(resolve => { killTimer = setTimeout(resolve, 3000) }),
    ])
    if (child.exitCode == null) {
      child.kill('SIGKILL')
      await Promise.race([once(child, 'exit'), new Promise(resolve => setTimeout(resolve, 2000))])
    }
  } finally {
    clearTimeout(killTimer)
  }
}

async function startServe(appDir, canvasDir) {
  const port = await freePort()
  const child = spawn(process.execPath, ['scripts/flow/serve.mjs', appDir, String(port), canvasDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  try {
    await new Promise((resolve, reject) => {
      const onData = chunk => { if (chunk.toString().includes('listening on')) { cleanup(); resolve() } }
      const onExit = code => { cleanup(); reject(Error(`serve.mjs exited (${code}): ${stderr.trim()}`)) }
      const timer = setTimeout(() => { cleanup(); reject(Error(`serve.mjs timed out: ${stderr.trim()}`)) }, 15_000)
      const cleanup = () => { clearTimeout(timer); child.stdout.off('data', onData); child.off('exit', onExit) }
      child.stdout.on('data', onData)
      child.once('exit', onExit)
    })
    return { child, origin: `http://127.0.0.1:${port}` }
  } catch (error) {
    await stopServe(child)
    throw error
  }
}

const mb = bytes => (bytes / 1048576).toFixed(1) + ' MB'
const fmtMs = val => val == null ? 'n/a' : `${Math.round(val)} ms`
const pct = (part, total) => total ? `${Math.round((part / total) * 100)}%` : '0%'

function printReport(run) {
  const { profile, storage, open, nav, live, secondary, budgets, peakJsHeapMb } = run
  const modeTags = [
    `dpr=${profile.dpr}`,
    profile.identical ? 'IDENTICAL-COPIES' : 'unique-2x-assets',
    `notes=${pct(storage.notesCount, profile.variants)}`,
    `edits=${pct(storage.editsCount, profile.variants)}`,
    `marks=${pct(storage.marksCount, profile.variants)}`,
  ].join(', ')
  console.log(`\n=== Canvas Benchmark: Profile ${profile.name} (${profile.label}) [${modeTags}] ===`)
  console.log(`Shape: ${profile.flowFrames} flow frames, ${profile.variants} variants (${storage.flowOwners} flows + ${storage.standaloneOwners} standalone) across ${profile.sections} sections, ${profile.sketches} sketches`)
  console.log(`  1. Storage:   ${mb(storage.totalBytes)} across ${storage.fileCount.toLocaleString()} files | ${storage.uniqueWebpCount} unique WebPs (${storage.variantSharpDimensions}) | ${storage.atlasSheets} atlas sheets | gen ${fmtMs(storage.generateMs)}`)
  console.log(`                notes=${storage.notesCount} (eager DOM), edits=${storage.editsCount} (sqlite), marks=${storage.marksCount}, uncaptured=${storage.uncapturedCount}`)
  if (storage.archive) {
    console.log(`                archive: ${mb(storage.archive.zipBytes)} zip -> ${storage.archive.unpackedFiles.toLocaleString()} unpacked files / ${mb(storage.archive.unpackedBytes)} (export ${fmtMs(storage.archive.exportMs)}, import ${fmtMs(storage.archive.importMs)}; excludes preview cache & sketches)`)
  }
  console.log(`  2. Open:      shell ${fmtMs(open.shellReadyMs)} | expanded ${fmtMs(open.canvasExpandedMs)} | review applied ${fmtMs(open.reviewAppliedMs)} | warm reload ${fmtMs(open.warmReloadMs)}`)
  console.log(`                cold map.json [${open.mapJson.httpStatus ?? 'err'}] ${fmtMs(open.mapJson.ttfbMs)} (${open.mapJson.kb} KB) | review-context [${open.reviewContext.httpStatus ?? 'err'}] ${fmtMs(open.reviewContext.ttfbMs)} (${open.reviewContext.kb} KB)`)
  console.log(`                DOM ${open.domNodes.toLocaleString()} nodes (${open.mountedVariants} variant cards) | heap ${open.jsHeapMb} MB (peak ${peakJsHeapMb} MB) | serve.mjs PID RSS ${open.servePidRssMb ?? 'n/a'} MB`)
  for (const [name, data] of [
    ['Reading (50%)', nav.reading], ['Mid-zoom (10%)', nav.midZoom],
    ['Zoom transit.', nav.transition], ['Fit / deep', nav.fitZoom],
  ]) {
    const extra = data.sheetsLoaded != null ? ` | sheets=${data.sheetsLoaded}${data.atlasPainted != null ? ` painted=${data.atlasPainted}` : ''}` : ''
    const scales = data.scaleMin != null ? ` | scale ${data.scaleMin}–${data.scaleMax}` : ''
    console.log(`  3. ${name.padEnd(14)} [${data.status}] p50 ${data.p50Ms}ms | p95 ${data.p95Ms}ms | p99 ${data.p99Ms}ms | >20ms ${data.over20Pct}% | longTasks ${data.longTaskCount} (max ${data.maxLongTaskMs}ms) | mounted ${data.snap.mountedVariants}${scales}${extra}`)
  }
  console.log(`                reading time-to-sharp (newly exposed card from last wheel): ${fmtMs(nav.reading.timeToSharpMs)}`)
  const sweepSummary = live.sweepSteps.map(s => `${s.opened}→${s.jsHeapMb}MB/${s.liveAppIframes}app+${s.editorIframes}ed/${s.servePidRssMb ?? '?'}MB`).join('  ')
  console.log(`  4. Live/SSE:  cold Cmd-click [${live.coldClick.status}] ${fmtMs(live.coldClick.elapsedMs)} | SSE push [${live.sse.status}] ${fmtMs(live.sse.elapsedMs)} (max LT ${fmtMs(live.sse.maxLongTaskMs)})`)
  console.log(`                sweep [${live.sweep.status} ${live.sweep.opened}/${live.sweep.attempted} (${live.sweep.openedStandalone} standalone + ${live.sweep.openedFlow} flow)]: ${sweepSummary} | post-pan p95 ${live.afterSweep.panP95Ms}ms`)
  console.log(`  5. Secondary: Layers [${secondary.layers.status}] ${fmtMs(secondary.layers.elapsedMs)} (LT ${fmtMs(secondary.layers.maxLongTaskMs)}, ${secondary.layers.treeItems} rows) | Grid [${secondary.reviewGrid.status}] ${fmtMs(secondary.reviewGrid.elapsedMs)} (${secondary.reviewGrid.cards}/${secondary.reviewGrid.expectedCards} cards, ${secondary.reviewGrid.sectionSketches} sketches)`)
  console.log(`                Tab windowed [${secondary.tabEscape.status}] elapsed ${fmtMs(secondary.tabEscape.elapsedMs)} / max LT ${fmtMs(secondary.tabEscape.maxLongTaskMs)} (variants ${secondary.tabEscape.variantsBefore}→${secondary.tabEscape.variantsAfter}, flows ${secondary.tabEscape.flowCardsBefore}→${secondary.tabEscape.flowCardsAfter}, DOM ${secondary.tabEscape.domBefore}→${secondary.tabEscape.domAfter})`)

  const failed = budgets.filter(b => !b.pass)
  console.log(`  Budgets:      ${budgets.length - failed.length}/${budgets.length} passed${failed.length ? ' — BREACHED / FAILED:' : ''}`)
  for (const item of failed) {
    const actualStr = item.actual == null ? 'n/a' : `${item.actual} ${item.unit}`
    console.log(`                [FAIL] ${item.label}: ${actualStr} (budget <= ${item.limit} ${item.unit}${item.reason ? ` — ${item.reason}` : ''})`)
  }
}

function hasFailedJourney(run) {
  const statuses = [
    run.open.status, run.open.reviewContext.status,
    run.nav.reading.status, run.nav.midZoom.status, run.nav.transition.status, run.nav.fitZoom.status,
    run.live.coldClick.status, run.live.sse.status, run.live.sweep.status,
    run.secondary.layers.status, run.secondary.reviewGrid.status, run.secondary.tabEscape.status,
  ]
  return statuses.some(s => s === 'failed')
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) { console.log(usage()); return }
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER })
  const results = []
  let anyJourneyFailed = false
  let anyBudgetBreached = false
  try {
    for (const name of opts.profiles) {
      const profile = resolveProfile(name, opts.overrides)
      let fixture
      let server
      try {
        fixture = await generateFixture(browser, profile)
        server = await startServe(fixture.appDir, fixture.canvasDir)
        const metrics = await runJourneys({
          browser, origin: server.origin, serverPid: server.child.pid, fixture, profile,
        })
        const run = { profile, storage: fixture.storage, ...metrics }
        run.peakJsHeapMb = collectSampledPeakHeapMb(run)
        run.budgets = evaluateBudgets(run)
        if (hasFailedJourney(run)) anyJourneyFailed = true
        if (run.budgets.some(b => !b.pass)) anyBudgetBreached = true
        results.push(run)
        printReport(run)
        if (opts.keepTemp) console.log(`  Temp fixture kept at: ${fixture.root}`)
      } finally {
        await stopServe(server?.child)
        if (fixture && !opts.keepTemp) await rm(fixture.root, { recursive: true, force: true })
      }
    }
  } finally {
    await browser.close()
  }
  if (opts.jsonPath) {
    await writeFile(opts.jsonPath, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2) + '\n')
    console.log(`\nWrote JSON report to ${opts.jsonPath}`)
  }
  if (anyJourneyFailed) process.exitCode = 1
  else if (opts.failOnBudget && anyBudgetBreached) process.exitCode = 2
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => {
    console.error(error?.stack || error?.message || String(error))
    process.exitCode = 1
  })
}
