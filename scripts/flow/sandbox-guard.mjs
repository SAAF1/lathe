// Sandbox mode: a private, local-only switch (sandbox: "declarative") that answers the app's API
// calls from a declarative stub file and keeps every request away from real backends.
// Guardrail: see docs/decisions/sandbox-declarative.md
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { hasMockServiceWorker } from './capture-context.mjs'
import { forwardedPaths, forwardedRule } from './proxy-paths.mjs'
import { privateRepoState, writePrivateFile } from './repo-config.mjs'
import { createSandbox, validateStubs } from './sandbox-stubs.mjs'

export const SANDBOX_HEADER = 'x-lathe-sandbox'
export const MAX_SANDBOX_BODY = 256 * 1024
export const stubFilePath = root => join(privateRepoState(root), 'sandbox-stubs.json')
export const observedFilePath = root => join(privateRepoState(root), 'sandbox-observed.json')
const READS = new Set(['GET', 'HEAD'])
// A same-origin GET that a page script makes (fetch or XHR) is an API read unless it names a real static file.
// Dotted procedure names such as /trpc/user.list are not files; nothing under a GraphQL or tRPC segment is.
const STATIC_FILE = /\/[^/]+\.(?:m?js|cjs|css|map|html?|svg|png|jpe?g|webp|avif|gif|ico|woff2?|ttf|otf|eot|json|wasm|webmanifest|txt)$/i
const API_SEGMENT = /\/(?:trpc|graphql)(?:\/|$)/i
export const isStaticFile = pathname => STATIC_FILE.test(pathname) && !API_SEGMENT.test(pathname)
const CREDENTIAL_HEADERS = ['cookie', 'authorization', 'proxy-authorization', SANDBOX_HEADER, 'if-none-match', 'if-modified-since']

// Same-origin only: no third-party fetch, image, form post, frame, script or module import can leave a sandboxed page.
// No CSP nonce: browsers propagate a script nonce to ES module imports, which would let an inline script import remote code.
export const sandboxCsp = ["default-src 'self'", "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' data: blob:",
  "connect-src 'self'", "frame-src 'self'", "worker-src 'self' blob:", "form-action 'self'", "base-uri 'self'", "object-src 'none'",
  "manifest-src 'self'"].join('; ')
// Inspector's own workspace pages host the app frames; they get the same outbound limits.
export const workspaceCsp = ["default-src 'self'", "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "font-src 'self' data:", "media-src 'self' data: blob:", "connect-src 'self'", "frame-src 'self' blob: data:",
  "worker-src 'self' blob:", "form-action 'self'", "object-src 'none'"].join('; ')

export const credentialFreeHeaders = headers => Object.fromEntries(Object.entries(headers)
  .filter(([name]) => !CREDENTIAL_HEADERS.includes(name.toLowerCase())))

// Server-issued per-frame tags: ls1.<epoch>.<id>.<mac>. A restart changes the epoch, so frames get new sessions.
function sessionTags() {
  const secret = randomBytes(32)
  const epoch = 'ls1.' + randomBytes(6).toString('hex')
  const mac = value => createHmac('sha256', secret).update(value).digest('base64url').slice(0, 22)
  return {
    issue() { const body = epoch + '.' + randomBytes(16).toString('hex'); return body + '.' + mac(body) },
    verify(tag) {
      if (typeof tag !== 'string' || !/^ls1\.[0-9a-f]{12}\.[0-9a-f]{32}\.[\w-]{22}$/.test(tag) || !tag.startsWith(epoch + '.')) return null
      const body = tag.slice(0, tag.lastIndexOf('.'))
      const given = Buffer.from(tag.slice(body.length + 1))
      const expected = Buffer.from(mac(body))
      return given.length === expected.length && timingSafeEqual(given, expected) ? body : null
    },
  }
}

async function readStubs(file) {
  const text = await readFile(file, 'utf8').catch(error => { if (error.code === 'ENOENT') return null; throw error })
  // No stub file yet: observation only. Every API call is refused and recorded for discovery.
  return text === null ? { collections: {}, routes: [] } : validateStubs(text)
}

// Refuses an app that brings its own service-worker mocks; the two cannot be layered.
export async function refuseServiceWorkerApp(origin) {
  if (await hasMockServiceWorker(origin)) {
    throw Object.assign(Error('Sandbox mode refused: the app serves /mockServiceWorker.js (MSW). Sandbox mode never layers on top of an app\'s own service-worker mocks.'),
      { code: 'SANDBOX_SERVICE_WORKER', fix: 'Use the app\'s MSW mocks with data: "synthetic", or remove sandbox: node scripts/flow/config-cli.mjs <repo> unset sandbox', intentional: true })
  }
}

export async function loadSandbox({ root, appRoot, api, upstreamOrigin, persist = true }) {
  if (upstreamOrigin) await refuseServiceWorkerApp(upstreamOrigin)
  const { rules } = await forwardedPaths(appRoot, { api })
  const file = stubFilePath(root)
  const tags = sessionTags()
  let engine = createSandbox(await readStubs(file))
  let mtime = (await stat(file).catch(() => null))?.mtimeMs ?? 0
  let checked = Date.now()
  let stubError = null
  const observed = new Map()
  let writeTimer = null
  const report = () => ({ unstubbed: [...observed.values()].sort((a, b) => (a.method + a.path + (a.operationName ?? '')).localeCompare(b.method + b.path + (b.operationName ?? ''))),
    matched: engine.matched(), stubError })
  function schedule() {
    if (!persist || writeTimer) return
    writeTimer = setTimeout(() => { writeTimer = null; void writePrivateFile(observedFilePath(root), JSON.stringify(report(), null, 2) + '\n').catch(() => {}) }, 100)
  }
  // A new stub file (from discovery) replaces the engine and starts a fresh observation round.
  async function refresh() {
    if (Date.now() - checked < 250) return
    checked = Date.now()
    const next = (await stat(file).catch(() => null))?.mtimeMs ?? 0
    if (next === mtime) return
    mtime = next
    observed.clear()
    try { engine = createSandbox(await readStubs(file)); stubError = null } catch (error) {
      engine = createSandbox({ collections: {}, routes: [] })
      stubError = error.message
    }
    schedule()
  }
  function observe(method, pathname, operationName) {
    const key = method + ' ' + pathname + (operationName ? ' #' + operationName : '')
    const entry = observed.get(key) ?? { method, path: pathname, ...(operationName ? { operationName } : {}), count: 0 }
    entry.count++
    observed.set(key, entry)
    schedule()
  }
  // One decision for a request: { reply } from a stub, { refuse } with a reason, or { pass } to the app server.
  async function decide({ method, pathname, dest, session, body, serviceWorker }) {
    await refresh()
    if (serviceWorker) return { refuse: 'service-worker', message: 'Sandbox mode refuses service workers' }
    const read = READS.has(method)
    const pageCall = !dest || dest === 'empty'
    // Stubs answer page calls and writes only; a navigation, script or image never gets a stub body.
    const result = pageCall || !read ? engine.answer({ method, pathname, body, session }) : null
    if (result?.refused) {
      if (!result.stubbed) observe(method, pathname, operationOf(body))
      return { refuse: result.refused, message: result.json.error }
    }
    if (result) { schedule(); return { reply: result } }
    const forwarded = forwardedRule(rules, pathname, pageCall ? 'fetch' : dest)
    if (!read || forwarded || (pageCall && !isStaticFile(pathname))) {
      observe(method, pathname, read ? undefined : operationOf(body))
      return { refuse: read ? 'unstubbed-read' : 'unstubbed-write', message: 'Sandbox mode refused an unstubbed ' + method + ' ' + pathname }
    }
    return { pass: true }
  }
  return { rules, file, decide, report, issueTag: tags.issue, verifyTag: tags.verify, sessionCount: () => engine.sessionCount() }
}

function operationOf(body) {
  try {
    const name = JSON.parse(body)?.operationName
    return typeof name === 'string' && /^[_A-Za-z][_0-9A-Za-z]{0,63}$/.test(name) ? name : undefined
  } catch { return undefined }
}

let frameSource = null
export async function frameScript(sandbox) {
  frameSource ??= await readFile(new URL('./sandbox-frame.js', import.meta.url), 'utf8')
  return frameSource.replace('__LATHE_SANDBOX_TAG__', sandbox.issueTag())
}

// Reads a request body for the stub engine. Over the cap it resolves null at once and discards the rest
// without destroying the socket, so the caller's 413 reaches the client instead of a reset or a hang.
export function readBody(req, limit = MAX_SANDBOX_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      if (size > limit) return
      size += chunk.length
      if (size > limit) { chunks.length = 0; resolve(null) } else chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
