// Orchestrates all 5 canvas benchmark journeys against a live serve.mjs host.
import { runLiveAndSse, runSecondaryViews } from './journeys-live.mjs'
import {
  createCdpProbe, createNavTracker, installPageProbes, measureGesture,
  pause, readProcessRssMb, runPinchSweep, runWheelPan,
} from './telemetry.mjs'

async function jumpToVariant(page, anchor, route, variantId) {
  await page.evaluate(({ anchor, route, variantId }) => {
    location.hash = new URLSearchParams({ context: '1', frame: anchor, page: route, view: 'canvas', variant: variantId }).toString()
  }, { anchor, route, variantId })
  await page.waitForFunction(id => {
    const btn = document.querySelector(`[data-variant="${CSS.escape(id)}"] > button`)
    if (!btn) return false
    const r = btn.getBoundingClientRect()
    return r.width > 10 && r.height > 10 && r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight
  }, variantId, { timeout: 6000 }).catch(() => {})
  // Allow async openContext() activation + camera centering to settle before zoom presets.
  await pause(200)
}

async function setZoomPreset(page, value) {
  await page.locator('#zoom-preset').selectOption(value, { force: true })
  if (value !== 'fit') {
    const expected = `${Math.round(Number(value) * 100)}%`
    await page.waitForFunction(label => document.querySelector('#zoom')?.value === label, expected, { timeout: 3000 }).catch(() => {})
  }
  await pause(220)
}

export async function runJourneys({ browser, origin, serverPid, fixture, profile }) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: profile.dpr,
  })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  await installPageProbes(page)
  const cdp = await createCdpProbe(page)

  try {
    // --- Journey 2: Cold Open & Warm Reload (strictly isolated trackers) ---
    const canvasUrl = `${origin}/__inspector-flow/`
    const coldTracker = createNavTracker(page, fixture.overviewSheets)
    const coldReviewPromise = page.waitForResponse(
      res => new URL(res.url()).pathname === '/__inspector-flow/review-context',
      { timeout: 15_000 },
    ).catch(() => null)
    const coldStart = performance.now()
    await page.goto(canvasUrl, { waitUntil: 'domcontentloaded' })
    await page.locator('body[data-workspace-ready]').waitFor()
    const shellReadyMs = performance.now() - coldStart
    await page.locator('#flow-toggle').click()
    await page.locator('body[data-expanded]').waitFor()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const canvasExpandedMs = performance.now() - coldStart
    const reviewResp = await coldReviewPromise
    if (reviewResp) await reviewResp.finished().catch(() => {})
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
    const reviewAppliedMs = performance.now() - coldStart
    const coldNet = await coldTracker.finish()
    const coldSnap = await cdp.snapshot()
    const coldServerRssMb = await readProcessRssMb(serverPid)

    const warmTracker = createNavTracker(page, fixture.overviewSheets)
    const reloadStart = performance.now()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('body[data-workspace-ready]').waitFor()
    await page.locator('body[data-expanded]').waitFor()
    const warmReloadMs = performance.now() - reloadStart
    const warmNet = await warmTracker.finish()

    const open = {
      status: coldNet.mapJson.status === 'completed' ? 'completed' : 'failed',
      ...(coldNet.mapJson.status !== 'completed' ? { error: coldNet.mapJson.error } : {}),
      shellReadyMs: Number(shellReadyMs.toFixed(1)),
      canvasExpandedMs: Number(canvasExpandedMs.toFixed(1)),
      reviewAppliedMs: Number(reviewAppliedMs.toFixed(1)),
      warmReloadMs: Number(warmReloadMs.toFixed(1)),
      mapJson: coldNet.mapJson,
      reviewContext: coldNet.reviewContext,
      warmMapJson: warmNet.mapJson,
      servePidRssMb: coldServerRssMb,
      ...coldSnap,
    }

    // --- Journey 3: Canvas Navigation across 4 separated zoom regimes ---
    const routeByAnchor = new Map(fixture.frames.map(frame => [frame.id, frame.route]))
    const captured = fixture.items.filter(item => item.captured)
    const first = captured[0] ?? fixture.items[0]
    await jumpToVariant(page, first.anchor, routeByAnchor.get(first.anchor) ?? '/', first.id)
    await setZoomPreset(page, '0.5')

    // 3a. Reading zoom (50%): forward-only pan by ~1.2 card widths onto newly revealed cards.
    const alreadySharp = await page.evaluate(() =>
      [...document.querySelectorAll('.linked-frame[data-variant]')].filter(
        el => el.querySelector('.variant-detail')?.naturalWidth > 0,
      ).map(el => el.dataset.variant),
    )
    let lastWheelMs = 0
    const reading = await measureGesture(page, async () => {
      lastWheelMs = await runWheelPan(page, { steps: 16, dx: 48, dy: 24, bidirectional: false })
    })
    const newlySharpOk = await page.waitForFunction(prior => {
      const seen = new Set(prior)
      const visible = [...document.querySelectorAll('.linked-frame[data-variant]')].filter(el => {
        const r = el.getBoundingClientRect()
        return r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight
      })
      return visible.some(el => !seen.has(el.dataset.variant) && el.querySelector('.variant-detail')?.naturalWidth > 0)
    }, alreadySharp, { timeout: 3000 }).then(async () => {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
      return true
    }).catch(() => false)
    reading.timeToSharpMs = newlySharpOk ? Number((performance.now() - lastWheelMs).toFixed(1)) : null
    await pause(180)
    reading.snap = await cdp.snapshot()

    // 3b. Mid-zoom steady pan (10% — strictly above the 64px overview atlas cutoff).
    await setZoomPreset(page, '0.1')
    const midZoom = await measureGesture(page, () => runWheelPan(page, { steps: 20, dx: 240, dy: 120, bidirectional: true }))
    await pause(180)
    midZoom.snap = await cdp.snapshot()

    // 3c. Zoom transition across the 64px atlas boundary (pinch out then back in).
    const sheetTracker = createNavTracker(page, fixture.overviewSheets)
    const transition = await measureGesture(page, () => runPinchSweep(page, { steps: 16, deltaY: 18, reverse: true }))
    await pause(220)
    transition.sheetsLoaded = sheetTracker.overviewSheetsLoaded()
    transition.snap = await cdp.snapshot()

    // 3d. Fit / deep zoom pan (exercises VariantOverview atlas & sheet LRU at >= 512 variants).
    sheetTracker.resetOverviewCount()
    await setZoomPreset(page, 'fit')
    await pause(160)
    const fitZoom = await measureGesture(page, () => runWheelPan(page, { steps: 18, dx: 200, dy: 120, bidirectional: true }))
    await pause(220)
    fitZoom.sheetsLoaded = sheetTracker.overviewSheetsLoaded()
    fitZoom.atlasPainted = await page.evaluate(() => {
      const canvas = document.querySelector('canvas.variant-overview')
      if (!canvas || !canvas.width || !canvas.height) return false
      const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
      for (let i = 0; i < data.length; i += 64) {
        if (data[i + 3] > 0 && !(data[i] === 255 && data[i + 1] === 255 && data[i + 2] === 255)) return true
      }
      return false
    })
    await sheetTracker.finish()
    fitZoom.snap = await cdp.snapshot()

    const nav = { reading, midZoom, transition, fitZoom }

    // --- Journey 4 & Journey 5 ---
    const live = await runLiveAndSse({ page, cdp, serverPid, fixture, profile, routeByAnchor, jumpToVariant })
    const secondary = await runSecondaryViews({ page, cdp, fixture })
    return { open, nav, live, secondary }
  } finally {
    await cdp.close()
    await context.close()
  }
}
