// The saved Variant and flow-step catalog, cached by file identity so a large
// board re-reads only the frame.json files that changed.
import { statSync } from 'node:fs'
import { readFile, readdir, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const validId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
const json = async path => JSON.parse(await readFile(path, 'utf8'))

const catalogs = new Map()

export function invalidateCanvasCatalog(directory, owner) {
  const key = resolve(directory)
  if (!owner) { catalogs.delete(key); return }
  const catalog = catalogs.get(key)
  if (catalog) {
    catalog.names = null
    catalog.frames.delete(owner)
  }
}

function sameFile(left, right) {
  return left && right && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
}

export async function canvasVariants(directory, owner) {
  const key = resolve(directory)
  const root = join(key, 'variants')
  let catalog = catalogs.get(key)
  if (!catalog) {
    catalog = { frames: new Map() }
    catalogs.set(key, catalog)
  }
  const directoryStamp = await stat(root)
  if (!catalog.names || !sameFile(catalog.stamp, directoryStamp)) {
    const entries = await readdir(root, { withFileTypes: true })
    catalog.names = new Set(entries.filter(item => item.isDirectory() && validId.test(item.name)).map(item => item.name))
    catalog.stamp = directoryStamp
    for (const name of catalog.frames.keys()) if (!catalog.names.has(name)) catalog.frames.delete(name)
  }
  const names = owner ? (catalog.names.has(owner) ? [owner] : []) : [...catalog.names]
  async function read(name) {
    const path = join(root, name, 'frame.json')
    const version = statSync(path)
    const cached = catalog.frames.get(name)
    if (sameFile(cached?.version, version)) return cached.read
    const read = json(path).then(frame => {
      if (frame.id !== name) throw Error('Mismatched saved frame ID')
      return frame
    }).catch(error => {
      if (catalog.frames.get(name)?.read === read) catalog.frames.delete(name)
      throw error
    })
    catalog.frames.set(name, { version, read })
    return read
  }
  const frames = []
  for (let i = 0; i < names.length; i += 64) {
    frames.push(...await Promise.all(names.slice(i, i + 64).map(read)))
  }
  return structuredClone(frames.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id)).flatMap(frame => {
    if (!frame.steps?.length) return [frame]
    return frame.steps.map(({ key, label, route, note, reviewNote, sectionPath, respondedAt, sourceFrame }) => {
      if (typeof key !== 'string' || !validId.test(key)) throw Error('Invalid saved flow step')
      return { id: frame.id + '~' + key, anchor: frame.anchor, section: frame.section, created: frame.created,
        label, route, note, reviewNote, sectionPath, respondedAt, ...(typeof sourceFrame === 'string' && { sourceFrame }) }
    })
  }))
}
