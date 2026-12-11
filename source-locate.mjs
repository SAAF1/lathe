// Read-only React 19 source lookup (Option D): creator frame -> bundle jsxDEV source literal or a
// column-accurate source map -> exact tag and live-props match in the resolved app file.
// It climbs to a parent fiber only when the immediate creator frame positively resolves to library code,
// and refuses on any doubt. Several matching call sites are reported as candidates, never as one line.
import { readFile, stat } from 'node:fs/promises'
import { parse } from '@babel/parser'
import { createBundleCache, createBundleReader, vendorPath } from './source-locate-bundle.mjs'
import { parseLocateRequest } from './source-locate-request.mjs'
import { resolveSafeFile } from './source-prop-apply.mjs'

const mapMethods = new Set(['map', 'flatMap', 'forEach'])
const ignoredProps = new Set(['children', 'key', 'ref'])
const maxCandidates = 8
const maxSourceBytes = 2 * 1024 * 1024
const deadlineMs = 8000

export function parseAppSource(code, file) {
  const typescript = /\.[cm]?tsx?$/.test(file)
  const plugins = plugins => ({ sourceType: 'module', errorRecovery: false, plugins: [...plugins, 'decorators-legacy', 'importAttributes'] })
  if (typescript) return parse(code, plugins(/\.[cm]?ts$/.test(file) ? ['typescript'] : ['jsx', 'typescript']))
  try { return parse(code, plugins(['jsx'])) } catch { return parse(code, plugins(['jsx', 'flow'])) }
}

function jsxName(name) {
  if (name.type === 'JSXIdentifier') return name.name
  if (name.type === 'JSXMemberExpression') return jsxName(name.object) + '.' + name.property.name
  if (name.type === 'JSXNamespacedName') return name.namespace.name + ':' + name.name.name
  return ''
}

function attributeValue(attr) {
  if (!attr.value) return { literal: true }
  if (attr.value.type === 'StringLiteral') return { literal: attr.value.value }
  const expression = attr.value.type === 'JSXExpressionContainer' ? attr.value.expression : null
  if (['StringLiteral', 'NumericLiteral', 'BooleanLiteral'].includes(expression?.type)) return { literal: expression.value }
  if (expression?.type === 'TemplateLiteral' && !expression.expressions.length) return { literal: expression.quasis[0].value.cooked }
  return { dynamic: true }
}

const normalizeText = text => text.replace(/\s+/g, ' ').trim()

// Every JSX opening element with its literal attributes, static text and whether it sits in a .map().
export function jsxElements(ast) {
  const aliases = new Map()
  for (const node of ast.program.body) {
    if (node.type !== 'ImportDeclaration') continue
    for (const spec of node.specifiers) if (spec.type === 'ImportSpecifier') aliases.set(spec.local.name, spec.imported.name ?? spec.imported.value)
  }
  const elements = []
  const visit = (node, inMap) => {
    if (!node || typeof node.type !== 'string') return
    if (node.type === 'JSXElement') {
      const opening = node.openingElement
      const attrs = Object.create(null)
      let spread = false
      for (const attr of opening.attributes) {
        if (attr.type === 'JSXSpreadAttribute') spread = true
        else attrs[jsxName(attr.name)] = attributeValue(attr)
      }
      const children = node.children.filter(child => !(child.type === 'JSXText' && !child.value.trim()) &&
        !(child.type === 'JSXExpressionContainer' && child.expression.type === 'JSXEmptyExpression'))
      const text = !children.length ? null
        : children.every(child => child.type === 'JSXText') ? normalizeText(children.map(child => child.value).join(' ')) : { complex: true }
      const tag = jsxName(opening.name)
      elements.push({ tag, imported: aliases.get(tag.split('.')[0]) ?? null, line: opening.loc.start.line,
        column: opening.loc.start.column + 1, attrs, spread, text, inMap })
    }
    const repeated = inMap || (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression' &&
      !node.callee.computed && mapMethods.has(node.callee.property?.name))
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'leadingComments' || key === 'trailingComments' || key === 'extra') continue
      const value = node[key]
      if (Array.isArray(value)) for (const child of value) visit(child, repeated)
      else if (value && typeof value.type === 'string') visit(value, repeated)
    }
  }
  visit(ast.program, false)
  return elements
}

// Bundlers rename a deduplicated library export (esbuild Button2, Rolldown Button$1). Strip that suffix only when
// the hop just below was positively library code, so an app-authored Heading2 never matches a sibling <Heading>.
export function nameMatches(element, fiber, { stripped = false } = {}) {
  if (/^[a-z]/.test(element.tag)) return fiber.names.includes(element.tag)
  const last = element.tag.split('.').pop()
  const names = stripped ? fiber.names.flatMap(name => [name, name.replace(/\$?\d+$/, '')]) : fiber.names
  return !names.length || names.some(name => name === element.tag || name === last ||
    name === element.imported || /^Styled\(|^Emotion/.test(name))
}

function sameLiteral(literal, value) {
  if (value !== null && typeof value === 'object') return value.$ === 'long' && typeof literal === 'string' && literal.length > 200
  return literal === value
}

// Props-only consistency: every authored attribute must exist live with the same literal value, static text
// must equal the live string children, and (unless spread or truncated) no live prop may be missing from source.
export function propsConsistent(element, fiber) {
  const { props } = fiber
  for (const [name, value] of Object.entries(element.attrs)) {
    if (ignoredProps.has(name)) continue
    if (!Object.hasOwn(props, name)) return false
    if ('literal' in value && !sameLiteral(value.literal, props[name])) return false
  }
  const children = props.children
  if (typeof element.text === 'string' && (typeof children !== 'string' || normalizeText(children) !== element.text)) return false
  if (element.text === null && typeof children === 'string' && children.trim()) return false
  if (!element.spread && !fiber.propsTruncated) {
    for (const name of Object.keys(props)) if (!ignoredProps.has(name) && !(name in element.attrs)) return false
  }
  return true
}

function refuse(reason, extra = {}) {
  return { located: false, reason, ...extra }
}

function literalFileMatches(fileName, relative) {
  if (typeof fileName !== 'string' || !fileName) return true
  const normalized = fileName.replace(/\\/g, '/')
  return normalized === relative || normalized.endsWith('/' + relative)
}

function matchElement(elements, fiber, resolved, relative, { stalePositions = false, stripped = false } = {}) {
  const exact = elements.filter(element => nameMatches(element, fiber) && propsConsistent(element, fiber))
  const consistent = exact.length || !stripped ? exact
    : elements.filter(element => nameMatches(element, fiber, { stripped: true }) && propsConsistent(element, fiber))
  let mode = 'props-only'
  let matches = consistent
  let positionMismatch = false
  const literal = resolved.literal && literalFileMatches(resolved.literal.fileName, relative) ? resolved.literal : null
  // Only a jsxDEV source literal or a column-accurate map gives a trusted position. Line-only maps are ignored.
  // React 19 keeps creation-time stacks across in-place Fast Refresh updates, so once HMR has run (or the
  // resource list is full), never use position to break a tie between several matching elements.
  const position = literal ?? (resolved.position && resolved.columnAccurate ? resolved.position : null)
  if (position && !(stalePositions && consistent.length > 1)) {
    const atPosition = consistent.filter(element => element.line === position.line && element.column === position.column)
    if (atPosition.length === 1) {
      matches = atPosition
      mode = literal ? 'jsxdev-literal' : 'source-map'
    } else positionMismatch = true
  }
  return { matches, mode, positionMismatch, lineOnlyMap: Boolean(resolved.position && !resolved.columnAccurate && !literal) }
}

export function createSourceLocator({ fetchImpl = fetch, now = () => performance.now() } = {}) {
  let cache = createBundleCache()

  async function locate(binding, rawRequest) {
    const started = now()
    const request = parseLocateRequest(rawRequest)
    const bundles = createBundleReader({ origin: binding.origin, fetchImpl, cache })
    const skipped = []
    let timer
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(refuse('locate-timeout', { skipped })), deadlineMs) })
    const run = async () => {
      for (const [hop, fiber] of request.fibers.entries()) {
        const label = { name: fiber.names[0] ?? null, hop }
        // React 19 hands out one shared placeholder stack after 10,000 elements in a burst.
        if (fiber.placeholder) return refuse('react-owner-stack-budget', { ...label, skipped })
        if (!fiber.frame) return refuse(fiber.reason ?? 'no-creator-stack', { ...label, skipped })
        // Guardrail: see docs/decisions/inner-library-element.md
        // Never climb past another DOM host element: an inner part (such as a Button label span or Switch thumb)
        // must not claim the enclosing component's call site as its own sourceLocation. The enclosing name is a
        // display hint only.
        if (hop > 0 && fiber.tag === 5) {
          const above = request.fibers.slice(hop + 1).filter(next => next.tag !== 5)
          const publicHop = above.find(next => next.names[0] && !/^(?:Styled\(|Emotion|Mui[A-Z][\w]*Root$)/.test(next.names[0]))
          const enclosingName = (publicHop ?? above[0])?.names[0] ?? null
          return refuse('inner-library-element', { ...label, enclosingName, skipped })
        }
        let resolved
        try { resolved = await bundles.resolveFrame(fiber.frame, request.scripts) } catch (error) {
          if (!error.reason) throw error
          return refuse(error.reason, { ...label, skipped })
        }
        if (vendorPath(resolved.source)) {
          skipped.push({ ...label, reason: 'node_modules' })
          continue
        }
        let safe = await resolveSafeFile(binding.source, resolved.source, binding.protectedDirs ?? [])
        // An absolute-looking map source can also be a served path such as /src/App.tsx.
        if (safe.error === 'invalid-file-path' && resolved.source.startsWith('/')) {
          safe = await resolveSafeFile(binding.source, resolved.source.slice(1), binding.protectedDirs ?? [])
        }
        // Lathe's protected shared-UI roots are positively library code as well (see source-prop-apply.mjs).
        if (safe.error === 'protected-ui-root') {
          skipped.push({ ...label, reason: 'protected-ui-root' })
          continue
        }
        if (safe.error) return refuse(safe.error, { ...label, skipped })
        if (!/\.[cm]?[jt]sx?$/.test(safe.relative)) return refuse('unsupported-source-file', { ...label, skipped })
        if ((await stat(safe.absolute)).size > maxSourceBytes) return refuse('source-file-too-large', { ...label, skipped })
        let elements
        try { elements = jsxElements(parseAppSource(await readFile(safe.absolute, 'utf8'), safe.relative)) } catch {
          return refuse('source-parse-failed', { ...label, skipped })
        }
        const { matches, mode, positionMismatch, lineOnlyMap } = matchElement(elements, fiber, resolved, safe.relative,
          { stalePositions: request.stalePositions, stripped: skipped.at(-1)?.reason === 'node_modules' })
        if (!matches.length) return refuse('no-consistent-element', { ...label, sourcePath: safe.relative, skipped })
        const result = { located: true, provider: 'react19-stack', sourcePath: safe.relative, mode, ...label,
          ambiguous: matches.length > 1, candidateCount: matches.length,
          candidates: matches.slice(0, maxCandidates).map(({ tag, line, column }) => ({ tag, line, column })),
          inMap: matches.some(element => element.inMap), ...(fiber.repeatedCount ? { repeatedCount: fiber.repeatedCount } : {}),
          ...(positionMismatch ? { positionMismatch: true } : {}), ...(lineOnlyMap ? { lineOnlyMap: true } : {}), skipped }
        if (matches.length === 1) Object.assign(result, { tag: matches[0].tag, line: matches[0].line, column: matches[0].column, columnBase: 1 })
        return result
      }
      return refuse('no-app-frame-within-budget', { skipped })
    }
    try {
      const result = await Promise.race([run(), timeout])
      return { ...result, ms: Math.round(now() - started) }
    } finally { clearTimeout(timer) }
  }

  // Edits, saves and Undo can rebuild bundles; drop everything so the next lookup reads fresh chunks.
  function invalidate() { cache = createBundleCache() }

  return { locate, invalidate, cacheStats: () => ({ texts: cache.texts.size, maps: cache.maps.size, regions: cache.regions.size, bytes: cache.bytes }) }
}
