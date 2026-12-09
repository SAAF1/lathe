import { flowRoute } from './page-state.mjs'

// A streamed map lists screens before they are captured. Frames without a status are captured.
export const frameStatuses = new Set(['pending', 'captured', 'gap'])

export function canonicalRoute(route) {
  const base = 'http://localhost'
  if (typeof route !== 'string' || !route.startsWith('/') || route.startsWith('//'))
    throw Error('Expected an app-relative route starting with /')
  const address = new URL(route, base)
  if (address.origin !== base) throw Error('Expected a same-origin route')
  address.pathname = address.pathname.replace(/\/+$/, '') || '/'
  return flowRoute(address)
}

export function validateRoute(route, label = 'Route') {
  const canonical = canonicalRoute(route)
  if (canonical !== route) throw Error(`${label} ${JSON.stringify(route)} must be canonical: use ${JSON.stringify(canonical)}`)
}

export function validateMap(map, { strict = false } = {}) {
  if (!Array.isArray(map?.frames)) throw Error('Expected a canvas map with a frames array')
  const ids = new Set()
  let legacyRoutes = 0
  for (const frame of map.frames) {
    if (!strict) {
      if (typeof frame?.route === 'string') {
        try { validateRoute(frame.route) } catch { legacyRoutes++ }
      }
      continue
    }
    if (typeof frame?.id !== 'string' || !frame.id.trim()) throw Error('Expected a frame ID')
    if (ids.has(frame.id)) throw Error('Duplicate frame ID: ' + frame.id)
    ids.add(frame.id)
    validateRoute(frame.route)
    for (const key of ['steps', 'checkpoint']) {
      if (!Array.isArray(frame[key])) throw Error(`Frame ${frame.id} needs a ${key} array`)
    }
    if (frame.status !== undefined && !frameStatuses.has(frame.status)) throw Error(`Frame ${frame.id} has an unknown status`)
  }
  return legacyRoutes
}
