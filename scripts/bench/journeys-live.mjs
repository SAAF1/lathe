// Journey 4 (Cold Command-click, SSE push, live working-set sweep) and Journey 5 (Secondary views).
import { cp, mkdir, rename, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { measureGesture, measureLongTasksDuring, pause, readProcessRssMb, runWheelPan } from './telemetry.mjs'

function pickMixedTargets(captured, excludeId, limit) {
  const flows = captured.filter(item => item.id !== excludeId && item.stepKey)
  const standalones = captured.filter(item => item.id !== excludeId && !item.stepKey)
  const chosen = []
  let fi = 0
  let si = 0
  while (chosen.length < limit && (fi < flows.length || si < standalones.length)) {
    if (si < standalones.length) chosen.push(standalones[si++])
    if (chosen.length < limit && fi < flows.length) chosen.push(flows[fi++])
  }
  return chosen
}

export async function runLiveAndSse({ page, cdp, serverPid, fixture, profile, routeByAnchor, jumpToVariant }) {
  const captured = fixture.items.filter(item => item.captured)
  const clickTarget = captured.find(item => !item.stepKey) ?? captured[0] ?? fixture.items[0]

  // --- 4a. Cold Command-click inspect ---
  let coldClick = { status: 'failed', elapsedMs: null, wasCold: false, error: 'no captured variant' }
  if (clickTarget) {
    await jumpToVariant(page, clickTarget.anchor, routeByAnchor.get(clickTarget.anchor) ?? '/', clickTarget.id)
    await page.locator('#zoom-preset').selectOption('0.5', { force: true })
    await pause(160)
    const cardSel = `[data-variant="${clickTarget.id}"]`
    const iframeBefore = await page.locator(`${cardSel} iframe`).count()
    const coverLoc = page.locator(`${cardSel} > button`).first()
    const box = await coverLoc.isVisible().catch(() => false) ? await coverLoc.boundingBox() : null
    if (iframeBefore > 0) {
      coldClick = { status: 'failed', elapsedMs: null, wasCold: false, error: 'target already mounted live before click' }
    } else if (!box) {
      coldClick = { status: 'failed', elapsedMs: null, wasCold: true, error: 'cover button not visible' }
    } else {
      const t0 = performance.now()
      await page.keyboard.down('Meta')
      try {
        await page.mouse.click(box.x + box.width * 0.25, box.y + box.height * 0.06)
      } finally {
        await page.keyboard.up('Meta')
      }
      const ready = await Promise.all([
        page.locator(`${cardSel} iframe[src]:not([inert])`).waitFor({ timeout: 10_000 }),
        page.frameLocator(`${cardSel} iframe`).locator('[data-localhost-inspector-selected]').first().waitFor({ state: 'attached', timeout: 10_000 }),
        page.frameLocator('iframe[title="Variant properties"]').locator('#localhost-inspector').waitFor({ state: 'attached', timeout: 10_000 }),
      ]).then(() => true).catch(() => false)
      const elapsedMs = Number((performance.now() - t0).toFixed(1))
      coldClick = ready
        ? { status: 'completed', elapsedMs, wasCold: true }
        : { status: 'failed', elapsedMs, wasCold: true, error: 'variant app or Inspector properties did not become ready' }
      await page.keyboard.press('Escape')
      await pause(120)
    }
  }

  // --- 4b. Pre-pictured atomic SSE catalog push (avoids spawning background recapture) ---
  const probeId = 'sse-bench-probe'
  const probeSection = 'SSE Probe Section'
  const stageDir = join(fixture.canvasDir, 'variants', '.sse-stage')
  const probeDir = join(fixture.canvasDir, 'variants', probeId)
  const baseOwner = fixture.owners[0]
  await mkdir(stageDir, { recursive: true })
  await cp(join(fixture.canvasDir, 'variants', baseOwner.id, 'preview'), join(stageDir, 'preview'), { recursive: true })
  await writeFile(join(stageDir, 'frame.json'), JSON.stringify({
    id: probeId, anchor: baseOwner.anchor, label: 'SSE Probe',
    route: baseOwner.route, section: probeSection, created: Date.now(),
  }))
  if (fixture.sampleSnapshot) {
    const stepsMetaDir = join(fixture.canvasDir, 'variant-previews', 'steps')
    await mkdir(stepsMetaDir, { recursive: true })
    await writeFile(join(stepsMetaDir, `${probeId}.0.pristine.json`), JSON.stringify({
      route: baseOwner.route, width: profile.viewport.width, height: profile.viewport.height,
      revision: 0, fingerprint: null, background: 'rgb(246, 248, 251)',
      small: fixture.sampleSnapshot.small, sharp: fixture.sampleSnapshot.sharp,
    }))
  }

  const sseSample = await measureLongTasksDuring(page, async () => {
    await rename(stageDir, probeDir)
    const now = new Date()
    await utimes(join(fixture.canvasDir, 'map.json'), now, now)
    const delivered = await page.locator(`.variant-section[aria-label="${probeSection}"]`)
      .waitFor({ state: 'attached', timeout: 8000 }).then(() => true).catch(() => false)
    if (delivered) {
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    }
    return delivered
  })
  const sse = {
    status: sseSample.value ? 'completed' : 'failed',
    ...(sseSample.value ? {} : { error: 'SSE catalog probe section was not delivered' }),
    elapsedMs: sseSample.elapsedMs,
    maxLongTaskMs: sseSample.maxLongTaskMs,
    longTaskCount: sseSample.longTaskCount,
  }

  // --- 4c. Live Working-Set Sweep (mixed standalone + flow owners, confirmed opens only) ---
  const baseline = { ...(await cdp.snapshot()), servePidRssMb: await readProcessRssMb(serverPid) }
  const sampleTargets = pickMixedTargets(captured, clickTarget?.id, profile.liveOpens)
  const sweepSteps = [{
    opened: 0, liveAppIframes: baseline.liveAppIframes, editorIframes: baseline.editorIframes,
    domNodes: baseline.domNodes, jsHeapMb: baseline.jsHeapMb, servePidRssMb: baseline.servePidRssMb,
  }]
  let opened = 0
  let failedOpens = 0
  let openedStandalone = 0
  let openedFlow = 0
  for (let i = 0; i < sampleTargets.length; i++) {
    const item = sampleTargets[i]
    await jumpToVariant(page, item.anchor, routeByAnchor.get(item.anchor) ?? '/', item.id)
    const cardSel = `[data-variant="${item.id}"]`
    const btn = page.locator(`${cardSel} > button`).first()
    let ok = false
    if (await btn.isVisible().catch(() => false)) {
      await btn.click()
      ok = await Promise.all([
        page.locator(`${cardSel} iframe[src]`).waitFor({ timeout: 8000 }),
        page.frameLocator(`${cardSel} iframe`).locator('#page-heading').waitFor({ timeout: 8000 }),
      ]).then(() => true).catch(() => false)
      await page.keyboard.press('Escape')
    }
    if (ok) {
      opened++
      if (item.stepKey) openedFlow++
      else openedStandalone++
    } else {
      failedOpens++
    }
    if (i === 0 || (i + 1) % 5 === 0 || i === sampleTargets.length - 1) {
      const snap = await cdp.snapshot()
      sweepSteps.push({
        opened, liveAppIframes: snap.liveAppIframes, editorIframes: snap.editorIframes,
        domNodes: snap.domNodes, jsHeapMb: snap.jsHeapMb, servePidRssMb: await readProcessRssMb(serverPid),
      })
    }
  }
  const postSweepPan = await measureGesture(page, () => runWheelPan(page, { steps: 16, dx: 160, dy: 80 }))
  await pause(180)
  const afterSweep = {
    ...(await cdp.snapshot()),
    servePidRssMb: await readProcessRssMb(serverPid),
    panP95Ms: postSweepPan.p95Ms,
    panStatus: postSweepPan.status,
  }

  return {
    coldClick,
    sse,
    baseline,
    sweep: {
      status: sampleTargets.length === 0 ? 'skipped' : failedOpens === 0 ? 'completed' : 'failed',
      attempted: sampleTargets.length,
      opened, failedOpens, openedStandalone, openedFlow,
    },
    sweepSteps,
    afterSweep,
  }
}

export async function runSecondaryViews({ page, cdp, fixture }) {
  // --- 5a. Layers sidebar open (ensure known closed start state) ---
  const sidebarLoc = page.locator('#workspace-sidebar')
  const inspectorBtn = page.locator('#inspector-toggle')
  if (await sidebarLoc.isVisible().catch(() => false)) {
    await inspectorBtn.click()
    await page.locator('#workspace-sidebar[hidden]').waitFor({ timeout: 3000 }).catch(() => {})
  }
  let layers = { status: 'failed', elapsedMs: null, maxLongTaskMs: null, treeItems: 0, error: 'inspector toggle unavailable' }
  if (await inspectorBtn.isVisible().catch(() => false) && await inspectorBtn.isEnabled().catch(() => false)) {
    const run = await measureLongTasksDuring(page, async () => {
      await inspectorBtn.click()
      const opened = await page.waitForFunction(() => {
        const host = document.querySelector('#workspace-sidebar')
        if (!host || host.hidden) return false
        return (host.shadowRoot?.querySelectorAll('[role="treeitem"]').length ?? 0) > 0
      }, null, { timeout: 6000 }).then(() => true).catch(() => false)
      return opened
    })
    const treeItems = await page.evaluate(() => document.querySelector('#workspace-sidebar')?.shadowRoot?.querySelectorAll('[role="treeitem"]').length ?? 0)
    layers = {
      status: run.value ? 'completed' : 'failed',
      ...(run.value ? {} : { error: 'sidebar did not render tree items' }),
      elapsedMs: run.elapsedMs,
      maxLongTaskMs: run.maxLongTaskMs,
      treeItems,
    }
  }

  // --- 5b. Review Grid mode (known fixture section, expected card count, sketch visibility) ---
  let reviewGrid = { status: 'failed', elapsedMs: null, maxLongTaskMs: null, cards: 0, expectedCards: 0, sectionSketches: 0, error: 'no visible review section' }
  const targetKey = fixture.items.length ? JSON.stringify([fixture.items[0].anchor, fixture.items[0].section]) : null
  const targetSectionBtn = targetKey
    ? page.locator(`#workspace-sidebar button.variant-review-section[data-review-section="${targetKey.replaceAll('"', '\\"')}"]`).first()
    : page.locator('#workspace-sidebar button.variant-review-section').first()
  if (await targetSectionBtn.isVisible().catch(() => false)) {
    const sectionKey = await targetSectionBtn.getAttribute('data-review-section')
    const expectedCards = fixture.items.filter(item => JSON.stringify([item.anchor, item.section]) === sectionKey).length
    await targetSectionBtn.click()
    await page.locator('.vr-lens-pill:not([hidden])').waitFor({ timeout: 5000 }).catch(() => {})
    const sectionSketches = await page.locator('#canvas-sketch [data-sketch-id]:not([hidden])').count().catch(() => 0)
    const gridBtn = page.locator('.vr-lens-pill button[aria-label="Grid view"]')
    if (await gridBtn.isVisible().catch(() => false)) {
      const run = await measureLongTasksDuring(page, async () => {
        await gridBtn.click()
        const ok = await page.waitForFunction(minCards => {
          const panel = document.querySelector('#variant-review')
          if (!panel || panel.hidden) return false
          return panel.querySelectorAll('.variant-review-card').length >= Math.max(1, Math.min(minCards, 20))
        }, expectedCards, { timeout: 6000 }).then(() => true).catch(() => false)
        return ok
      })
      const cards = await page.locator('#variant-review .variant-review-card').count()
      reviewGrid = {
        status: run.value ? 'completed' : 'failed',
        ...(run.value ? {} : { error: `expected >= ${expectedCards} review cards, got ${cards}` }),
        elapsedMs: run.elapsedMs,
        maxLongTaskMs: run.maxLongTaskMs,
        cards, expectedCards, sectionSketches,
      }
      await page.keyboard.press('Escape')
      await page.locator('#variant-review[hidden]').waitFor({ timeout: 3000 }).catch(() => {})
    }
  }

  // --- 5c. Bounded Tab & Indexed Find (verifies data-read-all-sections stays retired) ---
  await page.locator('#zoom-preset').selectOption('fit', { force: true })
  await pause(250)
  const beforeTab = await cdp.snapshot()
  const tabRun = await measureLongTasksDuring(page, async () => {
    await page.keyboard.press('Tab')
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    return page.evaluate(() => !document.querySelector('#map')?.hasAttribute('data-read-all-sections'))
  })
  const afterTab = await cdp.snapshot()

  return {
    layers,
    reviewGrid,
    tabEscape: {
      status: tabRun.value ? 'completed' : 'failed',
      ...(tabRun.value ? {} : { error: 'legacy data-read-all-sections still activated on Tab' }),
      elapsedMs: tabRun.elapsedMs,
      maxLongTaskMs: tabRun.maxLongTaskMs,
      variantsBefore: beforeTab.mountedVariants,
      variantsAfter: afterTab.mountedVariants,
      flowCardsBefore: beforeTab.mountedFlowCards,
      flowCardsAfter: afterTab.mountedFlowCards,
      domBefore: beforeTab.domNodes,
      domAfter: afterTab.domNodes,
    },
    afterTab,
  }
}
