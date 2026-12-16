// Generic visual readiness, conservative Escape reset, and run-wide duplicate screen detection.
import { flowRoute, observePage, renderedText, tierTwoRoles } from './page-state.mjs'

// Runs in the page with renderedText passed in, so text inside open shadow roots counts.
function visualBusy(textOf) {
  const visible = el => {
    if (!el || el.closest('[hidden], [inert], [aria-hidden="true"]')) return false
    const r = el.getBoundingClientRect()
    return r.width > 16 && r.height > 8 && getComputedStyle(el).visibility === 'visible'
  }
  const root = document.querySelector('main, [role="main"]') || document.body
  const busySel = '[aria-busy="true"], [role="progressbar"], [data-loading="true"], [data-state="loading"], [data-slot="skeleton"], .animate-pulse, [class*="skeleton" i]'
  const hasBusy = [...root.querySelectorAll(busySel)].some(visible)
  const mainEl = document.querySelector('main, [role="main"]')
  const emptyMain = Boolean(mainEl && textOf(mainEl, 8).length < 8 && textOf(document, 21).length > 20)
  return hasBusy || emptyMain
}

export async function waitForVisualReady(page, maxWaitMs = 1800) {
  const deadline = Date.now() + maxWaitMs
  const probe = `(${visualBusy})(${renderedText})`
  while (Date.now() < deadline) {
    const busy = await page.evaluate(probe).catch(() => false)
    if (!busy) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))).catch(() => {})
}

export async function readThemeFlags(page) {
  return page.evaluate(() => ({
    dark: document.documentElement.classList.contains('dark'),
    dataTheme: document.documentElement.getAttribute('data-theme') || '',
  })).catch(() => ({ dark: false, dataTheme: '' }))
}

export async function matchesBaseline(page, route, baseline) {
  try {
    if (flowRoute(new URL(page.url())) !== route) return false
    const [observed, theme] = await Promise.all([page.evaluate(observePage, 'surfaces-v2'), readThemeFlags(page)])
    if (theme.dark !== baseline.theme.dark || theme.dataTheme !== baseline.theme.dataTheme) return false
    return JSON.stringify(observed.surfaces) === baseline.surfacesKey
  } catch {
    return false
  }
}

export async function tryResetWithEscape(page, route, baseline) {
  // Only reuse Escape when a surface actually opened and closes back to baseline.
  if (await matchesBaseline(page, route, baseline)) return false
  await page.keyboard.press('Escape').catch(() => {})
  const deadline = Date.now() + 300
  while (Date.now() < deadline) {
    if (await matchesBaseline(page, route, baseline)) return true
    await new Promise(resolve => setTimeout(resolve, 40))
  }
  return false
}

// A base screen's identity: its title and full visible text, read like the readiness check
// (light DOM, else open shadow roots). Near-empty loading shells get none, so they are never
// treated as the same screen.
export async function baseScreenIdentity(page) {
  const { title, text } = await page.evaluate(`({ title: document.title.trim(),
    text: (${renderedText})(document, Infinity).replace(/\\s+/g, ' ').trim() })`).catch(() => ({ title: '', text: '' }))
  return text.length >= 16 && !/^loading[. …]*$/i.test(text) ? JSON.stringify([title, text]) : null
}

// An opened state's identity: the controls clicked plus the full text of what opened.
// The same control opening different content on another page stays distinct.
// A surface without text (a bare selected tab) gives no run-wide identity.
export async function openedStateIdentity(page, steps, additions) {
  const { surfaces } = await page.evaluate(observePage, 'surface-text')
  const overlays = additions.some(added => tierTwoRoles.has(added.role)) ? await page.evaluate(observePage, 'overlays').then(found => found.overlays) : []
  const texts = additions.map(added => [...surfaces, ...overlays].find(open => open.role === added.role && open.label === added.label)?.text ?? '')
  const clicks = steps.map(step => [step.role, step.label, Boolean(step.popup), step.nth ?? null])
  return texts.every(Boolean) ? JSON.stringify([clicks, additions, texts]) : null
}

// Open surfaces once they hold still for 200 ms (at most one second).
export async function settledSurfaces(page, surfaces) {
  const deadline = Date.now() + 1000
  let last = JSON.stringify(surfaces)
  let since = Date.now()
  while (Date.now() < deadline && Date.now() - since < 200) {
    await new Promise(resolve => setTimeout(resolve, 50))
    const now = (await page.evaluate(observePage, 'page-v2')).surfaces
    const key = JSON.stringify(now)
    if (key !== last) { last = key; since = Date.now(); surfaces = now }
  }
  return surfaces
}

// What one probe opened, for "open two, then decide": the surfaces' roles and the words they show.
// Two records' detail dialogs share their field names; two different menus or panels share little.
export async function openedKind(page, additions) {
  const { surfaces } = await page.evaluate(observePage, 'surface-text')
  const text = additions.map(added => surfaces.find(item => item.role === added.role && item.label === added.label)?.text ?? added.label).join(' ')
  return { key: additions.map(added => added.role).join(','), words: [...new Set(text.toLowerCase().match(/[\p{L}]{2,}/gu) ?? [])] }
}
// Both opened nothing, both went to the same route pattern, or both opened the same roles with mostly the same words.
function alike(a, b) {
  if (typeof a === 'string' || typeof b === 'string') return a === b
  if (a.key !== b.key) return false
  const shared = a.words.filter(word => b.words.includes(word)).length
  return shared / Math.max(1, new Set([...a.words, ...b.words]).size) >= .5
}

// Open two, then decide: differently named controls in the same slot of repeated rows or cards stop
// after two probes that open the same kind of thing. A toolbar whose controls open different panels keeps going.
export function createRepeatGate(groupOf) {
  const groups = new Map()
  return {
    // The group to report this probe's kind to, or 'skip' once its group proved alike.
    enter(trigger) {
      const key = groupOf(trigger)
      if (!key) return null
      const group = groups.get(key) ?? groups.set(key, { kinds: [], skipped: 0, similar: false }).get(key)
      if (!group.similar) return group
      group.skipped++
      return 'skip'
    },
    record(group, result) {
      if (!group || !result?.kind || result.kind === 'none') return
      group.kinds.push(result.kind)
      if (group.kinds.length === 2) group.similar = alike(...group.kinds)
    },
    gaps: (route, extra = {}) => [...groups].filter(([, group]) => group.skipped)
      .map(([key, group]) => ({ route, reason: 'Similar items not opened', skipped: group.skipped, group: key, ...extra })),
  }
}

// Guardrail: see docs/decisions/deterministic-frame-owners.md
// Shared screens and states belong to the best-ranked route: the start route, then routes in
// plain code-point order. The rank never depends on which parallel tab got there first.
export function routeRank(startRoute) {
  return (a, b) => Number(b === startRoute) - Number(a === startRoute) || (a < b ? -1 : a > b ? 1 : 0)
}

// One capture per distinct screen across the whole run. `claim` checks and reserves an
// identity in one synchronous step, so parallel tabs never race. A repeat from a worse-ranked
// route returns the owner and is listed on its frame's `alsoOn` routes; a better-ranked route
// takes the identity over, and the frame it replaces is listed by `displaced()` for removal.
export function createCaptureRegistry(compare = routeRank('/')) {
  const owners = new Map()
  const displaced = []
  let duplicates = 0
  const listAlso = (owner, route) => {
    if (route === owner.route || owner.alsoOn.includes(route)) return
    owner.alsoOn = [...owner.alsoOn, route].sort(compare)
    if (owner.frame) owner.frame.alsoOn = owner.alsoOn
  }
  return {
    has(identity) { return owners.has(identity) },
    claim(identity, route) {
      const owner = owners.get(identity)
      if (!owner) {
        owners.set(identity, { route, frame: null, alsoOn: [], replaced: [] })
        return null
      }
      duplicates++
      if (owner.sealed || route === owner.route || compare(route, owner.route) > 0) {
        listAlso(owner, route)
        return owner
      }
      if (owner.frame) displaced.push({ frame: owner.frame, owner })
      owner.replaced.push({ route: owner.route, frame: owner.frame })
      const previous = owner.route
      Object.assign(owner, { route, frame: null })
      owner.alsoOn = owner.alsoOn.filter(other => other !== route)
      listAlso(owner, previous)
      return null
    },
    settle(identity, frame) {
      const owner = owners.get(identity)
      if (!owner) return
      // Taken over while this capture was still running.
      if (frame.route !== owner.route) {
        displaced.push({ frame, owner })
        const replaced = owner.replaced.find(item => item.route === frame.route)
        if (replaced) replaced.frame = frame
        return
      }
      owner.frame = frame
      if (owner.alsoOn.length) frame.alsoOn = owner.alsoOn
    },
    // A capture that failed after its claim frees the identity, or hands it back to the route it took it from
    // (even when that earlier route is still mid-capture and has not called settle yet).
    // If a route that was already superseded fails, drop it from `replaced` so a later release never revives it.
    release(identity, route) {
      const owner = owners.get(identity)
      if (!owner) return
      if (route && owner.route !== route) {
        for (let i = owner.replaced.length; i--;) {
          if (owner.replaced[i].route !== route) continue
          const [gone] = owner.replaced.splice(i, 1)
          const at = gone.frame ? displaced.findIndex(item => item.frame === gone.frame) : -1
          if (at >= 0) displaced.splice(at, 1)
        }
        return
      }
      const back = owner.replaced.pop()
      if (!back) { owners.delete(identity); return }
      if (back.frame) {
        const at = displaced.findIndex(item => item.frame === back.frame)
        if (at >= 0) displaced.splice(at, 1)
      }
      Object.assign(owner, { route: back.route, frame: back.frame })
      owner.alsoOn = owner.alsoOn.filter(other => other !== back.route)
      if (back.frame) {
        if (owner.alsoOn.length) back.frame.alsoOn = owner.alsoOn
        else delete back.frame.alsoOn
      }
    },
    // Frames a better-ranked route replaced, each once, with the owner that replaced them.
    displaced() { return displaced.splice(0) },
    // Owners so far are final: a later batch of routes may repeat them but not take them over.
    seal() { for (const owner of owners.values()) owner.sealed = true },
    get duplicates() { return duplicates },
  }
}

// Probing order for one batch of routes, so each shared state goes to its rightful owner
// whatever the tab timing. Before a route claims a state nobody owns yet, it waits until every
// better-ranked route listing the same top-level control has finished that control (and what
// opened under it). Better-ranked routes start first, so a wait only points at a running route.
export const controlKey = step => JSON.stringify([step.role, step.label, Boolean(step.popup), step.nth ?? null])
export function createProbeGate(targets, compare) {
  const keysOf = () => new Map(targets.map(target => [target.route, new Set(target.triggers.map(controlKey))]))
  const listed = keysOf()
  const pending = keysOf()
  const waiters = []
  const wake = () => { for (const resolve of waiters.splice(0)) resolve() }
  const listedBy = (keysByRoute, route, key, side) => [...keysByRoute].some(([other, keys]) => keys.has(key) && Math.sign(compare(other, route)) === side)
  return {
    // Controls worse-ranked routes may wait on go first, controls a better-ranked route also
    // lists go last. Decided from the batch's lists, so a route's click order is the same every run.
    order(target) {
      const rank = trigger => {
        const key = controlKey(trigger)
        return listedBy(listed, target.route, key, -1) ? 2 : listedBy(listed, target.route, key, 1) ? 0 : 1
      }
      return [0, 1, 2].flatMap(group => target.triggers.filter(trigger => rank(trigger) === group))
    },
    async waitForBetter(route, step) {
      const key = controlKey(step)
      let waited = false
      while (listedBy(pending, route, key, -1)) {
        waited = true
        await new Promise(resolve => waiters.push(resolve))
      }
      return waited
    },
    done(route, trigger) { pending.get(route)?.delete(controlKey(trigger)); wake() },
    finish(route) { pending.delete(route); wake() },
  }
}
