import { constants } from 'node:fs'
import { mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const photoRoute = 'api/design-system/component-preview/'
const imageName = /^[a-f0-9]{64}\.webp$/

export async function readPhotoFile(canvasDir, name) {
  if (name.length !== 69 || !imageName.test(name)) return null
  const directory = join(await realpath(canvasDir), 'component-previews')
  if (await realpath(directory) !== directory) return null
  const path = join(directory, name)
  if (await realpath(path) !== path) return null
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    return stat.isFile() && stat.size <= 4 * 1024 * 1024 ? await file.readFile() : null
  } finally { await file.close() }
}

async function mappedPhotos(canvasDir) {
  if (!canvasDir) return []
  try {
    const root = await realpath(canvasDir)
    const file = join(root, 'component-previews.json')
    if (await realpath(file) !== file) return []
    const entries = JSON.parse(await readFile(file, 'utf8'))
    if (!Array.isArray(entries) || !entries.length) return []
    const map = JSON.parse(await readFile(join(root, 'map.json'), 'utf8'))
    const mapped = new Map(map.frames.map(frame => [frame.id, frame]))
    return entries.filter(entry => {
      const { image, width, height, frameId, frameLabel, route } = entry ?? {}
      const frame = mapped.get(frameId)
      return frame && frame.route === route && frame.label === frameLabel &&
        typeof image === 'string' && image.length === 69 && imageName.test(image) &&
        Number.isFinite(width) && width > 0 && width <= 1280 && Number.isFinite(height) && height > 0 && height <= 512
    })
  } catch { return [] }
}

export async function readPhotoIndex(canvasDir) {
  const photos = new Map()
  for (const { image, width, height, source, componentName, frameId, frameLabel, route } of await mappedPhotos(canvasDir)) {
    photos.set(JSON.stringify([source, componentName]), { source: 'capture',
      imageUrl: '/__inspector-flow/' + photoRoute + image, width, height, frameId, frameLabel, route })
  }
  return photos
}

// canvas init stages verified capture assets in a new directory before publishing it.
export async function copyComponentPhotos(root, stage) {
  const copied = []
  const directory = join(stage, 'component-previews')
  for (const entry of await mappedPhotos(root)) {
    const bytes = await readPhotoFile(root, entry.image).catch(() => null)
    if (!bytes) continue
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, entry.image), bytes)
    copied.push(entry)
  }
  if (copied.length) await writeFile(join(stage, 'component-previews.json'), JSON.stringify(copied))
}
