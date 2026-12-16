// Route scheduling for the mapper: first-seen order, at most `maxPerPattern`
// concrete examples of a repeated detail URL (/orders/1../orders/80, /tasks?page=2..56),
// at most `maxQueriesPerPath` distinct query URLs per page (filter, sort and cursor combos),
// and Viewport -> Core flows -> Rest priority when the caller supplies priorities.
// Deferred routes (static guesses) wait behind every route the app linked to.
const detailSegment = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[a-z]*\d)[0-9a-f]{8,})$/i
// Query keys that name a screen of the page, not a record: each value stays its own pattern (?tab=0..4).
const navigationKey = /^(?:tab|step|view|section|panel|mode|modal|dialog|drawer)$/i

// One part of a route (the path part or a hash route), split at its own `?`.
function partPattern(part) {
  const queryAt = part.indexOf('?')
  const path = (queryAt >= 0 ? part.slice(0, queryAt) : part).split('/').map(segment => detailSegment.test(segment) ? ':id' : segment).join('/')
  if (queryAt < 0) return path
  const pairs = [...new URLSearchParams(part.slice(queryAt + 1))]
    .map(([key, value]) => [key, !navigationKey.test(key) && detailSegment.test(value) ? ':id' : value])
    .sort(([a, x], [b, y]) => a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)
  return pairs.length ? path + '?' + pairs.map(([key, value]) => key + '=' + value).join('&') : path
}

// The `#` hash route is separated first: /#/orders?page=2 keeps its query inside the hash.
function splitHash(route) {
  const hashAt = route.indexOf('#')
  return hashAt >= 0 ? [route.slice(0, hashAt), route.slice(hashAt + 1)] : [route, null]
}

// Only for grouping: the route used to navigate and replay is never rewritten.
export function routePattern(route) {
  const [main, hash] = splitHash(route)
  return partPattern(main) + (hash === null ? '' : '#' + partPattern(hash))
}

// The page a query URL belongs to (query strings removed from both parts), or null without a query.
function queryPage(route) {
  const [main, hash] = splitHash(route)
  const path = part => partPattern(part.split('?')[0])
  if (!main.includes('?') && !hash?.includes('?')) return null
  return path(main) + (hash === null ? '' : '#' + path(hash))
}

export function createRouteQueue({ maxPerPattern = 2, maxQueriesPerPath = 8 } = {}) {
  const order = new Map()
  const waiting = []
  const examples = new Map()
  const collapsed = new Map()
  const queries = new Map()
  const queryCollapsed = new Map()
  let viewport = new Set()
  let core = new Set()
  const deferred = new Set()
  const rank = route => viewport.has(route) ? 0 : core.has(route) ? 1 : deferred.has(route) ? 3 : 2

  return {
    // Returns 'added', 'known' or 'collapsed'. `exact` routes (explicit seeds) never collapse.
    // A deferred route the app later links to is promoted to an ordinary one.
    add(route, { exact = false, defer = false } = {}) {
      if (order.has(route)) {
        if (!defer) deferred.delete(route)
        return 'known'
      }
      if (!exact) {
        const pattern = routePattern(route)
        const count = examples.get(pattern) ?? 0
        if (pattern.includes(':id') && count >= maxPerPattern) {
          collapsed.set(pattern, (collapsed.get(pattern) ?? 0) + 1)
          return 'collapsed'
        }
        const page = queryPage(route)
        const pageQueries = page === null ? 0 : queries.get(page) ?? 0
        if (page !== null && pageQueries >= maxQueriesPerPath) {
          queryCollapsed.set(page, (queryCollapsed.get(page) ?? 0) + 1)
          return 'collapsed'
        }
        if (pattern.includes(':id')) examples.set(pattern, count + 1)
        if (page !== null) queries.set(page, pageQueries + 1)
      }
      order.set(route, order.size)
      waiting.push(route)
      if (defer) deferred.add(route)
      return 'added'
    },
    // A redirect target inherits the order of the route that led to it.
    alias(route, from) { if (!order.has(route)) order.set(route, order.get(from) ?? order.size) },
    has: route => order.has(route),
    orderOf: route => order.get(route) ?? Number.MAX_SAFE_INTEGER,
    setPriority({ viewport: visible = [], core: flows = [] } = {}) {
      viewport = new Set(visible)
      core = new Set(flows)
    },
    // With `deferred: false`, a deferred route is not handed out yet: running work may still link to better ones.
    take({ deferred: allowDeferred = true } = {}) {
      if (!waiting.length) return null
      let best = 0
      for (let i = 1; i < waiting.length && rank(waiting[best]) > 0; i++) {
        if (rank(waiting[i]) < rank(waiting[best])) best = i
      }
      if (!allowDeferred && deferred.has(waiting[best])) return null
      return waiting.splice(best, 1)[0]
    },
    get size() { return waiting.length },
    remaining: () => [...waiting],
    collapsedGaps: () => [
      ...[...collapsed].map(([pattern, skipped]) =>
        ({ route: pattern, reason: 'Similar detail pages collapsed to ' + maxPerPattern + ' examples', skipped })),
      ...[...queryCollapsed].map(([page, skipped]) =>
        ({ route: page, reason: 'Query URLs capped at ' + maxQueriesPerPath + ' per page', skipped })),
    ],
  }
}
