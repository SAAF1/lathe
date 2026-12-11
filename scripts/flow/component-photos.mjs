import { createHash } from 'node:crypto'
import { mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectPhotoRoots } from './component-photo-roots.mjs'
import { atomicWrite, mergeJsonFile } from './json-merge.mjs'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const photoKey = photo => JSON.stringify([photo.source, photo.componentName])

export async function createPhotoCapture(output, frames) {
  const root = await realpath(output)
  const directory = join(root, 'component-previews')
  const audit = await readFile(join(root, 'audit.json'), 'utf8').then(JSON.parse).catch(() => null)
  const definitions = audit?.scans?.find(scan => scan.photoRoots)?.photoRoots ?? []
  const packageRoots = audit?.scans?.find(scan => scan.packagePhotoRoots)?.packagePhotoRoots ?? []
  const uniqueRoots = audit?.scans?.find(scan => scan.uniqueComponentRoots)?.uniqueComponentRoots ?? []
  const slots = new Map(definitions.flatMap(def => def.markers.map(slot => [slot, def])))
  // Match a MUI root class only when one imported package claims it; two claimants yield none.
  const muiCounts = new Map()
  for (const def of packageRoots) muiCounts.set(def.muiClass, (muiCounts.get(def.muiClass) ?? 0) + 1)
  const muiRoots = new Map(packageRoots.filter(def => muiCounts.get(def.muiClass) === 1).map(def => [def.muiClass, def]))
  // Match a composite fiber name only when a single component in the repo owns that name.
  const fiberCounts = new Map()
  for (const def of uniqueRoots) fiberCounts.set(def.name, (fiberCounts.get(def.name) ?? 0) + 1)
  const fiberRoots = new Map(uniqueRoots.filter(def => fiberCounts.get(def.name) === 1).map(def => [def.name, def]))
  const photos = new Map()
  const order = new Map(frames.map((frame, i) => [frame.id, i]))
  const preferExisting = (key, frame) => order.get(photos.get(key)?.frameId) <= order.get(frame.id)
  function resolveIdentity({ file, source, name, slot, muiClass, fiberName }) {
    if (source && name) return { source, name }
    if (file && name) {
      const path = (file.startsWith('file://') ? fileURLToPath(file) : file).replaceAll('\\', '/').replace(/^\.\//, '')
      // A project-relative JSX source is self-identifying, including in older maps.
      // Absolute debug paths must match the mapped project's file, never just its basename.
      const relative = !path.startsWith('/') && !path.includes(':') && !path.split('/').includes('..') &&
        /\.[cm]?[jt]sx?$/.test(path)
      const digest = relative ? null : hash(path)
      const def = relative ? { source: path, name } : definitions.find(def => def.name === name && def.fileHash === digest)
      const marked = slots.get(slot)
      if (marked && (marked.name !== def?.name || marked.source !== def?.source)) return null
      return def
    }
    if (slot) return slots.get(slot)
    if (muiClass) return muiRoots.get(muiClass) ?? null
    if (fiberName) {
      const exact = fiberRoots.get(fiberName)
      if (exact) return exact
      // Try stripping bundler dedupe suffixes (Button2, Button$1) only when exact finds nothing.
      const stripped = fiberName.replace(/\$?\d+$/, '')
      if (stripped !== fiberName) return fiberRoots.get(stripped) ?? null
    }
    return null
  }
  async function capture(page, encoder, frame, viewport, verify) {
    await page.setViewportSize(viewport)
    if (!await verify()) return
    const inspection = await page.evaluateHandle(inspectPhotoRoots)
    try {
      const raw = await inspection.evaluate(({ candidates }) =>
        candidates.map((c, index) => ({ index, evidence: c.evidence, hasText: c.hasText, area: c.area, locator: c.locator })))
      // Prefer instances with visible text and larger area (so a TableCell captures a text cell, not a bare checkbox).
      const ranked = raw.sort((a, b) => Number(b.hasText) - Number(a.hasText) || b.area - a.area || a.index - b.index)
      for (const { index, evidence: entry, locator } of ranked) {
        try {
          const def = resolveIdentity(entry)
          if (!def) continue
          const key = JSON.stringify([def.source, def.name])
          if (preferExisting(key, frame)) continue
          await inspection.evaluate(async ({ candidates }, i) => {
            candidates[i].target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
            await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
          }, index)
          const box = await inspection.evaluate((probe, i) => probe.box(i), index)
          if (!box || !await verify()) continue
          const png = await page.screenshot({ clip: box, scale: 'device', animations: 'disabled', timeout: 3000 })
          const after = await inspection.evaluate((probe, i) => probe.box(i), index)
          if (JSON.stringify(box) !== JSON.stringify(after) || !await verify()) continue
          const base64 = await encoder.evaluate(async data => {
            const image = new Image()
            image.src = 'data:image/png;base64,' + data
            await image.decode()
            const canvas = document.createElement('canvas')
            canvas.width = image.width
            canvas.height = image.height
            canvas.getContext('2d').drawImage(image, 0, 0)
            return canvas.toDataURL('image/webp', .94).split(',')[1]
          }, png.toString('base64'))
          const bytes = Buffer.from(base64, 'base64')
          const image = hash(bytes) + '.webp'
          await mkdir(directory, { recursive: true })
          if (await realpath(directory) !== directory) throw Error('Invalid component preview directory')
          await atomicWrite(join(directory, image), bytes)
          if (preferExisting(key, frame)) continue
          photos.set(key, { image, width: png.readUInt32BE(16) / 2, height: png.readUInt32BE(20) / 2,
            frameId: frame.id, frameLabel: frame.label, route: frame.route, source: def.source, componentName: def.name, locator })
        } catch { /* A detached, obscured or unencodable element has no verified photo. */ }
      }
    } finally { await inspection.dispose() }
  }
  // Merge under the shared lock: this run's photos replace the same components and
  // photos of other components from earlier runs or recaptures are kept.
  const publish = () => mergeJsonFile(join(root, 'component-previews.json'), existing => {
    const merged = new Map((Array.isArray(existing) ? existing : []).map(photo => [photoKey(photo), photo]))
    for (const photo of photos.values()) merged.set(photoKey(photo), photo)
    return [...merged.values()]
  }, { fallback: [] })
  return { capture, publish }
}
