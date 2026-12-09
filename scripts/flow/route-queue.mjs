// Route scheduling for the mapper: first-seen order, at most `maxPerPattern`
// concrete examples of a repeated detail URL (/orders/1../orders/80), and
// Viewport -> Core flows -> Rest priority when the caller supplies priorities.
// Deferred routes (static guesses) wait behind every route the app linked to.
const detailSegment = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?=[a-z]*\d)[0-9a-f]{8,})$/i

export function routePattern(route) {
  const queryAt = route.indexOf('?')
  const path = queryAt >= 0 ? route.slice(0, queryAt) : route
  return path.split('/').map(segment => detailSegment.test(segment) ? ':id' : segment).join('/')
}

export function createRouteQueue({ maxPerPattern = 2 } = {}) {
  const order = new Map()
  const waiting = []
  const examples = new Map()
  const collapsed = new Map()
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
      const pattern = routePattern(route)
      if (!exact && pattern.includes(':id')) {
        const count = examples.get(pattern) ?? 0
        if (count >= maxPerPattern) {
          collapsed.set(pattern, (collapsed.get(pattern) ?? 0) + 1)
          return 'collapsed'
        }
        examples.set(pattern, count + 1)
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
    collapsedGaps: () => [...collapsed].map(([pattern, skipped]) =>
      ({ route: pattern, reason: 'Similar detail pages collapsed to ' + maxPerPattern + ' examples', skipped })),
  }
}
