// Benchmark profiles, CLI overrides, and fail-closed SLO budget evaluation.

export const PROFILES = {
  S: {
    name: 'S',
    label: 'Everyday project',
    flowFrames: 15,
    variants: 40,
    sections: 6,
    flowShare: 0.45,
    flowSteps: 4,
    notesRatio: 0.25,
    editsRatio: 0.2,
    marksRatio: 0.2,
    uncapturedCount: 1,
    sketches: 40,
    liveOpens: 5,
    domBlocksPerApp: 60,
  },
  M: {
    name: 'M',
    label: 'Active sprint (pre-atlas cliff)',
    flowFrames: 60,
    variants: 250,
    sections: 25,
    flowShare: 0.55,
    flowSteps: 5,
    notesRatio: 0.25,
    editsRatio: 0.2,
    marksRatio: 0.2,
    uncapturedCount: 3,
    sketches: 100,
    liveOpens: 10,
    domBlocksPerApp: 60,
  },
  L: {
    name: 'L',
    label: 'Large multi-feature canvas',
    flowFrames: 150,
    variants: 1200,
    sections: 120,
    flowShare: 0.65,
    flowSteps: 6,
    notesRatio: 0.2,
    editsRatio: 0.15,
    marksRatio: 0.15,
    uncapturedCount: 5,
    sketches: 150,
    liveOpens: 12,
    domBlocksPerApp: 60,
  },
  XL: {
    name: 'XL',
    label: 'Upper-envelope stress (past 6-sheet LRU)',
    flowFrames: 200,
    variants: 2500,
    sections: 220,
    flowShare: 0.7,
    flowSteps: 8,
    notesRatio: 0.2,
    editsRatio: 0.15,
    marksRatio: 0.15,
    uncapturedCount: 5,
    sketches: 200,
    liveOpens: 15,
    domBlocksPerApp: 60,
  },
  // Regression guard for the 60fps zoom fix: zoom must not restyle every mapped card.
  // One shared picture set keeps fixture generation and disk use proportional.
  MAP2K: {
    name: 'MAP2K',
    label: '2,000 mapped screens (zoom restyle guard)',
    flowFrames: 2000,
    variants: 40,
    sections: 6,
    flowShare: 0.45,
    flowSteps: 4,
    notesRatio: 0.25,
    editsRatio: 0.2,
    marksRatio: 0.2,
    uncapturedCount: 1,
    sketches: 40,
    liveOpens: 5,
    domBlocksPerApp: 20,
    identical: true,
  },
}

// Initial calibration targets for single-machine baselines (recalibrate per display/DPR).
export const BUDGETS = {
  archiveFilesMax: 80_000,
  archiveBytesMax: 2 * 1024 ** 3,
  mapJsonTtfbMs: 400,
  reviewContextTtfbMs: 600,
  coldOpenReadyMs: 1500,
  panP95Ms: 22,
  midZoomP95Ms: 25,
  transitionP95Ms: 30,
  fitZoomP95Ms: 25,
  maxLongTaskMs: 120,
  coldInspectMs: 900,
  sseRefreshLongTaskMs: 120,
  heapMbMax: 1536,
  tabEscapeStallMs: 250,
}

export function resolveProfile(name, overrides = {}) {
  const key = String(name || 'M').toUpperCase()
  const base = PROFILES[key]
  if (!base) throw Error(`Unknown profile "${name}". Choose one of: ${Object.keys(PROFILES).join(', ')}`)
  const merged = {
    ...base,
    ...overrides,
    identical: Boolean(overrides.identical ?? base.identical),
    archive: Boolean(overrides.archive),
    dpr: overrides.dpr ?? 2,
    viewport: { width: 1280, height: 800 },
  }
  merged.sections = Math.max(1, Math.min(merged.sections, Math.max(1, merged.variants)))
  merged.uncapturedCount = Math.min(merged.uncapturedCount, merged.variants)
  merged.liveOpens = Math.min(merged.liveOpens, Math.max(0, merged.variants))
  return merged
}

export function collectSampledPeakHeapMb(result) {
  const heaps = [
    result.open?.jsHeapMb,
    result.nav?.reading?.snap?.jsHeapMb,
    result.nav?.midZoom?.snap?.jsHeapMb,
    result.nav?.transition?.snap?.jsHeapMb,
    result.nav?.fitZoom?.snap?.jsHeapMb,
    result.live?.baseline?.jsHeapMb,
    ...(result.live?.sweepSteps ?? []).map(step => step.jsHeapMb),
    result.live?.afterSweep?.jsHeapMb,
    result.secondary?.afterTab?.jsHeapMb,
  ].filter(v => typeof v === 'number' && Number.isFinite(v))
  return heaps.length ? Number(Math.max(...heaps).toFixed(1)) : null
}

// Fail-closed: any required journey that failed or produced zero gesture frames
// is recorded as a failed check and can never silently pass an all-green gate.
export function evaluateBudgets(result) {
  const checks = []
  const add = (id, label, actual, limit, unit, pass, reason = null) => {
    checks.push({ id, label, actual, limit, unit, pass, ...(reason ? { reason } : {}) })
  }
  const checkJourneyMetric = (id, label, journey, value, limit, unit) => {
    if (!journey || journey.status !== 'completed') {
      add(id, label, null, limit, unit, false, journey?.error || `journey ${journey?.status ?? 'missing'}`)
      return
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      add(id, label, null, limit, unit, false, 'missing metric')
      return
    }
    add(id, label, value, limit, unit, value <= limit)
  }
  const checkGesture = (id, label, gesture, limit) => {
    if (!gesture || gesture.status !== 'completed') {
      add(id, label, null, limit, 'ms', false, gesture?.error || `gesture ${gesture?.status ?? 'missing'}`)
      return
    }
    if (!gesture.frames || gesture.frames <= 0 || gesture.cameraMoved === false) {
      add(id, label, gesture.p95Ms ?? null, limit, 'ms', false, gesture.frames ? 'camera did not move' : 'zero rAF frames')
      return
    }
    add(id, label, Number(gesture.p95Ms.toFixed(1)), limit, 'ms', gesture.p95Ms <= limit)
  }

  const { storage, open, nav, live, secondary } = result
  add('files', 'Disk file count', storage.fileCount, BUDGETS.archiveFilesMax, 'files', storage.fileCount <= BUDGETS.archiveFilesMax)
  add('bytes', 'Disk size', Math.round(storage.totalBytes / 1048576), Math.round(BUDGETS.archiveBytesMax / 1048576), 'MB', storage.totalBytes <= BUDGETS.archiveBytesMax)
  checkJourneyMetric('mapTtfb', 'Cold map.json TTFB', open, open?.mapJson?.ttfbMs != null ? Math.round(open.mapJson.ttfbMs) : null, BUDGETS.mapJsonTtfbMs, 'ms')
  checkJourneyMetric('reviewTtfb', 'Cold review-context TTFB', open?.reviewContext, open?.reviewContext?.ttfbMs != null ? Math.round(open.reviewContext.ttfbMs) : null, BUDGETS.reviewContextTtfbMs, 'ms')
  checkJourneyMetric('coldOpen', 'Cold canvas expanded', open, open?.canvasExpandedMs != null ? Math.round(open.canvasExpandedMs) : null, BUDGETS.coldOpenReadyMs, 'ms')

  checkGesture('readP95', 'Reading-zoom pan p95', nav?.reading, BUDGETS.panP95Ms)
  checkGesture('midP95', 'Mid-zoom steady p95', nav?.midZoom, BUDGETS.midZoomP95Ms)
  checkGesture('transP95', 'Zoom-transition p95', nav?.transition, BUDGETS.transitionP95Ms)
  checkGesture('fitP95', 'Fit/deep-zoom p95', nav?.fitZoom, BUDGETS.fitZoomP95Ms)

  const gestures = [nav?.reading, nav?.midZoom, nav?.transition, nav?.fitZoom]
  const allGesturesOk = gestures.every(g => g?.status === 'completed' && g.frames > 0)
  if (!allGesturesOk) {
    add('navLongTask', 'Navigation max long task', null, BUDGETS.maxLongTaskMs, 'ms', false, 'incomplete navigation journey')
  } else {
    const peakLt = Math.max(...gestures.map(g => g.maxLongTaskMs ?? 0))
    add('navLongTask', 'Navigation max long task', Math.round(peakLt), BUDGETS.maxLongTaskMs, 'ms', peakLt <= BUDGETS.maxLongTaskMs)
  }

  checkJourneyMetric('coldInspect', 'Cold Command-click inspect', live?.coldClick, live?.coldClick?.elapsedMs != null ? Math.round(live.coldClick.elapsedMs) : null, BUDGETS.coldInspectMs, 'ms')
  checkJourneyMetric('sseStall', 'SSE catalog refresh stall', live?.sse, live?.sse?.maxLongTaskMs != null ? Math.round(live.sse.maxLongTaskMs) : null, BUDGETS.sseRefreshLongTaskMs, 'ms')
  if (live?.sweep?.status !== 'skipped') {
    const sweepOk = live?.sweep?.status === 'completed' && live.sweep.failedOpens === 0
    add('liveSweep', 'Live working-set sweep', live?.sweep?.opened ?? 0, live?.sweep?.attempted ?? 0, 'opens', sweepOk, sweepOk ? null : (live?.sweep?.error || `${live?.sweep?.failedOpens ?? 'unknown'} failed opens`))
  }

  const peakHeapMb = collectSampledPeakHeapMb(result)
  add('heap', 'Sampled peak JS heap', peakHeapMb != null ? Math.round(peakHeapMb) : null, BUDGETS.heapMbMax, 'MB', peakHeapMb != null && peakHeapMb <= BUDGETS.heapMbMax, peakHeapMb == null ? 'no heap samples' : null)

  checkJourneyMetric('layers', 'Layers sidebar open', secondary?.layers, secondary?.layers?.elapsedMs != null ? Math.round(secondary.layers.elapsedMs) : null, 1500, 'ms')
  checkJourneyMetric('reviewGrid', 'Review Grid open', secondary?.reviewGrid, secondary?.reviewGrid?.elapsedMs != null ? Math.round(secondary.reviewGrid.elapsedMs) : null, 1500, 'ms')
  checkJourneyMetric('tabEscape', 'Tab read-all max long task', secondary?.tabEscape, secondary?.tabEscape?.maxLongTaskMs != null ? Math.round(secondary.tabEscape.maxLongTaskMs) : null, BUDGETS.tabEscapeStallMs, 'ms')
  return checks
}
