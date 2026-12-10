// Resolve one React 19 creator frame to an original source position using only the bound app's own
// served scripts. Fetches are limited to the bound loopback origin, capped in size and time, and cached
// by content so a Fast Refresh or HMR update is read fresh.
import { createHash } from 'node:crypto'
import { SourceMap } from 'node:module'
import { evalModule, factoryCalls, headerModule, mappingsHaveColumns, normalizeSource, sourceMappingRef } from './source-locate-generated.mjs'

export const bundleLimits = { maxScriptBytes: 32 * 1024 * 1024, maxMapBytes: 32 * 1024 * 1024, maxParseBytes: 4 * 1024 * 1024,
  timeoutMs: 6000, maxFetches: 24, maxCachedBytes: 96 * 1024 * 1024 }
const loopbackOrigin = /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}$/
export { mappingsHaveColumns, normalizeSource }
export const vendorPath = path => /(?:^|\/)node_modules\//.test(path)
export const locateError = (reason, detail) => Object.assign(Error(detail || reason), { reason })
const sha = text => createHash('sha1').update(text).digest('hex')

export function boundUrl(origin, path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return null
  try {
    const url = new URL(path, origin)
    return url.origin === origin ? url : null
  } catch { return null }
}

export async function boundedFetch(fetchImpl, url, { maxBytes, timeoutMs, headers = {} }) {
  const response = await fetchImpl(url, { redirect: 'error', headers, signal: AbortSignal.timeout(timeoutMs) })
    .catch(error => { throw locateError(error?.name === 'TimeoutError' ? 'bundle-fetch-timeout' : 'bundle-fetch-failed') })
  if (response.status === 304) return { status: 304 }
  if (!response.ok || !response.body) throw locateError('bundle-fetch-failed')
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body.cancel().catch(() => {})
    throw locateError('bundle-too-large')
  }
  const chunks = []
  let total = 0
  try {
    for await (const chunk of response.body) {
      total += chunk.length
      if (total > maxBytes) throw locateError('bundle-too-large')
      chunks.push(chunk)
    }
  } catch (error) {
    await response.body.cancel().catch(() => {})
    throw error.reason ? error : locateError(error?.name === 'TimeoutError' ? 'bundle-fetch-timeout' : 'bundle-fetch-failed')
  }
  return { status: 200, text: Buffer.concat(chunks).toString('utf8'), etag: response.headers.get('etag'),
    lastModified: response.headers.get('last-modified') }
}

export function createBundleReader({ origin, fetchImpl = fetch, cache, limits = bundleLimits }) {
  if (!loopbackOrigin.test(origin)) throw locateError('unsupported-origin')
  let fetches = 0
  const pending = new Map()

  function remember(map, key, value, bytes = 0) {
    if (map.has(key)) cache.bytes -= map.get(key).bytes
    map.delete(key)
    map.set(key, { value, bytes })
    cache.bytes += bytes
    while (cache.bytes > limits.maxCachedBytes && map.size > 1) {
      const [oldest, entry] = map.entries().next().value
      map.delete(oldest)
      cache.bytes -= entry.bytes
    }
  }

  async function fetchText(url, maxBytes) {
    if (++fetches > limits.maxFetches) throw locateError('too-many-bundle-fetches')
    const known = cache.texts.get(url.href)?.value
    const headers = known?.etag ? { 'if-none-match': known.etag } : known?.lastModified ? { 'if-modified-since': known.lastModified } : {}
    const result = await boundedFetch(fetchImpl, url, { maxBytes, timeoutMs: limits.timeoutMs, headers })
    if (result.status === 304 && known) return known
    if (result.status === 304) throw locateError('bundle-fetch-failed')
    const entry = { text: result.text, hash: sha(result.text), etag: result.etag, lastModified: result.lastModified }
    remember(cache.texts, url.href, entry, entry.text.length)
    return entry
  }

  // One fetch per URL per lookup; later lookups revalidate with ETag/Last-Modified.
  function script(path) {
    const url = boundUrl(origin, path)
    if (!url) return Promise.reject(locateError('cross-origin-script'))
    if (!pending.has(url.href)) pending.set(url.href, fetchText(url, limits.maxScriptBytes).then(entry => ({ ...entry, url })))
    return pending.get(url.href)
  }

  async function sourceMap(text, baseUrl) {
    const ref = sourceMappingRef(text)
    if (!ref) return null
    let json
    const data = /^data:application\/json(?:;charset=[^;,]+)?(;base64)?,(.*)$/s.exec(ref)
    if (data) json = data[1] ? Buffer.from(data[2], 'base64').toString('utf8') : decodeURIComponent(data[2])
    else {
      const url = baseUrl && new URL(ref, baseUrl)
      if (!url || url.origin !== origin) throw locateError('cross-origin-source-map')
      json = (await fetchText(url, limits.maxMapBytes)).text
      if (json.length > limits.maxMapBytes) throw locateError('bundle-too-large')
    }
    const key = sha(json)
    if (cache.maps.has(key)) return cache.maps.get(key).value
    let payload
    try { payload = JSON.parse(json) } catch { throw locateError('unreadable-source-map') }
    if (!Array.isArray(payload?.sources) || typeof payload.mappings !== 'string') throw locateError('unreadable-source-map')
    const sourceRoot = typeof payload.sourceRoot === 'string' ? payload.sourceRoot : ''
    const map = { map: new SourceMap(payload), columnAccurate: mappingsHaveColumns(payload.mappings), sourceRoot }
    remember(cache.maps, key, map, json.length)
    return map
  }

  function callsFor(region) {
    if (region.text.length > limits.maxParseBytes) return null
    const key = sha(region.text)
    if (!cache.regions.has(key)) remember(cache.regions, key, factoryCalls(region.text), Math.ceil(region.text.length / 4))
    return cache.regions.get(key).value
  }

  function literalAt(region, line, column) {
    const parsed = callsFor(region)
    const lineStart = parsed?.starts[line - 1 - region.lineOffset]
    if (lineStart === undefined) return null
    const offset = lineStart + column - 1
    const hits = parsed.calls.filter(call => offset >= call.start - 2 && offset <= call.parenAt + 2)
    hits.sort((a, b) => (a.parenAt - a.start) - (b.parenAt - b.start))
    return hits.length ? { literal: hits[0].literal } : null
  }

  function mapped(map, line, column, scriptPath) {
    const entry = map.map.findEntry(line - 1, column - 1)
    if (!entry?.originalSource || entry.generatedLine !== line - 1) return null
    const raw = map.sourceRoot && !entry.originalSource.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(entry.originalSource)
      ? map.sourceRoot.replace(/\/?$/, '/') + entry.originalSource
      : entry.originalSource
    return { source: normalizeSource(raw, scriptPath), line: entry.originalLine + 1,
      column: entry.originalColumn + 1, columnAccurate: map.columnAccurate }
  }

  // Returns { source, position?, columnAccurate?, literal?, via } or throws a locateError.
  async function resolveFrame(frame, scripts) {
    if (/^webpack(?:-internal)?:\/\//.test(frame.url)) {
      const id = frame.url.replace(/^webpack-internal:\/\/\//, '').replace(/^webpack:\/\/[^/]*\//, '')
      const idSource = normalizeSource(id)
      if (idSource && vendorPath(idSource)) return { source: idSource, via: 'module-id' }
      // The module id names no chunk, so search the page's own scripts (newest first). A script that cannot
      // be read is not evidence about this frame; the frame refuses below if no readable script holds it.
      for (const path of scripts) {
        const entry = await script(path).catch(error => { if (error.reason) return null; throw error })
        if (!entry) continue
        const code = evalModule(entry.text, frame.url)
        if (code === null) continue
        const region = { text: code, lineOffset: 0 }
        const map = await sourceMap(code, null)
        const position = map && mapped(map, frame.line, frame.column, null)
        const found = literalAt(region, frame.line, frame.column)
        return { source: position?.source || idSource, position, columnAccurate: position?.columnAccurate === true,
          literal: found?.literal ?? null, via: 'eval-module' }
      }
      throw locateError('module-not-in-page-scripts')
    }
    const entry = await script(frame.url)
    const scriptPath = entry.url.pathname
    const map = await sourceMap(entry.text, entry.url)
    const position = map && mapped(map, frame.line, frame.column, scriptPath)
    let source = position?.source
    let region = { text: entry.text, lineOffset: 0 }
    if (entry.text.length > limits.maxParseBytes || !position) {
      const header = headerModule(entry.text, frame.line)
      if (header) {
        region = header
        source ||= normalizeSource(header.id)
      }
    }
    // An unbundled dev server (for example Vite) serves each source module at its own path.
    if (!source && !map && /\.[cm]?[jt]sx$/.test(scriptPath)) source = normalizeSource(scriptPath.slice(1))
    if (!source) throw locateError('unmapped-creator-frame')
    if (vendorPath(source)) return { source, via: 'script' }
    const found = literalAt(region, frame.line, frame.column)
    return { source, position, columnAccurate: position?.columnAccurate === true, literal: found?.literal ?? null, via: 'script' }
  }

  return { resolveFrame }
}

export function createBundleCache() {
  return { texts: new Map(), maps: new Map(), regions: new Map(), bytes: 0 }
}
