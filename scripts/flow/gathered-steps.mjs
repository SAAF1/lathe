// Gathered screens are flow steps that point at a mapped screen instead of a
// built preview. They reuse the map's own photos and open the one live app.
// Guardrail: see docs/decisions/gathered-live-screens.md
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const photoName = /^frame-\d+(?:-thumb|-(?:desktop|tablet|phone)(?:-hug)?(?:-2x)?)?\.(?:webp|png)$/

export const isGatheredStep = step => typeof step?.sourceFrame === 'string'
export const isGatheredFlow = frame => Array.isArray(frame?.steps) && frame.steps.some(isGatheredStep)

// A gathered step can show a screen that only exists as a photo, but it can
// never point at a screen whose photo is missing or still being captured.
export function gatherRefusal(frame, map) {
  if (!frame) return 'is not in this map'
  if (frame.id.startsWith('recorded-') || frame.recorded) return 'is a recorded journey screen'
  if (map.capturing || frame.status === 'pending') return 'is still being captured'
  if (frame.status === 'gap') return 'could not be captured'
  if (frame.kind === 'component-matrix') return 'is a component matrix'
}

// Fingerprint a photo by its bytes so a copied canvas or a rewritten-but-equal
// file keeps its marks fresh. Cached per path until the size or mtime changes.
const contentHashes = new Map()
function contentHash(path) {
  const info = statSync(path, { throwIfNoEntry: false })
  if (!info?.isFile()) return ''
  const key = info.size + ':' + info.mtimeMs
  const cached = contentHashes.get(path)
  if (cached?.key === key) return cached.hash
  let hash = ''
  try { hash = createHash('sha256').update(readFileSync(path)).digest('hex') } catch { return '' }
  if (contentHashes.size > 2000) contentHashes.clear()
  contentHashes.set(path, { key, hash })
  return hash
}

// The desktop photo tiers the Canvas shows for this screen (see render-frames
// assignFiles). `rev` hashes the bytes of the present desktop tiers (by tier,
// not path or mtime), so copying unchanged files keeps marks fresh.
export function gatheredPhoto(directory, map, previews, id) {
  const frame = map?.frames?.find(item => item.id === id)
  if (!frame) return null
  const saved = previews?.[id]?.desktop
  const still = frame.reopenable === false || Boolean(frame.theme && frame.theme !== 'light') || Boolean(frame.edgeState)
  const safe = name => typeof name === 'string' && photoName.test(name) ? name : undefined
  const thumb = safe(frame.thumb), image = safe(frame.image), fixed = safe(saved?.fixed)
  const file = still ? thumb || image : thumb || fixed || image
  const midFile = thumb ? (still ? image : fixed || image) : undefined
  const sharpFile = still ? undefined : safe(saved?.sharp)
  const tiers = [['file', file], ['mid', midFile], ['sharp', sharpFile]].filter(([, name]) => name)
  const rev = tiers.length
    ? createHash('sha256').update(tiers.map(([tier, name]) => tier + '=' + contentHash(join(directory, name))).join('|')).digest('hex')
    : undefined
  const { width, height } = map.viewport ?? {}
  return {
    file, midFile: midFile !== file ? midFile : undefined, sharpFile, rev,
    width: Number.isSafeInteger(width) ? width : undefined, height: Number.isSafeInteger(height) ? height : undefined,
    screenshotOnly: Boolean(frame.edgeState || (frame.reopenable === false && !frame.theme)),
    theme: frame.theme ?? null, hasSteps: Boolean(frame.steps?.length),
  }
}
