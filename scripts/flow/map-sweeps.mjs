// Session bootstrap/attach, theme sweeps (light/dark), and generic API edge-state capture.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { blocksForwarded, guardWebSockets } from './capture-context.mjs'
import { captureDataSettings } from './repo-config.mjs'
import { waitForSignedIn } from './sign-in.mjs'

// A saved session or sign-in page captures logged-in screens and writes their
// screenshots to disk, so it needs the person's attestation that the data is fake.
export function refuseUnattestedSession({ bootstrapUrl, storageStatePath, guard, source }) {
  if (!bootstrapUrl && !storageStatePath) return
  // Guardrail: see docs/decisions/sandbox-declarative.md
  // The bootstrap browser would reach the real app server outside the sandbox, and a real session is never used there.
  if (guard?.sandbox) {
    throw Error('Signed-in capture refused: sandbox mode never signs in. ' + (source === 'signIn' ? 'The private signIn setting' : storageStatePath ? '--storage-state' : '--bootstrap-url') +
      ' would reach the real app server outside the sandbox; stubs answer the app\'s sign-in calls instead. ' +
      (source === 'signIn' ? 'Remove the saved session: node scripts/flow/config-cli.mjs <repo> unset signIn' : 'Rerun without it.'))
  }
  if (guard?.synthetic) return
  const saved = source === 'signIn'
  throw Error('Signed-in capture refused: ' + (saved ? 'the private signIn setting' : storageStatePath ? '--storage-state' : '--bootstrap-url') +
    ' captures logged-in screens and saves their screenshots to disk, so it needs fake (synthetic) data. ' +
    "If this app shows only synthetic data, rerun with --data synthetic or set data: 'synthetic' in the local project config." +
    (saved ? ' Otherwise remove the saved session: node scripts/flow/config-cli.mjs <repo> unset signIn' : ''))
}

// Flags win; otherwise the private signIn setting supplies the session. Either
// one is refused before any output unless synthetic data is attested.
export async function signedInSession(appRoot, { bootstrapUrl, storageStatePath, data, guard }) {
  let session = { bootstrapUrl, storageStatePath, source: 'flag' }
  if (!bootstrapUrl && !storageStatePath) {
    const { signIn } = await captureDataSettings(appRoot, data ? { data } : {})
    session = { bootstrapUrl: signIn?.bootstrapUrl ?? null, storageStatePath: signIn?.storageStatePath ?? null, source: 'signIn' }
  }
  refuseUnattestedSession({ ...session, guard })
  if (session.source === 'signIn' && session.storageStatePath && !existsSync(session.storageStatePath))
    throw Error('The saved sign-in session is missing. Sign in again with npm run open -- <repo> --sign-in <sign-in-url> --data synthetic')
  return session
}

export async function resolveSessionOptions(browser, start, viewport, { bootstrapUrl, storageStatePath, guard = null, source } = {}) {
  refuseUnattestedSession({ bootstrapUrl, storageStatePath, guard, source })
  if (storageStatePath) {
    const storageState = JSON.parse(await readFile(resolve(storageStatePath), 'utf8'))
    return { storageState, allowSameOriginWebSocket: true, guard }
  }
  if (!bootstrapUrl) return { guard }
  const bootContext = await browser.newContext({ viewport, reducedMotion: 'reduce', serviceWorkers: guard?.serviceWorkers ?? 'block' })
  // Sign-in may post to its own pages; synthetic capture still blocks unmocked backend paths.
  if (guard) {
    await bootContext.route('**/*', entry => (blocksForwarded(guard, entry.request(), start.origin) ? entry.abort() : entry.fallback()).catch(() => {}))
    await guardWebSockets(bootContext, guard, start.origin, { sameOriginOnly: false })
  }
  try {
    const bootPage = await bootContext.newPage()
    await bootPage.goto(bootstrapUrl, { waitUntil: 'domcontentloaded', timeout: 15000 })
    const timeoutMs = Number(process.env.INSPECTOR_SIGN_IN_TIMEOUT_MS) || 15000
    const { signedIn } = await waitForSignedIn(bootPage, { origin: start.origin, signInPath: new URL(bootstrapUrl).pathname, timeoutMs })
    if (!signedIn) console.error('The sign-in page did not reach the app within ' + Math.round(timeoutMs / 1000) + ' seconds. Capturing with the session it set.')
    return { storageState: await bootContext.storageState(), allowSameOriginWebSocket: true, guard }
  } finally {
    await bootContext.close()
  }
}

export async function captureThemeSweeps(page, { base, route, origin, themes = [], capture, audit, connections, scans }) {
  const extras = themes.filter(theme => theme && theme !== 'light')
  if (!extras.length) return
  const prior = await page.evaluate(() => ({
    dark: document.documentElement.classList.contains('dark'),
    dataTheme: document.documentElement.getAttribute('data-theme'),
    colorScheme: document.documentElement.style.colorScheme,
  })).catch(() => ({ dark: false, dataTheme: null, colorScheme: '' }))
  for (const theme of extras) {
    try {
      await page.emulateMedia({ colorScheme: theme === 'dark' ? 'dark' : 'light' })
      await page.evaluate(mode => {
        document.documentElement.classList.toggle('dark', mode === 'dark')
        document.documentElement.setAttribute('data-theme', mode)
        document.documentElement.style.colorScheme = mode
      }, theme)
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const label = `${base.label} (${theme === 'dark' ? 'Dark' : theme})`
      const frame = await capture(page, route, label, [], base.checkpoint, base.heading, { theme })
      connections.push({ from: base.id, to: frame.id, action: theme === 'dark' ? 'Dark theme' : theme, observed: true })
      const scan = await audit(page, frame, origin).catch(() => null)
      if (scan) scans.push({ ...scan, theme })
    } finally {
      await page.emulateMedia({ colorScheme: 'light' }).catch(() => {})
      await page.evaluate(prev => {
        document.documentElement.classList.toggle('dark', prev.dark)
        if (prev.dataTheme === null) document.documentElement.removeAttribute('data-theme')
        else document.documentElement.setAttribute('data-theme', prev.dataTheme)
        document.documentElement.style.colorScheme = prev.colorScheme
      }, prior).catch(() => {})
    }
  }
}

// Runs inside the page before app code. Mock-served responses never reach the
// network, so Empty and Error rewrite fetch/XHR results in-page instead.
function installEdgeRewrite({ mode, skipPaths }) {
  const skipped = new Set(skipPaths)
  const auth = /\/(?:me|auth|session|sessions|login|logout|token|refresh)(?:[/._-]|$)/i
  const state = window.__inspectorEdge = { count: 0, last: 0 }
  const emptied = value => {
    if (Array.isArray(value)) return []
    if (!value || typeof value !== 'object') return value
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (Array.isArray(item) && /^(?:items|edges|nodes|data|results|rows|records|list|entries)$/i.test(key)) out[key] = []
      else if (typeof item === 'number' && /^(?:total|count|totalCount|totalItems|totalResults|total_count|totalPages)$/.test(key)) out[key] = 0
      else if (/^has(?:Next|Previous)Page$|^has_more$|^hasMore$/.test(key)) out[key] = false
      else if (/^(?:next|nextCursor|endCursor|next_page|nextPage)$/.test(key) && typeof item !== 'object') out[key] = null
      else out[key] = emptied(item)
    }
    return out
  }
  const graphOperation = body => {
    try {
      const { operationName, query } = JSON.parse(String(body ?? ''))
      return { name: operationName ?? '', field: /\{\s*(\w+)/.exec(query ?? '')?.[1] ?? '' }
    } catch { return null }
  }
  const targeted = (method, address, body) => {
    const url = new URL(address, location.href)
    if (url.origin !== location.origin || auth.test(url.pathname)) return false
    if (/graphql/i.test(url.pathname)) {
      const operation = graphOperation(body)
      return Boolean(operation) && !/^(?:me|viewer|session|currentUser|auth)/i.test(operation.name || operation.field) && !/mutation/i.test(String(body))
    }
    if (skipped.has(url.pathname)) return false
    return /^(?:GET|HEAD)$/i.test(method || 'GET')
  }
  const errorBody = JSON.stringify({ error: 'Simulated server error', errors: [{ message: 'Simulated server error' }], data: null })
  const transform = text => JSON.stringify(emptied(JSON.parse(text)))
  const touch = () => { state.count++; state.last = performance.now() }
  const nativeFetch = window.fetch
  window.fetch = async function (input, init) {
    const request = input instanceof Request ? input : null
    const method = init?.method ?? request?.method ?? 'GET'
    const body = init?.body ?? (request && /graphql/i.test(request.url) ? await request.clone().text().catch(() => '') : undefined)
    const response = await nativeFetch.call(this, input, init)
    if (!targeted(method, request?.url ?? String(input), body) || !/json/i.test(response.headers.get('content-type') ?? '')) return response
    touch()
    if (mode === 'error') return new Response(errorBody, { status: 500, statusText: 'Internal Server Error', headers: { 'content-type': 'application/json' } })
    try {
      return new Response(transform(await response.clone().text()), { status: response.status, statusText: response.statusText, headers: response.headers })
    } catch { return response }
  }
  const proto = XMLHttpRequest.prototype
  const open = proto.open, send = proto.send
  const own = name => Object.getOwnPropertyDescriptor(proto, name).get
  const readStatus = own('status'), readText = own('responseText'), readResponse = own('response'), readState = own('readyState')
  proto.open = function (method, url, ...rest) { this.__edge = { method, url: String(url) }; return open.call(this, method, url, ...rest) }
  proto.send = function (body) { if (this.__edge) this.__edge.body = body; return send.call(this, body) }
  const rewritten = xhr => {
    const edge = xhr.__edge
    if (!edge || readState.call(xhr) !== 4 || !targeted(edge.method, edge.url, edge.body) || !/json/i.test(xhr.getResponseHeader('content-type') ?? '')) return false
    if (!edge.counted) { edge.counted = true; touch() }
    return true
  }
  Object.defineProperty(proto, 'status', { configurable: true, get() { return rewritten(this) && mode === 'error' ? 500 : readStatus.call(this) } })
  Object.defineProperty(proto, 'responseText', { configurable: true, get() {
    const text = readText.call(this)
    if (!rewritten(this)) return text
    try { return mode === 'error' ? errorBody : transform(text) } catch { return text }
  } })
  Object.defineProperty(proto, 'response', { configurable: true, get() {
    const value = readResponse.call(this)
    if (!rewritten(this) || !['', 'text', 'json'].includes(this.responseType)) return value
    try {
      const text = mode === 'error' ? errorBody : transform(this.responseType === 'json' ? JSON.stringify(value) : value)
      return this.responseType === 'json' ? JSON.parse(text) : text
    } catch { return value }
  } })
}

const pageText = page => page.evaluate(() => document.body?.innerText.trim().slice(0, 600) ?? '').catch(() => '')

// Retrying data clients (React Query backs off 1s, 2s, 4s) show their error UI
// only after the last retry. Wait for rewrites to go quiet and the text to hold.
async function settleEdge(page, quietMs, limitMs = 15000) {
  const deadline = Date.now() + limitMs
  let text = await pageText(page), stableSince = Date.now()
  while (Date.now() < deadline) {
    await page.waitForTimeout(150)
    const next = await pageText(page)
    if (next !== text) { text = next; stableSince = Date.now() }
    const { idle, count } = await page.evaluate(() => ({ idle: performance.now() - (window.__inspectorEdge?.last ?? 0),
      count: window.__inspectorEdge?.count ?? 0 })).catch(() => ({ idle: 0, count: 0 }))
    // A page with no data calls has nothing to retry.
    if (idle >= (count ? quietMs : 1000) && Date.now() - stableSince >= 400) break
  }
  return text
}

// Empty and Error run in throwaway contexts, never in the warm tabs. Auth and
// requests shared across routes keep their real (mocked) answers.
export async function captureEdgeStates({ newContext, base, route, open, capture, connections, sharedPaths = [], isAuthRoute, flowRoute }) {
  const modes = [
    { key: 'empty', label: 'Empty state', quietMs: 700 },
    { key: 'error', label: 'Error state', quietMs: 4500 },
  ]
  for (const mode of modes) {
    const context = await newContext()
    try {
      const page = await context.newPage()
      let crashed = false
      page.on('pageerror', () => { crashed = true })
      await open(page, route)
      const baselineText = await pageText(page)
      await context.addInitScript(installEdgeRewrite, { mode: mode.key, skipPaths: sharedPaths })
      await page.goto('about:blank')
      await open(page, route)
      const text = await settleEdge(page, mode.quietMs)
      const landed = flowRoute(new URL(page.url()))
      // A login bounce, a crash or an untouched page is not an Empty or Error screen.
      if (landed !== route || isAuthRoute(landed) || crashed || !text || text === baselineText) continue
      if (!await page.evaluate(() => window.__inspectorEdge?.count ?? 0)) continue
      const heading = await page.evaluate(() => (document.querySelector('main h1, main h2, h1')?.innerText ?? '').trim()).catch(() => '')
      const frame = await capture(page, route, `${base.label} · ${mode.label}`, [], [], heading || base.heading, {
        edgeState: mode.key,
        reopenable: false,
        reopenReason: `Synthetic ${mode.key} preview (screenshot only).`,
      })
      connections.push({ from: base.id, to: frame.id, action: mode.label, observed: true })
    } catch { /* Skip routes that refuse in-page fault injection. */ }
    finally {
      await context.close().catch(() => {})
    }
  }
}

// Secondary synthetic scenarios: base routes only, screenshot-only, and saved
// only when the screen differs from the default scenario's picture.
export async function captureScenarios({ scenarios, newContext, bases, baseShots, open, capture, connections, flowRoute, sha256 }) {
  for (const [name, scenario] of Object.entries(scenarios)) {
    const context = await newContext()
    try {
      if (scenario.localStorage) {
        await context.addInitScript(entries => {
          try { for (const [key, value] of entries) localStorage.setItem(key, value) } catch { /* Restricted storage. */ }
        }, Object.entries(scenario.localStorage))
      }
      const page = await context.newPage()
      for (const base of bases) {
        const target = new URL(base.route, 'http://scenario.invalid')
        for (const [key, value] of Object.entries(scenario.query ?? {})) target.searchParams.set(key, value)
        try {
          await page.goto('about:blank')
          await open(page, target.pathname + target.search + target.hash)
          const landed = new URL(page.url())
          for (const key of Object.keys(scenario.query ?? {})) landed.searchParams.delete(key)
          if (flowRoute(landed) !== base.route) continue
          const png = await page.screenshot({ animations: 'disabled', timeout: 5000 })
          if (sha256(png) === baseShots.get(base.id)) continue
          const frame = await capture(page, base.route, base.label + ' · ' + name, [], [], base.heading, {
            png, scenario: name, reopenable: false, reopenReason: 'Synthetic scenario preview (screenshot only).',
          })
          connections.push({ from: base.id, to: frame.id, action: 'Scenario: ' + name, observed: true })
        } catch { /* A scenario that cannot open this route adds no screen. */ }
      }
    } finally {
      await context.close().catch(() => {})
    }
  }
}
