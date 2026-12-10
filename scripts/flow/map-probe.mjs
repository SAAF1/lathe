// Generic visual readiness, conservative Escape reset, and run-wide duplicate screen detection.
import { flowRoute, observePage, renderedText } from './page-state.mjs'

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

// A base screen's identity: its title and full visible text. Near-empty
// loading shells get none, so they are never treated as the same screen.
export async function baseScreenIdentity(page) {
  const { title, text } = await page.evaluate(() => ({ title: document.title.trim(),
    text: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim() })).catch(() => ({ title: '', text: '' }))
  return text.length >= 16 && !/^loading[. …]*$/i.test(text) ? JSON.stringify([title, text]) : null
}

// An opened state's identity: the control plus the full text of what it opened.
// The same control opening different content on another page stays distinct.
// A surface without text (a bare selected tab) gives no run-wide identity.
export async function openedStateIdentity(page, trigger, additions) {
  const { surfaces } = await page.evaluate(observePage, 'surface-text')
  const texts = additions.map(added => surfaces.find(open => open.role === added.role && open.label === added.label)?.text ?? '')
  return texts.every(Boolean) ? JSON.stringify([trigger.role, trigger.label, Boolean(trigger.popup), additions, texts]) : null
}

// One capture per distinct screen across the whole run. `claim` checks and
// reserves an identity in one synchronous step, so parallel tabs never race.
// A repeat returns the owner and is listed on its frame's `alsoOn` routes.
export function createCaptureRegistry() {
  const owners = new Map()
  let duplicates = 0
  return {
    has(identity) { return owners.has(identity) },
    claim(identity, route) {
      const owner = owners.get(identity)
      if (!owner) {
        owners.set(identity, { route, frame: null, alsoOn: [] })
        return null
      }
      duplicates++
      if (route !== owner.route && !owner.alsoOn.includes(route)) {
        owner.alsoOn.push(route)
        if (owner.frame) owner.frame.alsoOn = owner.alsoOn
      }
      return owner
    },
    settle(identity, frame) {
      const owner = owners.get(identity)
      owner.frame = frame
      if (owner.alsoOn.length) frame.alsoOn = owner.alsoOn
    },
    // A capture that failed after its claim frees the identity for the next route.
    release(identity) { owners.delete(identity) },
    get duplicates() { return duplicates },
  }
}
