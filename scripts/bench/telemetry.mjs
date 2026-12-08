// Browser CDP/rAF/LongTask telemetry, HTTP nav tracking, and gesture helpers.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)
export const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

export function percentile(values, p) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]
}

export async function readProcessRssMb(pid) {
  if (!pid) return null
  try {
    const { stdout } = await exec('ps', ['-o', 'rss=', '-p', String(pid)])
    const kb = Number.parseInt(stdout.trim(), 10)
    return Number.isFinite(kb) ? Number((kb / 1024).toFixed(1)) : null
  } catch {
    return null
  }
}

export async function runWheelPan(page, { steps = 24, dx = 180, dy = 80, delayMs = 16, bidirectional = false } = {}) {
  await page.mouse.move(700, 460)
  for (let i = 0; i < steps; i++) {
    const dir = bidirectional && i >= steps / 2 ? -1 : 1
    await page.mouse.wheel(dx * dir, dy * (i % 3 === 0 ? dir : 0))
    await pause(delayMs)
  }
  return performance.now()
}

export async function runPinchSweep(page, { steps = 14, deltaY = 18, delayMs = 20, reverse = true } = {}) {
  await page.mouse.move(700, 460)
  await page.keyboard.down('Control')
  try {
    for (let i = 0; i < steps; i++) {
      const sign = reverse && i >= steps / 2 ? -1 : 1
      await page.mouse.wheel(0, deltaY * sign)
      await pause(delayMs)
    }
  } finally {
    await page.keyboard.up('Control')
  }
  return performance.now()
}

// Tracks per-navigation HTTP requests with deterministic body completion and HTTP status.
export function createNavTracker(page, overviewSheetDigests = new Set()) {
  const entries = new Map()
  const inflight = []
  let overviewSheetResponses = 0
  const onRequest = req => {
    const path = new URL(req.url()).pathname
    if (path === '/__inspector-flow/map.json' || path === '/__inspector-flow/review-context') {
      entries.set(req, { path, startMs: performance.now(), status: null, ttfbMs: null, totalMs: null, bytes: 0 })
    }
  }
  const onResponse = res => {
    const path = new URL(res.url()).pathname
    const match = /^\/__inspector-flow\/variant-previews\/([0-9a-f]{64})\.webp$/.exec(path)
    if (match && overviewSheetDigests.has(match[1]) && res.status() === 200) overviewSheetResponses++
    const rec = entries.get(res.request())
    if (!rec) return
    rec.status = res.status()
    rec.ttfbMs = performance.now() - rec.startMs
    const done = res.body().then(buf => {
      rec.bytes = buf.length
      rec.totalMs = performance.now() - rec.startMs
    }).catch(() => { rec.totalMs = performance.now() - rec.startMs })
    inflight.push(done)
  }
  page.on('request', onRequest)
  page.on('response', onResponse)
  return {
    overviewSheetsLoaded: () => overviewSheetResponses,
    resetOverviewCount: () => { overviewSheetResponses = 0 },
    async finish() {
      page.off('request', onRequest)
      page.off('response', onResponse)
      await Promise.all(inflight)
      const byPath = path => [...entries.values()].filter(e => e.path === path)
      const summarize = list => {
        const last = list.at(-1)
        if (!last) return { status: 'failed', httpStatus: null, ttfbMs: null, totalMs: null, kb: 0, error: 'request not observed' }
        return {
          status: last.status === 200 ? 'completed' : 'failed',
          httpStatus: last.status,
          ttfbMs: last.ttfbMs != null ? Number(last.ttfbMs.toFixed(1)) : null,
          totalMs: last.totalMs != null ? Number(last.totalMs.toFixed(1)) : null,
          kb: Number((last.bytes / 1024).toFixed(1)),
          ...(last.status !== 200 ? { error: `HTTP ${last.status ?? 'network-error'}` } : {}),
        }
      }
      return {
        mapJson: summarize(byPath('/__inspector-flow/map.json')),
        reviewContext: summarize(byPath('/__inspector-flow/review-context')),
      }
    },
  }
}

export async function installPageProbes(page) {
  await page.addInitScript(() => {
    window.__benchLongTasks = []
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        const observer = new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            window.__benchLongTasks.push({ start: entry.startTime, duration: entry.duration })
          }
        })
        observer.observe({ type: 'longtask', buffered: true })
      } catch { /* Browser build without longtask observer. */ }
    }
    let rafActive = false
    let rafSamples = []
    let scales = []
    let startTransform = ''
    let sawTransformChange = false
    let lastTs = 0
    const readTransform = () => {
      const map = document.querySelector('#map')
      return map ? getComputedStyle(map).transform : ''
    }
    const readScale = tr => {
      if (!tr || tr === 'none') return 1
      const m = /^matrix\(([^,]+),/.exec(tr)
      return m ? Number(m[1]) : null
    }
    const tick = ts => {
      if (!rafActive) return
      if (lastTs) rafSamples.push(ts - lastTs)
      const tr = readTransform()
      if (tr !== startTransform) sawTransformChange = true
      const s = readScale(tr)
      if (Number.isFinite(s)) scales.push(s)
      lastTs = ts
      requestAnimationFrame(tick)
    }
    window.__benchStartRaf = () => {
      rafSamples = []
      scales = []
      startTransform = readTransform()
      sawTransformChange = false
      lastTs = 0
      rafActive = true
      requestAnimationFrame(tick)
    }
    window.__benchStopRaf = () => {
      rafActive = false
      return {
        samples: rafSamples,
        sawTransformChange,
        scaleMin: scales.length ? Math.min(...scales) : null,
        scaleMax: scales.length ? Math.max(...scales) : null,
      }
    }
  })
}

export async function createCdpProbe(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  return {
    async snapshot() {
      const [{ metrics }, counters, domCounts] = await Promise.all([
        cdp.send('Performance.getMetrics'),
        cdp.send('Memory.getDOMCounters'),
        page.evaluate(() => ({
          mountedVariants: document.querySelectorAll('.linked-frame[data-variant]').length,
          mountedFlowCards: document.querySelectorAll('.flow-frame').length,
          liveAppIframes: document.querySelectorAll('.linked-frame iframe').length,
          editorIframes: document.querySelectorAll('iframe[title$=" properties"], iframe[title="Variant layers"]').length,
          atlasConnected: Boolean(document.querySelector('canvas.variant-overview')),
        })),
      ])
      const byName = new Map(metrics.map(item => [item.name, item.value]))
      return {
        jsHeapMb: Number(((byName.get('JSHeapUsedSize') ?? 0) / 1048576).toFixed(1)),
        domNodes: counters.nodes,
        documents: counters.documents,
        eventListeners: counters.jsEventListeners,
        ...domCounts,
      }
    },
    async close() { await cdp.detach().catch(() => {}) },
  }
}

// Samples strictly active motion (stops immediately after the last input packet,
// without mixing in post-gesture idle frames) and verifies camera movement.
export async function measureGesture(page, action) {
  const before = await page.evaluate(() => {
    const map = document.querySelector('#map')
    const transform = map ? getComputedStyle(map).transform : ''
    window.__benchStartRaf()
    return { transform, ltStart: window.__benchLongTasks.length }
  })
  const started = performance.now()
  await action()
  const elapsedMs = performance.now() - started
  const after = await page.evaluate(startIdx => {
    const map = document.querySelector('#map')
    const transform = map ? getComputedStyle(map).transform : ''
    const { samples, sawTransformChange, scaleMin, scaleMax } = window.__benchStopRaf()
    return { transform, samples, sawTransformChange, scaleMin, scaleMax, longTasks: window.__benchLongTasks.slice(startIdx) }
  }, before.ltStart)
  const over20 = after.samples.filter(ms => ms > 20).length
  const over33 = after.samples.filter(ms => ms > 33.4).length
  const durations = after.longTasks.map(task => task.duration)
  const cameraMoved = after.transform !== before.transform || Boolean(after.sawTransformChange)
  return {
    status: after.samples.length > 0 && cameraMoved ? 'completed' : 'failed',
    ...(after.samples.length === 0 ? { error: 'zero rAF samples' } : !cameraMoved ? { error: 'camera did not move' } : {}),
    cameraMoved,
    scaleMin: after.scaleMin != null ? Number(after.scaleMin.toFixed(4)) : null,
    scaleMax: after.scaleMax != null ? Number(after.scaleMax.toFixed(4)) : null,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    frames: after.samples.length,
    p50Ms: Number(percentile(after.samples, 50).toFixed(1)),
    p95Ms: Number(percentile(after.samples, 95).toFixed(1)),
    p99Ms: Number(percentile(after.samples, 99).toFixed(1)),
    maxMs: Number((after.samples.length ? Math.max(...after.samples) : 0).toFixed(1)),
    over20Pct: after.samples.length ? Number(((over20 / after.samples.length) * 100).toFixed(1)) : 0,
    over33Pct: after.samples.length ? Number(((over33 / after.samples.length) * 100).toFixed(1)) : 0,
    longTaskCount: durations.length,
    maxLongTaskMs: Number((durations.length ? Math.max(...durations) : 0).toFixed(1)),
    totalLongTaskMs: Number(durations.reduce((sum, d) => sum + d, 0).toFixed(1)),
  }
}

export async function measureLongTasksDuring(page, action) {
  const startIdx = await page.evaluate(() => window.__benchLongTasks.length)
  const started = performance.now()
  const value = await action()
  const elapsedMs = performance.now() - started
  const tasks = await page.evaluate(idx => window.__benchLongTasks.slice(idx), startIdx)
  const durations = tasks.map(t => t.duration)
  return {
    value,
    elapsedMs: Number(elapsedMs.toFixed(1)),
    longTaskCount: durations.length,
    maxLongTaskMs: Number((durations.length ? Math.max(...durations) : 0).toFixed(1)),
    totalLongTaskMs: Number(durations.reduce((sum, d) => sum + d, 0).toFixed(1)),
  }
}
