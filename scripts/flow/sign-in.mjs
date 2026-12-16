// Sign in once to a fake-data sandbox and keep the session in the repo's private
// folder. Capture reuses it only while synthetic data is attested.
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { launchBrowser } from './browser-launch.mjs'
import { loopbackUrl } from './canvas-probe.mjs'
import { blocksForwarded, captureGuard, guardWebSockets } from './capture-context.mjs'
import { forwardedRule } from './proxy-paths.mjs'
import { isAuthRoute } from './replay.mjs'
import { captureDataSettings, privateRepoState, repoSettings, updatePrivateConfig, writePrivateFile } from './repo-config.mjs'

const sessionFile = 'storage-state.json'
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

// Cookies plus web storage entries for the page's origin; grows when a sign-in completes.
export async function authStateSize(page) {
  const cookies = await page.context().cookies().then(list => list.length, () => 0)
  const storage = await page.evaluate(() => { try { return localStorage.length + sessionStorage.length } catch { return 0 } }).catch(() => 0)
  return cookies + storage
}

async function pageSignInSnapshot(page) {
  return page.evaluate(() => ({
    hasPassword: Boolean(document.querySelector('input[type="password"]')),
    text: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 400),
  })).catch(() => ({ hasPassword: false, text: '' }))
}

// Signed in means the page left the sign-in URL for an ordinary app route, or
// (for in-place sign-in on the same URL) stored new cookies/storage AND left
// the sign-in screen (no password input and visible page text changed).
export async function waitForSignedIn(page, { origin, signInPath, baseline = 0, initialText = null, timeoutMs = 15000, quietMs = 400, signal }) {
  const startText = initialText ?? (await pageSignInSnapshot(page)).text
  const deadline = Date.now() + timeoutMs
  let candidate = null, since = 0
  while (Date.now() < deadline && !signal?.aborted) {
    const current = URL.parse(page.url())
    const onApp = current?.origin === origin && !isAuthRoute(current.pathname)
    let done = false
    if (onApp && current.pathname !== signInPath) {
      done = true
    } else if (onApp && await authStateSize(page) > baseline) {
      const snap = await pageSignInSnapshot(page)
      done = !snap.hasPassword && Boolean(snap.text) && snap.text !== startText
    }
    if (!done) candidate = null
    else if (candidate !== current.href) { candidate = current.href; since = Date.now() }
    else if (Date.now() - since >= quietMs) {
      await page.waitForLoadState('load', { timeout: 5000 }).catch(() => {})
      return { signedIn: true, url: current.href }
    }
    await pause(100)
  }
  return { signedIn: false, url: page.url() }
}

function scopeStorageState(state, target) {
  const host = target.hostname.toLowerCase()
  const cookies = (state.cookies ?? []).filter(cookie => {
    const domain = String(cookie.domain ?? '').replace(/^\./, '').toLowerCase()
    return domain === host
  })
  const origins = (state.origins ?? []).filter(entry => entry.origin === target.origin)
  return { cookies, origins }
}

// Path segments that name a sign-in or session call. Blocking one means the
// sign-in can never finish, so --sign-in stops at once instead of waiting.
// Broad names (session, token, me) match only as the final segment, and telemetry/analytics paths never stop sign-in.
const telemetrySegment = /^(?:telemetry|analytics|metrics|tracking|beacon|rum)$/i
const strictAuthSegment = /^(?:auth|authenticate|login|log-in|signin|sign-in|oauth|oauth2|pair|sso)$/i
const leafAuthSegment = /^(?:session|sessions|token|tokens|me|whoami)$/i
export function looksLikeAuthPath(pathname) {
  const segments = String(pathname).split('/').filter(Boolean).map(segment => segment.replace(/\.[a-z0-9]+$/i, ''))
  if (!segments.length || segments.some(segment => telemetrySegment.test(segment))) return false
  return segments.some(segment => strictAuthSegment.test(segment)) || leafAuthSegment.test(segments.at(-1))
}

const blockedLine = entry => entry.method + ' ' + entry.path + ' (' + entry.source + ')'

// Report each blocked backend call once, and stop sign-in when the app's own
// sign-in call is the one blocked. Only path names are logged, never bodies.
export function signInBlockReporter({ log, onAuthBlocked }) {
  const seen = new Map()
  return {
    seen: () => [...seen.values()],
    report(method, pathname, source, prefix) {
      const key = method + ' ' + pathname
      if (seen.has(key)) return
      const entry = { method, path: pathname, source, prefix }
      seen.set(key, entry)
      log('Blocked ' + blockedLine(entry) + ': synthetic data never lets an unmocked call reach the backend behind the dev proxy.')
      if (looksLikeAuthPath(pathname)) onAuthBlocked(entry)
    },
  }
}

function authBlockedMessage(entry) {
  const prefix = entry.prefix ?? '/' + (entry.path.split('/')[1] ?? '')
  return 'Sign-in stopped: the app\'s sign-in call ' + entry.method + ' ' + entry.path + ' was blocked because ' + entry.source +
    ' forwards it to a backend, and synthetic data never lets an unmocked call reach one. Mock this path in the app (for example with Mock Service Worker), ' +
    'or, if ' + prefix + ' goes to a local backend seeded only with fake data, attest it: node scripts/flow/config-cli.mjs <repo> set syntheticApi \'["' + prefix + '"]\' ' +
    '(its dev-proxy target must be a literal http://localhost:<port> address). Nothing was saved.'
}

export function refuseUnattestedSignIn(data) {
  if (data === 'synthetic') return
  throw Error('Sign-in refused: a saved session captures logged-in screens, so Inspector only signs in to apps that show fake (synthetic) data. ' +
    "If this app shows only synthetic data, rerun with --data synthetic or run node scripts/flow/config-cli.mjs <repo> set data synthetic. Nothing was saved.")
}

export async function signInOnce(repo, address, { data, headless = false, timeoutMs = 5 * 60_000, log = console.log } = {}) {
  const target = loopbackUrl(address)
  const root = await realpath(repo)
  const settings = await captureDataSettings(root, data ? { data } : {})
  refuseUnattestedSignIn(settings.data)
  // Guardrail: see docs/decisions/sandbox-declarative.md
  if (settings.sandbox) throw Error('Sign-in is not used in sandbox mode: stubs answer the app\'s sign-in calls, and real sessions never reach the app server.')
  const { appRoot } = await repoSettings(root)
  // The same backend block as capture: unmocked forwarded paths never reach a real API.
  const guard = await captureGuard(appRoot ?? root, target.origin, data ? { data } : {})
  const stop = new AbortController()
  let authBlocked = null
  const blocked = signInBlockReporter({ log, onAuthBlocked: entry => { authBlocked ??= entry; stop.abort() } })
  const browser = await launchBrowser({ headless })
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, serviceWorkers: guard.serviceWorkers })
    await context.route('**/*', entry => {
      const request = entry.request()
      if (!blocksForwarded(guard, request, target.origin)) return entry.fallback().catch(() => {})
      const { pathname } = new URL(request.url())
      const rule = forwardedRule(guard.rules, pathname, request.resourceType())
      blocked.report(request.method(), pathname, rule?.source ?? 'dev proxy', rule?.prefix)
      return entry.abort().catch(() => {})
    })
    await guardWebSockets(context, guard, target.origin, {
      sameOriginOnly: false,
      onBlocked: (pathname, rule) => blocked.report('WEBSOCKET', pathname, rule?.source ?? 'dev proxy', rule?.prefix),
    })
    const page = await context.newPage()
    await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(error => { if (!authBlocked) throw error })
    if (authBlocked) throw Error(authBlockedMessage(authBlocked))
    const signInPath = new URL(page.url()).pathname
    if (!headless) log('Sign in to the fake-data app in the browser window. Inspector saves the session when you reach the app.')
    const result = await waitForSignedIn(page, { origin: target.origin, signInPath, baseline: await authStateSize(page), timeoutMs, quietMs: 1000, signal: stop.signal })
    if (authBlocked) throw Error(authBlockedMessage(authBlocked))
    if (!result.signedIn) {
      const seen = blocked.seen()
      throw Error('Sign-in did not finish within ' + Math.round(timeoutMs / 1000) + ' seconds. Nothing was saved.' +
        (seen.length ? ' Blocked backend calls seen: ' + seen.map(blockedLine).join(', ') + '. If the app needs one of them to sign in, mock it in the app ' +
          'or attest a local fake-data backend with node scripts/flow/config-cli.mjs <repo> set syntheticApi \'["/api"]\'.' : ''))
    }
    const file = join(privateRepoState(settings.root), sessionFile)
    const scoped = scopeStorageState(await context.storageState(), target)
    await writePrivateFile(file, JSON.stringify(scoped, null, 2))
    await updatePrivateConfig(settings.root, current => ({ ...current, signIn: { storageState: sessionFile } }))
    log('Signed in. Saved the session to ' + file + '. Fake-data capture now maps the screens behind sign-in.')
    return { ok: true, storageState: file, landed: result.url }
  } finally {
    await browser.close()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { positionals, values } = parseArgs({ allowPositionals: true, options: {
      data: { type: 'string' }, headless: { type: 'boolean' }, timeout: { type: 'string' } } })
    if (positionals.length !== 2) throw Error('Usage: node scripts/flow/sign-in.mjs <repo> <sign-in-url> [--data synthetic] [--headless] [--timeout <seconds>]')
    if (values.data !== undefined && values.data !== 'synthetic') throw Error('Expected --data synthetic')
    await signInOnce(positionals[0], positionals[1], { data: values.data, headless: values.headless,
      ...(values.timeout ? { timeoutMs: Number(values.timeout) * 1000 } : {}) })
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
