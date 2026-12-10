// Share the saved synthetic sign-in (a Playwright storage state) with the
// person's own browser on Proxy-Canvas: loopback cookies become host-only
// Set-Cookie headers and the sign-in origin's localStorage entries are returned.
// Values are never logged.
import { readFile, realpath } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'

const loopbackHosts = ['localhost', '127.0.0.1', '::1', '[::1]']
const bareHost = host => String(host ?? '').toLowerCase().replace(/^\./, '').replace(/^\[(.*)\]$/, '$1')
const isLoopbackHost = host => loopbackHosts.includes(bareHost(host))
// RFC 6265 cookie-name token; values and paths stay printable ASCII inside one header attribute.
const cookieName = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const safeHeaderText = /^[\x20-\x3a\x3c-\x7e]*$/
const sameSites = { strict: 'Strict', lax: 'Lax', none: 'None' }

function loopbackOrigin(value) {
  const url = typeof value === 'string' ? URL.parse(value) : null
  return url && ['http:', 'https:'].includes(url.protocol) && isLoopbackHost(url.hostname) && url.origin === value ? url : null
}

// One host-only Set-Cookie header (no Domain attribute), or null when the cookie
// is expired, not for the sign-in host, or could inject header text.
export function setCookieHeader(cookie, host, now = Date.now()) {
  const { name, value, path = '/', expires, httpOnly, secure, sameSite } = cookie ?? {}
  if (typeof name !== 'string' || typeof value !== 'string' || typeof path !== 'string') return null
  if (!cookieName.test(name) || !safeHeaderText.test(value) || !safeHeaderText.test(path) || !path.startsWith('/')) return null
  if (bareHost(cookie.domain) !== bareHost(host)) return null
  if (typeof expires === 'number' && expires > 0 && expires * 1000 <= now) return null
  const parts = [name + '=' + value, 'Path=' + path]
  if (typeof expires === 'number' && expires > 0) parts.push('Expires=' + new Date(expires * 1000).toUTCString())
  if (httpOnly) parts.push('HttpOnly')
  if (secure) parts.push('Secure')
  // Chromium rejects SameSite=None without Secure; leaving it out gives the Lax default.
  const siteKey = String(sameSite ?? '').toLowerCase()
  const site = Object.hasOwn(sameSites, siteKey) ? sameSites[siteKey] : null
  if (site && (site !== 'None' || secure)) parts.push('SameSite=' + site)
  return parts.join('; ')
}

function effectivePort(url) {
  return url.port || (url.protocol === 'https:' ? '443' : '80')
}

function matchingOriginEntry(state, preferredPort) {
  const entries = (state.origins ?? []).map(entry => ({ entry, url: loopbackOrigin(entry?.origin) })).filter(item => item.url)
  if (preferredPort) {
    const byPort = entries.find(item => effectivePort(item.url) === String(preferredPort))
    if (byPort) return byPort
  }
  return entries[0] ?? null
}

// The single loopback host the sign-in ran on: its saved origin, else its cookies' domain.
function signInHost(state, preferredPort) {
  const origin = matchingOriginEntry(state, preferredPort)
  if (origin) return bareHost(origin.url.hostname)
  const cookie = (state.cookies ?? []).find(item => isLoopbackHost(item?.domain))
  return cookie ? bareHost(cookie.domain) : null
}

export function savedSignInPayload(state, now = Date.now(), { preferredPort = null } = {}) {
  const host = state && typeof state === 'object' ? signInHost(state, preferredPort) : null
  if (!host) return { cookies: [], localStorage: [] }
  const cookies = (Array.isArray(state.cookies) ? state.cookies : []).map(cookie => setCookieHeader(cookie, host, now)).filter(Boolean)
  const origin = matchingOriginEntry(state, preferredPort)?.entry
  const localStorage = (Array.isArray(origin?.localStorage) ? origin.localStorage : [])
    .filter(item => typeof item?.name === 'string' && typeof item?.value === 'string')
    .map(({ name, value }) => ({ name, value }))
  return { cookies, localStorage }
}

// Reads the storage state only when it is a .json file that really lives inside
// the private project folder (no symlink out of it).
export async function readSavedSignIn(file, privateDir, now = Date.now(), options = {}) {
  if (typeof file !== 'string' || !file.endsWith('.json')) return null
  const [real, base] = await Promise.all([realpath(file).catch(() => null), realpath(privateDir).catch(() => null)])
  const path = real && base ? relative(base, real) : ''
  if (!path || path.startsWith('..') || isAbsolute(path)) return null
  let state
  try { state = JSON.parse(await readFile(real, 'utf8')) } catch { return null }
  const payload = savedSignInPayload(state, now, options)
  return payload.cookies.length || payload.localStorage.length ? payload : null
}
