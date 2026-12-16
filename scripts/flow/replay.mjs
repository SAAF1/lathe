import { flowRoute, hasRenderedText, observeOverlays, observePage, observeSurfaces, tierTwoRoles } from './page-state.mjs'
import { findControl, hasVisibleText, isRecipeFrame, isRecipeStep, isSelectedItem, openControl, recipeInputGuard, runRecipeStep } from './replay-actions.mjs'

export { findControl, openControl }

let lastObservedLoadMs = 0
const authRoutePattern = /(?:^|\/)(?:login|log-in|signin|sign-in|auth|pair|sso|oauth)(?:\/|$|\?|#)/i
const opaqueSegmentPattern = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,}|[a-z]+%3A[0-9a-z%._:-]{12,})$/i

export function isAuthRoute(route) {
  return typeof route === 'string' && authRoutePattern.test(route)
}

// Guardrail: see docs/decisions/recipes-and-live-replay.md. A frame whose capture saw a write (`writeCount`, a recipe's
// non-GET requests, an unreadable count) or marked `liveAllowed: false` replays live only in declarative sandbox mode.
export const frameWrites = frame => frame?.liveAllowed === false || frame?.recipe?.readOnly === false ||
  [frame?.writeCount, frame?.recipe?.nonGetRequests].some(count => !(Number(count ?? 0) <= 0))
// Beyond that, a recipe replays live under synthetic or sandbox data, or once its verification sent only GETs;
// a full-page reload or a sign-in recipe stays a screenshot. Older callers pass the synthetic flag alone.
export function frameLiveAllowed(frame, { syntheticData = false, sandboxActive = false } = {}) {
  if (!frame) return true
  if (frameWrites(frame) && sandboxActive !== true) return false
  if (!isRecipeFrame(frame)) return true
  if (frame.recipe?.fullReload) return false
  if (syntheticData === true || sandboxActive === true) return true
  return !isAuthRoute(frame.route) && !isAuthRoute(frame.startRoute) && frame.recipe?.readOnly === true
}
export const recipeLiveAllowed = (frame, options = false) => frameLiveAllowed(frame, options && typeof options === 'object' ? options : { syntheticData: options === true })

function normalizeRouteSkeleton(route) {
  const url = new URL(String(route), 'http://localhost')
  const segments = url.pathname.split('/').map(seg => (opaqueSegmentPattern.test(seg) ? ':id' : seg))
  return segments.join('/') + url.search + url.hash
}

export function routesEquivalent(actual, expected) {
  if (actual === expected) return true
  if (!actual || !expected || isAuthRoute(actual)) return false
  const actualSkel = normalizeRouteSkeleton(actual)
  const expectedSkel = normalizeRouteSkeleton(expected)
  return actualSkel === expectedSkel && actualSkel.includes(':id')
}

export function waitFor(read, current, changedDocument, timeoutMs = 4500) {
  return new Promise((resolve, reject) => {
    const end = performance.now() + timeoutMs
    let observed, observer, timer, nextPaint
    function cleanup() {
      observer?.disconnect()
      clearTimeout(timer)
      cancelAnimationFrame(nextPaint)
    }
    function check() {
      clearTimeout(timer)
      cancelAnimationFrame(nextPaint)
      nextPaint = null
      try {
        if (!current() || performance.now() >= end) throw Error('State unavailable')
        const result = read()
        if (result) { cleanup(); resolve(result); return }
        const doc = changedDocument?.()
        if (doc && doc !== observed) {
          observer?.disconnect()
          observed = doc
          const Observer = doc.defaultView?.MutationObserver ?? MutationObserver
          observer = new Observer(() => { nextPaint ??= requestAnimationFrame(check) })
          observer.observe(doc, { childList: true, subtree: true, attributes: true, characterData: true })
        }
      } catch (error) { cleanup(); reject(error); return }
      // Navigation replaces the document. Styles and timers can change a
      // checkpoint without any DOM mutation, including in a background tab.
      timer = setTimeout(check, 25)
    }
    check()
  })
}

export function resetScrollPositions(doc) {
  if (!doc) return
  try {
    doc.defaultView?.scrollTo({ top: 0, left: 0, behavior: 'instant' })
  } catch { /* Ignore scroll errors on detached documents. */ }
  const root = doc.scrollingElement
  if (root) { root.scrollTop = 0; root.scrollLeft = 0 }
  for (const el of doc.querySelectorAll('*')) {
    if (el.scrollTop) el.scrollTop = 0
    if (el.scrollLeft) el.scrollLeft = 0
  }
}

function surfaceMatches(check, item) {
  if (item.role !== check.role) return false
  if (item.label === check.label) return true
  if ((check.role === 'presentation' || check.role === 'listbox') && check.label.length >= 40 && item.label.length >= 40) {
    return item.label.startsWith(check.label) || check.label.startsWith(item.label)
  }
  return false
}

export function matchesCheckpoint(doc, frame, surfaces) {
  if (frame.kind === 'component-matrix') return Boolean(doc.defaultView?.__liComponentMatrixReady)
  if (frame.heading && observePage(doc, 'heading') !== frame.heading) return false
  // A recipe's checkpoint names the text its last step reveals, or the row or chip it selects.
  const recipeChecks = new Map([['text', hasVisibleText], ['selected-item', (page, label) => isSelectedItem(page, label, observePage)]])
  if (frame.checkpoint.some(check => recipeChecks.has(check.role))) {
    if (!frame.checkpoint.every(check => !recipeChecks.has(check.role) || recipeChecks.get(check.role)(doc, check.label))) return false
    frame = { ...frame, checkpoint: frame.checkpoint.filter(check => !recipeChecks.has(check.role)) }
  }
  if (!frame.checkpoint.length) return true
  const version = frame.checkpointVersion ?? 1
  let currentSurfaces = version >= 2 ? observeSurfaces(doc, version) : (surfaces ?? observeSurfaces(doc, 1))
  // The Tier-2 scan reads computed styles, so it runs only for a checkpoint that needs it.
  if (frame.checkpoint.some(check => tierTwoRoles.has(check.role))) currentSurfaces = [...currentSurfaces, ...observeOverlays(doc)]
  if (frame.checkpoint.every(check => currentSurfaces.some(item => surfaceMatches(check, item)))) return true
  if (version < 2) {
    const v2Surfaces = observeSurfaces(doc, 2)
    return frame.checkpoint.every(check => v2Surfaces.some(item => surfaceMatches(check, item)))
  }
  return false
}

export async function replayStepsAndCheckpoint(doc, app, frame, current, timeoutMs = 4500) {
  const guard = isRecipeFrame(frame) ? recipeInputGuard(app) : null
  try { return await replayWithin(doc, app, frame, guard ? () => { guard.check(); return current() } : current, timeoutMs, guard) }
  finally { guard?.release() }
}

async function replayWithin(doc, app, frame, current, timeoutMs, guard) {
  const expectAuth = isAuthRoute(frame.route)
  let redirectSince = 0
  // A recipe may start on another route and move to its own in the same document; once there, it stays.
  let reachedRoute = !frame.startRoute
  const routeStillMatches = () => {
    if (doc !== app.contentDocument) {
      if (!guard) return false
      throw Object.assign(Error('The page reloaded during replay'), { stage: 'reloaded' })
    }
    const actual = flowRoute(doc.location)
    if (routesEquivalent(actual, frame.route)) {
      redirectSince = 0
      reachedRoute = true
      return true
    }
    if (!reachedRoute && routesEquivalent(actual, frame.startRoute)) {
      redirectSince = 0
      return !stepsDone
    }
    // Allow brief same-origin intermediate redirect hops (e.g. /draft/<stale> -> / -> /draft/<fresh>)
    // to settle, while still failing fast on confirmed auth redirects or persistent route mismatches.
    redirectSince ||= performance.now()
    const settleLimit = !expectAuth && isAuthRoute(actual) ? 350 : 600
    if (performance.now() - redirectSince >= settleLimit) {
      const err = Error('Redirected to ' + actual)
      err.stage = 'redirect'
      err.actualRoute = actual
      throw err
    }
    return false
  }
  let stepsDone = false
  const lastAction = frame.steps.findLastIndex(step => step.op !== 'expectText')
  for (const [index, step] of frame.steps.entries()) {
    if (isRecipeStep(step)) {
      await runRecipeStep(doc, step, { observe: observePage, hasText: hasVisibleText, timeoutMs,
        alive: () => { routeStillMatches(); return current() }, absentText: index === lastAction ? frame.expectText : null })
      guard?.afterStep()
      continue
    }
    let control
    try {
      control = await waitFor(() => routeStillMatches() && findControl(doc, step), current, () => doc, timeoutMs)
    } catch (error) {
      if (!error.stage) {
        error.stage = 'control'
        error.controlLabel = step.label
      }
      throw error
    }
    openControl(control)
    guard?.afterStep()
  }
  stepsDone = true
  try {
    const checkpointTimeout = frame.kind === 'component-matrix' ? 25000 : timeoutMs
    let mismatchHeading = null
    let mismatchSince = 0
    await waitFor(() => {
      if (!routeStillMatches()) return false
      if (matchesCheckpoint(doc, frame)) return true
      // Fail fast on step-free, checkpoint-free frames when a different non-empty
      // heading (e.g. "404 Not Found" or "Thread unavailable") stays settled.
      if (frame.heading && !frame.steps.length && !frame.checkpoint.length && frame.kind !== 'component-matrix') {
        const actualHeading = observePage(doc, 'heading')
        if (actualHeading && actualHeading !== frame.heading) {
          if (actualHeading !== mismatchHeading) {
            mismatchHeading = actualHeading
            mismatchSince = performance.now()
          } else if (performance.now() - mismatchSince >= 700) {
            const err = Error('Page showed ' + actualHeading)
            err.stage = 'checkpoint'
            err.actualHeading = actualHeading
            throw err
          }
        } else {
          mismatchHeading = null
          mismatchSince = 0
        }
      }
      return false
    }, current, () => doc, checkpointTimeout)
  } catch (error) {
    if (!error.stage) error.stage = 'checkpoint'
    if (error.stage === 'checkpoint' && !error.actualHeading && frame.heading) {
      const actualHeading = observePage(doc, 'heading')
      if (actualHeading && actualHeading !== frame.heading) error.actualHeading = actualHeading
    }
    throw error
  }
  let finishedAnimation = false
  for (const animation of doc.getAnimations()) {
    if (animation.playState === 'running' && animation.playbackRate > 0 &&
        Number.isFinite(animation.effect?.getComputedTiming().endTime)) {
      animation.finish()
      finishedAnimation = true
    }
  }
  if (finishedAnimation) await new Promise(resolve => requestAnimationFrame(resolve))
  if (!current()) return doc
  if (doc !== app.contentDocument) {
    const err = Error('Document navigated during replay')
    err.stage = 'redirect'
    throw err
  }
  const settledRoute = flowRoute(doc.location)
  if (!routesEquivalent(settledRoute, frame.route)) {
    const err = Error('Redirected to ' + settledRoute)
    err.stage = 'redirect'
    err.actualRoute = settledRoute
    throw err
  }
  if (!matchesCheckpoint(doc, frame)) {
    const err = Error('State did not remain visible')
    err.stage = 'checkpoint'
    throw err
  }
  return doc
}

// `retryReload` replays once more when the page reloads itself mid-replay (a dev server
// re-optimizing dependencies); the caller allows it only where writes cannot reach real data.
export async function replayFrame(app, frame, current, { retryReload = false, staleDocument = null } = {}) {
  const loadStart = performance.now()
  const loadTimeout = Math.max(4500, Math.min(12000, lastObservedLoadMs ? Math.round(lastObservedLoadMs * 2.5) : 7000))
  const entryRoute = frame.startRoute ?? frame.route
  const expectAuth = isAuthRoute(entryRoute)
  let lastRoute = null
  let authRedirectSince = 0
  let doc
  try {
    doc = await waitFor(() => {
      const loaded = app.contentDocument
      if (!loaded || loaded === staleDocument || loaded.readyState === 'loading') return false
      const actual = flowRoute(loaded.location)
      const hasContent = hasRenderedText(loaded)
      if (hasContent) {
        lastRoute = actual
        if (!expectAuth && isAuthRoute(actual)) {
          authRedirectSince ||= performance.now()
          if (performance.now() - authRedirectSince >= 350) {
            const err = Error('Redirected to authentication route')
            err.stage = 'redirect'
            err.actualRoute = actual
            throw err
          }
        } else {
          authRedirectSince = 0
        }
      }
      return routesEquivalent(actual, entryRoute) && hasContent && loaded
    }, current, () => app.contentDocument, loadTimeout)
    lastObservedLoadMs = Math.max(lastObservedLoadMs * 0.5, performance.now() - loadStart)
  } catch (error) {
    if (!error.stage) {
      if (lastRoute && !routesEquivalent(lastRoute, entryRoute)) {
        error.stage = 'redirect'
        error.actualRoute = lastRoute
      } else {
        error.stage = 'load'
      }
    }
    throw error
  }
  try { return await replayStepsAndCheckpoint(doc, app, frame, current) }
  catch (error) {
    if (error.stage !== 'reloaded' || !retryReload || !current()) throw error
    const stale = app.contentDocument
    app.src = entryRoute
    return replayFrame(app, frame, current, { staleDocument: stale })
  }
}
