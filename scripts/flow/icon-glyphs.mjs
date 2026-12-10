// Reads safe SVG shape geometry for installed icon libraries (starting with lucide-react)
// so the Design System Sheet renders real icons instead of placeholder initials.
// Only allow-listed SVG shape tags and geometric attributes are returned; no raw HTML is trusted.
import { readFile, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { localFile } from './token-project.mjs'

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

const SLUG = /^[a-z0-9-]+$/
// Alias files such as icons/alert-triangle.js only re-export a sibling: `export { default } from './triangle-alert.js'`.
const siblingReexport = /export\s*\{[^}]*\bdefault\b[^}]*\}\s*from\s*['"]\.\/([^'"]+)\.js['"]/
const barrelLine = /export\s*\{([^}]*)\}\s*from\s*['"]\.\/icons\/([^'"]+)\.js['"]/g

// Reads icons/<slug>.js strictly inside iconsDir, following at most one sibling re-export.
async function readIcon(iconsDir, slug, hops = 1) {
  if (!SLUG.test(slug)) return null
  const file = localFile(iconsDir, join(iconsDir, slug + '.js'))
  const code = file && await readFile(file, 'utf8').catch(() => null)
  if (!code) return null
  const shapes = parseLucideIconNode(code)
  if (shapes || hops < 1) return shapes
  const target = siblingReexport.exec(code)?.[1]
  return target && target !== slug ? readIcon(iconsDir, target, hops - 1) : null
}

// Export name -> icon slug from the package barrel, for names whose kebab slug has no file of its own.
async function barrelSlugs(lucideDir) {
  const names = new Map()
  const code = await readFile(join(lucideDir, 'dist', 'esm', 'lucide-react.js'), 'utf8').catch(() => '')
  for (const [, specifiers, slug] of code.matchAll(barrelLine)) {
    if (!SLUG.test(slug)) continue
    for (const [, name] of specifiers.matchAll(/\bdefault\s+as\s+([A-Za-z0-9_$]+)/g)) names.set(name, slug)
  }
  return names
}

// Attaches item.iconSvg = [[tag, attrs], ...] to matching icon items in place.
export async function attachIconGlyphs(items, appRoot, cache = new Map()) {
  const lucideItems = items.filter(item => item.source === 'lucide-react')
  if (!lucideItems.length) return
  const lucideDir = resolveLucideDir(appRoot)
  if (!lucideDir) return
  const iconsDir = await realpath(join(lucideDir, 'dist', 'esm', 'icons')).catch(() => null)
  if (!iconsDir) return
  const barrelKey = iconsDir + '\0barrel'
  if (!cache.has(barrelKey)) cache.set(barrelKey, barrelSlugs(lucideDir))
  await Promise.all(lucideItems.map(async item => {
    const slug = toKebab(item.name)
    if (!slug || !SLUG.test(slug)) return
    const key = iconsDir + '\0' + slug + '\0' + item.name
    let shapes = cache.get(key)
    if (shapes === undefined) {
      shapes = await readIcon(iconsDir, slug)
      const mapped = !shapes && (await cache.get(barrelKey)).get(item.name)
      if (mapped && mapped !== slug) shapes = await readIcon(iconsDir, mapped)
      cache.set(key, shapes)
    }
    if (shapes) item.iconSvg = shapes
  }))
}
