// Validates the bounded React 19 owner-stack request built by extension/source-stack.js.
// The browser is untrusted here: every field is copied by allow-list and every size is capped.
export const locateLimits = {
  maxRequestBytes: 48_000, maxFibers: 16, maxNames: 4, maxNameLength: 80, maxKeys: 40, maxKeyLength: 64,
  maxString: 200, maxUrl: 400, maxScripts: 16, maxOwners: 6,
}
const markers = new Set(['fn', 'object', 'long'])
const frameUrl = /^(?:\/(?!\/)[^\s\\]*|webpack-internal:\/\/\/[^\s\\]+|webpack:\/\/[^/\s\\]*\/[^\s\\]+)$/
const reasons = new Set(['no-creator-stack', 'unrecognized-jsx-factory', 'cross-origin-script'])

const invalid = message => Object.assign(Error('Invalid source lookup: ' + message), { code: 'INVALID_LOCATE_REQUEST' })
const plainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const shortString = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
const position = value => Number.isSafeInteger(value) && value >= 1 && value <= 10_000_000

function propValue(value) {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') { if (Number.isFinite(value)) return value; throw invalid('prop number') }
  if (typeof value === 'string') { if (value.length <= locateLimits.maxString) return value; throw invalid('prop string') }
  if (plainObject(value) && Object.keys(value).length === 1 && markers.has(value.$)) return { $: value.$ }
  throw invalid('prop value')
}

function frame(value) {
  if (value === null || value === undefined) return null
  if (!plainObject(value) || !shortString(value.url, locateLimits.maxUrl) || !frameUrl.test(value.url) ||
      !position(value.line) || !position(value.column) ||
      (value.fn !== null && value.fn !== undefined && !shortString(value.fn, 120))) throw invalid('frame')
  return { fn: value.fn ?? null, url: value.url, line: value.line, column: value.column }
}

function fiber(value) {
  if (!plainObject(value) || !Number.isSafeInteger(value.tag) || value.tag < 0 || value.tag > 64) throw invalid('fiber')
  const names = value.names ?? []
  if (!Array.isArray(names) || names.length > locateLimits.maxNames || !names.every(name => shortString(name, locateLimits.maxNameLength))) {
    throw invalid('names')
  }
  if (!plainObject(value.props) || Object.keys(value.props).length > locateLimits.maxKeys) throw invalid('props')
  const props = Object.create(null)
  for (const [key, raw] of Object.entries(value.props)) {
    if (!shortString(key, locateLimits.maxKeyLength) || key === '__proto__') throw invalid('prop key')
    props[key] = propValue(raw)
  }
  if (value.key !== null && value.key !== undefined && !shortString(value.key, 80)) throw invalid('key')
  if (value.repeatedCount !== undefined && !(Number.isSafeInteger(value.repeatedCount) && value.repeatedCount >= 1 && value.repeatedCount <= 100_000)) {
    throw invalid('repeatedCount')
  }
  if (value.reason !== undefined && !reasons.has(value.reason)) throw invalid('reason')
  return {
    tag: value.tag, names: [...names], key: value.key ?? null, props, propsTruncated: value.propsTruncated === true,
    frame: frame(value.frame), placeholder: value.placeholder === true, reason: value.reason ?? null,
    repeatedCount: value.repeatedCount ?? null,
  }
}

export function parseLocateRequest(value) {
  if (!plainObject(value) || value.version !== 1) throw invalid('version')
  if (JSON.stringify(value).length > locateLimits.maxRequestBytes) throw invalid('too large')
  if (!Array.isArray(value.fibers) || !value.fibers.length || value.fibers.length > locateLimits.maxFibers) throw invalid('fibers')
  const scripts = value.scripts ?? []
  if (!Array.isArray(scripts) || scripts.length > locateLimits.maxScripts ||
      !scripts.every(path => shortString(path, locateLimits.maxUrl) && /^\/(?!\/)[^\s\\]*$/.test(path))) throw invalid('scripts')
  const owners = value.owners ?? []
  if (!Array.isArray(owners) || owners.length > locateLimits.maxOwners || !owners.every(name => shortString(name, 80))) throw invalid('owners')
  return { fibers: value.fibers.map(fiber), scripts: [...scripts], owners: [...owners], stalePositions: value.stalePositions === true }
}
