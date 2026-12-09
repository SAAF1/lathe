// Reads safe SVG shape geometry for installed icon libraries (starting with lucide-react)
// so the Design System Sheet renders real icons instead of placeholder initials.
// Only allow-listed SVG shape tags and geometric attributes are returned; no raw HTML is trusted.
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const ALLOWED_TAGS = new Set(['path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse'])
const ALLOWED_ATTRS = new Set(['d', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'width', 'height', 'points'])

function toKebab(name) {
  return String(name ?? '')
    .replace(/^Lucide/, '')
    .replace(/Icon$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-zA-Z])(\d)/g, '$1-$2')
    .replace(/(\d)([a-zA-Z])/g, '$1-$2')
    .toLowerCase()
}

function parseLucideIconNode(source) {
  const match = source.match(/const\s+__iconNode\s*=\s*(\[[\s\S]*?\]);/)
  if (!match) return null
  const shapes = []
  const tuplePattern = /\[\s*["']([a-z]+)["']\s*,\s*\{([\s\S]*?)\}\s*\]/g
  for (const [, tag, body] of match[1].matchAll(tuplePattern)) {
    if (!ALLOWED_TAGS.has(tag)) return null
    const attrs = {}
    for (const [, key, dq, sq, num] of body.matchAll(/\b([a-z][a-z0-9]*)\s*:\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|([0-9.-]+))/g)) {
      if (!ALLOWED_ATTRS.has(key)) continue
      attrs[key] = dq ?? sq ?? num ?? ''
    }
    if (!Object.keys(attrs).length) continue
    shapes.push([tag, attrs])
  }
  return shapes.length ? shapes : null
}

function resolveLucideDir(appRoot) {
  if (!appRoot) return null
  try {
    const req = createRequire(join(appRoot, 'package.json'))
    return dirname(req.resolve('lucide-react/package.json'))
  } catch { return null }
}

// Attaches item.iconSvg = [[tag, attrs], ...] to matching icon items in place.
export async function attachIconGlyphs(items, appRoot, cache = new Map()) {
  const lucideItems = items.filter(item => item.source === 'lucide-react')
  if (!lucideItems.length) return
  const lucideDir = resolveLucideDir(appRoot)
  if (!lucideDir) return
  const iconsDir = join(lucideDir, 'dist', 'esm', 'icons')
  await Promise.all(lucideItems.map(async item => {
    const slug = toKebab(item.name)
    if (!slug || !/^[a-z0-9-]+$/.test(slug)) return
    const key = iconsDir + '\0' + slug
    let shapes = cache.get(key)
    if (shapes === undefined) {
      const code = await readFile(join(iconsDir, slug + '.js'), 'utf8').catch(() => null)
      shapes = code ? parseLucideIconNode(code) : null
      cache.set(key, shapes)
    }
    if (shapes) item.iconSvg = shapes
  }))
}
