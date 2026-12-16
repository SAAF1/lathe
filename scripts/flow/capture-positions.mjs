// Where visible things sit in a desktop photo, measured in the page at the moment the photo is taken.
// Each frame gets one local file, <canvas>/positions/<frameId>.json, tied to its photo by the photo's
// SHA-256, so an agent can place boxes on a saved photo without opening a browser. The file is never
// served (serve.mjs allow-lists canvas files) and never exported (canvas-archive.py allow-lists too).
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const positionsVersion = 1
const safeId = /^[\w-]{1,80}$/

// Runs inside the page (page.evaluate), so it must stay self-contained. includeChrome hit-tests Lathe's own
// closed-shadow chrome (~400ms); only the workbench, which photographs Lathe itself, asks for it.
export function collectPositions({ includeChrome = false } = {}) {
  const vw = innerWidth, vh = innerHeight
  const controls = 'button,a[href],input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemradio],' +
    '[role=menuitemcheckbox],[role=option],[role=combobox],[role=switch],[role=checkbox],[role=radio],[role=slider],[role=treeitem]'
  const surfaces = '[role=menu],[role=dialog],[role=alertdialog],[role=listbox],[role=tablist],[role=toolbar],[role=tree],[role=group],nav,header,aside,dialog[open]'
  const headings = 'h1,h2,h3,h4,h5,h6,[role=heading]'
  const implicit = { button: 'button', a: 'link', select: 'combobox', textarea: 'textbox', summary: 'button', nav: 'navigation', header: 'banner',
    aside: 'complementary', dialog: 'dialog', img: 'img', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading' }
  const ignored = new Set(['script', 'style', 'template', 'noscript', 'head', 'meta', 'link', 'title', 'br'])
  // Outer Lathe's own chrome and an injected Lathe panel are not app content: they are not walked, and their
  // painted parts are recorded separately as kind 'chrome'. Use getAttribute('id') so <form><input name="id"> never shadows el.id.
  const elId = el => el.getAttribute?.('id') ?? ''
  const isLatheChrome = el => {
    const id = elId(el)
    return id.startsWith('outer-lathe') || (id === 'localhost-inspector' && !el.hasAttribute('data-lathe-inner'))
  }
  const clean = text => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
  const meet = (a, b) => {
    const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y)
    return { x, y, w: Math.min(a.x + a.w, b.x + b.w) - x, h: Math.min(a.y + a.h, b.y + b.h) - y }
  }
  const painted = (cs, el) => {
    if (el.localName === 'html' || el.localName === 'body') return false
    const fill = cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || cs.backgroundImage !== 'none'
    const border = ['Top', 'Right', 'Bottom', 'Left'].some(side => parseFloat(cs['border' + side + 'Width']) > 0 && cs['border' + side + 'Style'] !== 'none')
    const round = parseFloat(cs.borderTopLeftRadius) > 0
    return cs.position === 'fixed' || cs.position === 'sticky' || cs.boxShadow !== 'none' ||
      (cs.position === 'absolute' && (fill || border)) || (round && (fill || border))
  }
  // Text with a space between elements, so "Actions" + <span>1</span> reads "Actions 1".
  const fullText = el => {
    let out = ''
    for (const node of el.childNodes) {
      if (out.length > 160) break
      out += node.nodeType === 3 ? node.data : node.nodeType === 1 && !ignored.has(node.localName) ? ' ' + fullText(node) + ' ' : ''
    }
    return out
  }
  const ownText = el => clean([...el.childNodes].filter(node => node.nodeType === 3).map(node => node.data).join(' '))
  const items = [], nodes = [], chromeHosts = []
  // A frame context maps a document's viewport coordinates to the top page: top = o + s * local.
  function contentContext(frame, r, ctx) {
    const cs = frame.ownerDocument.defaultView.getComputedStyle(frame)
    const scale = frame.offsetWidth ? r.width / frame.offsetWidth : 1
    return { ox: ctx.ox + ctx.s * (r.left + (frame.clientLeft + parseFloat(cs.paddingLeft)) * scale),
      oy: ctx.oy + ctx.s * (r.top + (frame.clientTop + parseFloat(cs.paddingTop)) * scale), s: ctx.s * scale }
  }
  function visitChildren(parentNode, ctx, clip, parent) {
    for (const child of parentNode.children) visit(child, ctx, clip, parent)
  }
  function visit(el, ctx, clip, parent) {
    const tag = el.localName
    if (ignored.has(tag)) return
    if (isLatheChrome(el)) { if (includeChrome && el.ownerDocument === document) chromeHosts.push(el); return }
    const cs = el.ownerDocument.defaultView.getComputedStyle(el)
    if (cs.display === 'none' || parseFloat(cs.opacity) === 0) return
    const r = el.getBoundingClientRect()
    const box = { x: ctx.ox + ctx.s * r.left, y: ctx.oy + ctx.s * r.top, w: ctx.s * r.width, h: ctx.s * r.height }
    const seen = meet(box, clip)
    const role = el.getAttribute('role') || implicit[tag] || (tag === 'input' ? (/^(checkbox|radio|range)$/.test(el.type) ? el.type : 'textbox') : '')
    const kind = el.matches(controls) ? 'control' : el.matches(surfaces) ? 'surface' : el.matches(headings) ? 'heading'
      : tag === 'svg' || tag === 'img' || role === 'img' ? 'icon' : painted(cs, el) ? 'painted' : ownText(el) ? 'text' : null
    const shown = cs.visibility !== 'hidden' && seen.w >= 4 && seen.h >= 4
    const index = kind && shown ? record(el, kind, role, seen, parent) : parent
    if (tag === 'svg') return
    // Overflow other than visible clips descendants (the page's own scroll is the viewport).
    const clips = tag !== 'html' && tag !== 'body' && (cs.overflowX !== 'visible' || cs.overflowY !== 'visible')
    const inner = clips ? meet(clip, box) : clip
    if (inner.w <= 0 || inner.h <= 0) return
    if (el.shadowRoot) visitChildren(el.shadowRoot, ctx, inner, index)
    if (tag === 'iframe' || tag === 'frame') {
      let doc = null
      try { doc = el.contentDocument } catch { /* cross-origin */ }
      if (doc?.documentElement) {
        const child = contentContext(el, r, ctx)
        const view = doc.defaultView
        visit(doc.documentElement, child, meet(inner, { x: child.ox, y: child.oy, w: child.s * view.innerWidth, h: child.s * view.innerHeight }), index)
      }
      return
    }
    const first = items.length
    visitChildren(el, ctx, inner, index)
    // A padded or rounded flex/grid container around two or more recorded things is a row, toolbar or list
    // block, even with no fill of its own; it is recorded after its children and adopts them.
    if (kind || !shown || !/flex|grid/.test(cs.display) || !(parseFloat(cs.borderTopLeftRadius) > 0 ||
        ['Top', 'Right', 'Bottom', 'Left'].some(side => parseFloat(cs['padding' + side]) >= 4))) return
    const children = []
    for (let i = first; i < items.length; i++) if (items[i].p === (parent >= 0 ? parent : undefined)) children.push(i)
    if (children.length < 2) return
    const block = record(el, 'block', role, seen, parent)
    for (const i of children) items[i].p = block
  }
  function record(el, kind, role, seen, parent) {
    const name = clean(el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('alt') || el.getAttribute('placeholder'))
    const text = kind === 'text' ? ownText(el) : clean(fullText(el))
    const state = (el.getAttribute('aria-haspopup') && el.getAttribute('aria-haspopup') !== 'false' ? 'p' : '') +
      (el.getAttribute('aria-selected') === 'true' ? 's' : '') + (el.getAttribute('aria-pressed') === 'true' ? 'x' : '') +
      (el.getAttribute('aria-expanded') === 'true' ? 'e' : '')
    const classes = typeof el.className === 'string' ? el.className.trim().split(/\s+/).slice(0, 4).join(' ').slice(0, 80) : ''
    const id = elId(el)
    items.push({ k: kind, t: el.localName, ...(role && { r: role }), ...(name && { n: name }), ...(text && text !== name && { x: text }),
      ...(id && { id: id.slice(0, 60) }), ...(classes && { c: classes }), ...(state && { st: state }),
      b: [seen.x, seen.y, seen.w, seen.h].map(Math.round), ...(parent >= 0 && { p: parent }) })
    nodes.push({ el, seen })
    return items.length - 1
  }
  // The element painted at a top-page point, through open shadow roots and same-origin frames.
  function deepHit(x, y) {
    let doc = document, lx = x, ly = y, hit = doc.elementFromPoint(lx, ly)
    for (let depth = 0; hit && depth < 12; depth++) {
      const inner = hit.shadowRoot?.elementFromPoint(lx, ly)
      if (inner && inner !== hit) { hit = inner; continue }
      if (hit.localName !== 'iframe' && hit.localName !== 'frame') break
      let child = null
      try { child = hit.contentDocument } catch { break }
      if (!child?.documentElement) break
      const r = hit.getBoundingClientRect()
      const ctx = contentContext(hit, r, { ox: 0, oy: 0, s: 1 })
      lx = (lx - ctx.ox) / ctx.s
      ly = (ly - ctx.oy) / ctx.s
      doc = child
      hit = doc.elementFromPoint(lx, ly)
    }
    return hit
  }
  const up = node => node.parentNode ?? node.host ?? node.defaultView?.frameElement ?? null
  const composedContains = (outer, node) => {
    for (let at = node; at; at = up(at)) if (at === outer) return true
    return false
  }
  visit(document.documentElement, { ox: 0, oy: 0, s: 1 }, { x: 0, y: 0, w: vw, h: vh }, -1)
  // Lathe's own chrome keeps a closed shadow root, so its painted parts are found by hit-testing an 8px grid,
  // then each edge is refined to 1px along the part's middle row and column. Recorded as kind 'chrome'.
  for (const host of chromeHosts) {
    const step = 8, cols = Math.ceil(vw / step), rows = Math.ceil(vh / step), on = new Uint8Array(cols * rows)
    const hits = (x, y) => x >= 0 && y >= 0 && x < vw && y < vh && document.elementFromPoint(x, y) === host
    for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) on[r * cols + c] = hits(c * step + 4, r * step + 4) ? 1 : 0
    for (let start = 0; start < on.length; start++) {
      if (on[start] !== 1) continue
      let [c0, r0, c1, r1] = [cols, rows, -1, -1]
      const stack = [start]
      on[start] = 2
      while (stack.length) {
        const cell = stack.pop(), c = cell % cols, r = (cell - c) / cols
        c0 = Math.min(c0, c); c1 = Math.max(c1, c); r0 = Math.min(r0, r); r1 = Math.max(r1, r)
        for (const next of [c > 0 && cell - 1, c < cols - 1 && cell + 1, r > 0 && cell - cols, r < rows - 1 && cell + cols]) {
          if (next !== false && on[next] === 1) { on[next] = 2; stack.push(next) }
        }
      }
      const midY = (r0 + r1) / 2 * step + 4, midX = (c0 + c1) / 2 * step + 4
      const edge = (from, to, probe) => { for (let v = from; from < to ? v <= to : v >= to; v += from < to ? 1 : -1) if (probe(v)) return v; return null }
      const left = edge(c0 * step - 4, c0 * step + 4, x => hits(x, midY)) ?? c0 * step + 4
      const right = edge(c1 * step + 12, c1 * step + 4, x => hits(x, midY)) ?? c1 * step + 4
      const top = edge(r0 * step - 4, r0 * step + 4, y => hits(midX, y)) ?? r0 * step + 4
      const bottom = edge(r1 * step + 12, r1 * step + 4, y => hits(midX, y)) ?? r1 * step + 4
      if (right - left + 1 < 4 || bottom - top + 1 < 4) continue
      items.push({ k: 'chrome', t: host.localName, ...(host.id && { id: host.id.slice(0, 60) }), b: [left, top, right - left + 1, bottom - top + 1] })
      nodes.push(null)
    }
  }
  // Covered when no sample point lands on the element, inside it, or on one of its ancestors.
  const kept = items.map((_, i) => {
    if (!nodes[i]) return true
    const { el, seen } = nodes[i]
    const points = [[.5, .5], [.2, .2], [.8, .2], [.2, .8], [.8, .8]]
    return points.some(([fx, fy]) => {
      const x = seen.x + seen.w * fx, y = seen.y + seen.h * fy
      if (x < 0 || y < 0 || x >= vw || y >= vh) return false
      const hit = deepHit(x, y)
      return hit && (composedContains(el, hit) || composedContains(hit, el))
    })
  })
  // Renumber parents after dropping covered items (a block is recorded after its children, so map first).
  const remap = new Map()
  items.forEach((_, i) => { if (kept[i]) remap.set(i, remap.size) })
  const out = items.filter((_, i) => kept[i]).map(item => {
    let p = item.p
    while (p !== undefined && !kept[p]) p = items[p].p
    const { p: _, ...rest } = item
    return p !== undefined ? { ...rest, p: remap.get(p) } : rest
  })
  return { viewport: { width: vw, height: vh }, items: out }
}

// Measured right after the screenshot, before anything else can change the page. Never fails a capture.
export const collectPagePositions = (page, { includeChrome = false } = {}) => page.evaluate(collectPositions, { includeChrome }).catch(() => null)

// Writes positions/<frameId>.json beside the photo; a failed measurement removes any stale file.
export async function savePositions(output, frameId, { photo, photoBytes, photoHash, measured }) {
  if (!safeId.test(frameId)) return null
  const file = join(output, 'positions', frameId + '.json')
  if (!measured) { await rm(file, { force: true }); return null }
  const hash = photoHash ?? createHash('sha256').update(photoBytes).digest('hex')
  const doc = { version: positionsVersion, frameId, photo, photoHash: hash, capturedAt: new Date().toISOString(), ...measured }
  await mkdir(join(output, 'positions'), { recursive: true })
  await writeFile(file + '.tmp', JSON.stringify(doc))
  await rename(file + '.tmp', file)
  return doc
}

// positions/<frameId>.json only while it still describes the desktop photo the Canvas shows for that screen
// (the same file choice as gathered-steps gatheredPhoto). Never returns stale positions: { status: 'ok', doc } |
// { status: 'missing' } | { status: 'stale', expected, actual }.
export async function readVerifiedPositions(canvasDir, map, previews, frameId) {
  const frame = safeId.test(frameId) ? map?.frames?.find(item => item.id === frameId) : undefined
  const doc = frame && await readFile(join(canvasDir, 'positions', frameId + '.json'), 'utf8').then(JSON.parse).catch(() => null)
  if (doc?.version !== positionsVersion || !Array.isArray(doc.items) || !doc.viewport) return { status: 'missing' }
  const still = frame.reopenable === false || Boolean(frame.theme && frame.theme !== 'light') || Boolean(frame.edgeState)
  const photo = still ? frame.image : previews?.[frameId]?.desktop?.fixed || frame.image
  const bytes = typeof photo === 'string' && /^frame-[\w-]+\.(?:webp|png)$/.test(photo) ? await readFile(join(canvasDir, photo)).catch(() => null) : null
  const actual = bytes ? createHash('sha256').update(bytes).digest('hex') : null
  return actual && actual === doc.photoHash ? { status: 'ok', doc } : { status: 'stale', expected: doc.photoHash, actual }
}

const regionTest = (region, [x, y, w, h], { width, height }) => {
  const cx = (x + w / 2) / width, cy = (y + h / 2) / height
  if (region === 'left-sidebar') return cx < .25
  if (region === 'right-panel') return cx > .75
  const third = value => value < 1 / 3 ? 0 : value < 2 / 3 ? 1 : 2
  const parts = { top: third(cy) === 0, middle: third(cy) === 1, bottom: third(cy) === 2,
    left: third(cx) === 0, center: third(cx) === 1, right: third(cx) === 2 }
  return region.split('-').every(part => Object.hasOwn(parts, part) && parts[part])
}
const textOf = item => [item.n, item.x].filter(Boolean)
const matchText = (values, wanted) => typeof wanted === 'string' ? values.some(value => value === wanted)
  : wanted instanceof RegExp ? values.some(value => wanted.test(value))
  : values.some(value => value.toLowerCase().includes(String(wanted.contains).toLowerCase()))
const inside = ([x, y, w, h], [ox, oy, ow, oh]) => x >= ox - 1 && y >= oy - 1 && x + w <= ox + ow + 1 && y + h <= oy + oh + 1
const union = boxes => {
  const x = Math.min(...boxes.map(b => b[0])), y = Math.min(...boxes.map(b => b[1]))
  return [x, y, Math.max(...boxes.map(b => b[0] + b[2])) - x, Math.max(...boxes.map(b => b[1] + b[3])) - y]
}

// Boxes in a positions document that match a query, in reading order. Query fields (all optional):
// kind, role, tag, text (exact string, RegExp, or { contains }), cls / id (substring), state ('p' popup,
// 's' selected, 'x' pressed, 'e' expanded), region ('left-sidebar', 'right-panel', 'top-right', 'bottom-center', ...),
// within (a query whose first box must contain the match), has (a query some descendant must match),
// minWidth/maxWidth/minHeight/maxHeight, innermost: true (drop matches that contain another match), union: true (one box around every match), group: [queries] (one box around
// the first match of each). Returns [{ box: [x, y, w, h], item }]; an empty array means nothing visible matched.
export function findBoxes(doc, query) {
  const items = doc?.items ?? []
  if (query.group) {
    const parts = query.group.map(part => findBoxes(doc, part)[0])
    return parts.every(Boolean) ? [{ box: union(parts.map(part => part.box)), items: parts.map(part => part.item) }] : []
  }
  const container = query.within && findBoxes(doc, query.within)[0]
  if (query.within && !container) return []
  const isDescendant = (child, ancestorIndex) => {
    for (let p = child.p; p !== undefined; p = items[p].p) if (p === ancestorIndex) return true
    return false
  }
  const hits = items.map((item, index) => ({ item, index })).filter(({ item, index }) => {
    const [, , w, h] = item.b
    if (query.kind && ![].concat(query.kind).includes(item.k)) return false
    if (query.role && ![].concat(query.role).includes(item.r)) return false
    if (query.tag && ![].concat(query.tag).includes(item.t)) return false
    if (query.text !== undefined && !matchText(textOf(item), query.text)) return false
    if (query.cls && !(item.c ?? '').includes(query.cls)) return false
    if (query.id && !(item.id ?? '').includes(query.id)) return false
    if (query.state && ![...query.state].every(flag => (item.st ?? '').includes(flag))) return false
    if (query.region && !regionTest(query.region, item.b, doc.viewport)) return false
    if (query.minWidth && w < query.minWidth) return false
    if (query.maxWidth && w > query.maxWidth) return false
    if (query.minHeight && h < query.minHeight) return false
    if (query.maxHeight && h > query.maxHeight) return false
    if (container && !inside(item.b, container.box)) return false
    if (query.has && !findBoxes(doc, query.has).some(hit => hit.index !== undefined && isDescendant(items[hit.index], index))) return false
    return true
  }).sort((a, b) => a.item.b[1] - b.item.b[1] || a.item.b[0] - b.item.b[0])
    .map(({ item, index }) => ({ box: item.b, item, index }))
  // innermost: keep only matches that contain no other match (the row, not the panel around it).
  if (query.innermost) {
    const matched = new Set(hits.map(hit => hit.index))
    const hasMatchedDescendant = index => items.some((item, i) => matched.has(i) && isDescendant(item, index))
    return hits.filter(hit => !hasMatchedDescendant(hit.index))
  }
  if (query.union && hits.length) return [{ box: union(hits.map(hit => hit.box)), items: hits.map(hit => hit.item) }]
  return hits
}
