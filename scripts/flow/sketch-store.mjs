import { randomUUID } from 'node:crypto'
import { access, lstat, mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { appendTrailEvent, withMarksLock } from './variant-marks-io.mjs'
import { isStoredSketchColor } from './view-controls.mjs'

const maxBytes = 2 * 1024 * 1024
const maxAssetBytes = 15 * 1024 * 1024
const assetName = /^[\da-f-]{36}\.(png|jpg|webp|gif)$/
const mimeToExt = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
const extToMime = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }
const number = (value, min, max) => Number.isFinite(value) && value >= min && value <= max

const stackPadding = value => number(value, 0, 1000) || Boolean(value && Object.keys(value).length === 4 &&
  ['top', 'right', 'bottom', 'left'].every(side => number(value[side], 0, 1000)))
const styleName = name => typeof name === 'string' && /^--[a-zA-Z_][a-zA-Z0-9_-]{0,78}$/.test(name)
const length = value => typeof value === 'string' && (value === 'normal' || /^-?\d+(?:\.\d+)?px$/.test(value) && Math.abs(parseFloat(value)) <= 2000)
function typography(style) {
  return style && Object.keys(style).length === (style.name === undefined ? 3 : 4) &&
    (style.name === undefined || styleName(style.name)) && typeof style.family === 'string' &&
    style.family.length > 0 && style.family.length <= 512 && !/[{};\\\r\n]/.test(style.family) &&
    length(style.lineHeight) && length(style.letterSpacing)
}

function validate(document) {
  const { version, revision, objects } = document ?? {}
  if (version !== 1 || !Number.isSafeInteger(revision) || revision < 0 || !Array.isArray(objects) || objects.length > 5000)
    return false
  const ids = new Set()
  const validObjects = objects.every(object => {
    const { id, kind, x, y, paint } = object ?? {}
    if (typeof id !== 'string' || !/^[\da-f-]{36}$/.test(id) || ids.has(id) ||
        !number(x, -1e9, 1e9) || !number(y, -1e9, 1e9) ||
        !isStoredSketchColor(paint?.color) || !number(paint.opacity, 0, 100) || typeof paint.visible !== 'boolean' ||
        Object.keys(paint).length !== (paint.variable === undefined ? 3 : 4) ||
        (paint.variable !== undefined && !styleName(paint.variable))) return false
    ids.add(id)
    if (Object.hasOwn(object, 'name') &&
        (!['frame', 'section', 'stack'].includes(kind) || typeof object.name !== 'string' ||
        !object.name.trim() || object.name.length > 120 || /[\r\n]/.test(object.name))) return false
    if (Object.hasOwn(object, 'sectionKey') &&
        (typeof object.sectionKey !== 'string' || !object.sectionKey.trim() || object.sectionKey.length > 240 || /[\r\n]/.test(object.sectionKey))) return false
    if (Object.hasOwn(object, 'callsign') &&
        (typeof object.callsign !== 'string' || !object.callsign.trim() || object.callsign.length > 40 || /[\r\n]/.test(object.callsign))) return false
    if (Object.hasOwn(object, 'anchorFrame') && object.anchorFrame !== null &&
        (typeof object.anchorFrame !== 'string' || !object.anchorFrame.trim() || object.anchorFrame.length > 160 || /[\r\n]/.test(object.anchorFrame))) return false
    const keys = Object.keys(object).length - Number(Object.hasOwn(object, 'name')) - Number(Object.hasOwn(object, 'parentId')) -
      Number(Object.hasOwn(object, 'sectionKey')) - Number(Object.hasOwn(object, 'callsign')) - Number(Object.hasOwn(object, 'anchorFrame'))
    if (kind === 'text') {
      const wide = Object.hasOwn(object, 'width')
      const tall = Object.hasOwn(object, 'height')
      return keys === 8 + Number(wide) + Number(tall) + Number(object.typography !== undefined) &&
        (!wide || number(object.width, 1, 8192)) && (!tall || wide && number(object.height, 1, 8192)) &&
        typeof object.text === 'string' && object.text.length <= 8000 &&
        number(object.fontSize, 1, 2000) && number(object.fontWeight, 1, 1000) && (object.typography === undefined || typography(object.typography))
    }
    if (kind === 'stack') return keys === 10 && ['row', 'column', 'row-reverse', 'column-reverse'].includes(object.axis) &&
      ['start', 'center', 'end'].includes(object.align) && number(object.gap, 0, 1000) &&
      stackPadding(object.padding) && Array.isArray(object.children) && object.children.length > 0
    if (!number(object.weight, 0, 8192)) return false
    if (kind === 'line' || kind === 'arrow') {
      return keys === 8 && number(object.dx, -8192, 8192) && number(object.dy, -8192, 8192) &&
        (object.dx !== 0 || object.dy !== 0)
    }
    if (!number(object.width, 1, 8192) || !number(object.height, 1, 8192) || !isStoredSketchColor(object.stroke)) return false
    if (kind === 'image') return keys === 11 && number(object.radius, 0, 8192) && typeof object.asset === 'string' && assetName.test(object.asset)
    if (kind === 'rectangle') return keys === 10 && number(object.radius, 0, 8192)
    return keys === 9 && (kind === 'ellipse' || kind === 'triangle' || kind === 'frame' || kind === 'section')
  })
  if (!validObjects) return false
  const byId = new Map(objects.map(object => [object.id, object]))
  const grouped = new Set()
  if (!objects.every(object => object.kind !== 'stack' || object.children.every(id => {
    const child = byId.get(id)
    if (!child || grouped.has(id) || ['stack', 'section', 'frame'].includes(child.kind)) return false
    grouped.add(id)
    return true
  }))) return false
  const checked = new Set()
  for (const object of objects) {
    let current = object
    const path = new Set()
    while (current.parentId != null && !checked.has(current)) {
      if (path.has(current) || grouped.has(current.id)) return false
      path.add(current)
      current = byId.get(current.parentId)
      if (!current || (current.kind !== 'frame' && current.kind !== 'section')) return false
    }
    for (const member of path) checked.add(member)
  }
  return true
}

async function syncDirectory(path) {
  // Node cannot open directory handles for fsync on Windows. The file itself is flushed before rename.
  if (process.platform === 'win32') return
  const handle = await open(path, 'r')
  try { await handle.sync() }
  finally { await handle.close() }
}

async function publish(file, data) {
  const temporary = file + '.' + randomUUID()
  try {
    await writeFile(temporary, data, { flag: 'wx', mode: 0o600, flush: true })
    await rename(temporary, file)
    await syncDirectory(dirname(file))
  } finally { await rm(temporary, { force: true }) }
}

export function sketchStore(directory) {
  const file = join(directory, 'sketches.json')
  let queue = Promise.resolve()

  async function read() {
    const raw = await readFile(file, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (raw === null) return { version: 1, revision: 0, objects: [] }
    const document = JSON.parse(raw)
    if (!validate(document)) throw Error('Invalid saved sketch document')
    return document
  }

  async function save(document) {
    const previous = await read()
    if (document.revision !== previous.revision) {
      if (document.revision < previous.revision && isDeepStrictEqual(document.objects, previous.objects)) {
        return { revision: previous.revision }
      }
      return null
    }
    const next = { version: 1, revision: document.revision + 1, objects: document.objects }
    await publish(file, JSON.stringify(next, null, 2) + '\n')
    await withMarksLock(directory, async () => {
      const removed = new Map(previous.objects.map(object => [object.id, object]))
      for (const object of next.objects) {
        const before = removed.get(object.id)
        removed.delete(object.id)
        if (!before || !isDeepStrictEqual(before, object)) {
          await logSketch(before ? 'sketch_update' : 'sketch_add', object)
        }
      }
      for (const object of removed.values()) await logSketch('sketch_delete', object)
    }).catch(() => { /* The sketch is already durable even if the review trail is unavailable. */ })
    return { revision: next.revision }
  }

  function logSketch(action, { id, kind, callsign, sectionKey, name, text }) {
    return appendTrailEvent(directory, {
      eventId: randomUUID(), at: new Date().toISOString(), action, sketchId: id, kind,
      ...(callsign && { callsign }), ...(sectionKey && { sectionKey }), ...(name && { name }),
      ...(kind === 'text' && { text: text.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 220).trimEnd() }),
    })
  }

  return async (request, response, origin) => {
    function reply(status, body) {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff' })
      response.end(JSON.stringify(body))
    }
    if (request.method === 'GET') {
      try { reply(200, await read()) }
      catch { reply(500, { error: 'Could not read the saved sketch.' }) }
      return
    }
    if (request.method !== 'PUT' || request.headers.origin !== origin ||
        request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      reply(403, { error: 'Expected a same-origin sketch request.' })
      return
    }
    const chunks = []
    let bytes = 0
    for await (const chunk of request) {
      bytes += chunk.length
      if (bytes > maxBytes) {
        reply(413, { error: 'This sketch is too large to save.' })
        return
      }
      chunks.push(chunk)
    }
    let document
    try { document = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* Invalid JSON. */ }
    if (!validate(document)) {
      reply(400, { error: 'The sketch contains unsupported values.' })
      return
    }
    const pending = queue.then(() => save(document))
    queue = pending.catch(() => {})
    try {
      const saved = await pending
      if (saved) reply(200, saved)
      else reply(409, { error: 'The sketch changed in another tab. This tab still has your unsaved changes.' })
    } catch { reply(500, { error: 'Could not save the sketch.' }) }
  }
}

export function sketchAssetStore(directory) {
  const dir = join(directory, 'sketch-assets')
  const mips = join(dir, '.mips')
  const mipFile = name => join(mips, name.slice(0, name.lastIndexOf('.')) + '.webp')
  async function assertNoSymlink(filePath) {
    const info = await lstat(filePath).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)))
    if (info?.isSymbolicLink()) throw Object.assign(Error('Symlink path is not allowed.'), { code: 'ESYMLINK' })
    return info
  }
  async function verifiedPath(baseDir, filePath, { requireFile = false } = {}) {
    await assertNoSymlink(dir)
    if (baseDir !== dir) await assertNoSymlink(baseDir)
    const leaf = await assertNoSymlink(filePath)
    if (requireFile && !leaf) return null
    const rootReal = await realpath(directory)
    const dirReal = await realpath(dir)
    if (dirReal !== join(rootReal, 'sketch-assets')) throw Object.assign(Error('Invalid asset root.'), { code: 'ESYMLINK' })
    const baseReal = baseDir === dir ? dirReal : await realpath(baseDir)
    if (baseDir !== dir && baseReal !== join(dirReal, '.mips')) throw Object.assign(Error('Invalid mip root.'), { code: 'ESYMLINK' })
    if (leaf) {
      const fileReal = await realpath(filePath)
      if (!fileReal.startsWith(baseReal + sep)) throw Object.assign(Error('Escaped asset path.'), { code: 'ESYMLINK' })
    }
    return filePath
  }
  return async (request, response, origin, name = '') => {
    const query = new URL(request.url, origin).searchParams
    const reply = (status, body) => {
      response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff' })
      response.end(JSON.stringify(body))
    }
    if (request.method === 'GET') {
      if (!assetName.test(name)) { response.writeHead(404).end(); return }
      const small = query.get('mip') === '512'
      let mip = null
      let data = null
      try {
        if (small) {
          const safeMip = await verifiedPath(mips, mipFile(name), { requireFile: true })
          if (safeMip) mip = await readFile(safeMip).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)))
        }
        if (!mip) {
          const safeOriginal = await verifiedPath(dir, join(dir, name), { requireFile: true })
          if (safeOriginal) data = await readFile(safeOriginal).catch(() => null)
        }
      } catch (error) {
        if (error.code === 'ESYMLINK') { response.writeHead(403).end(); return }
        if (error.code !== 'ENOENT') { response.writeHead(500).end(); return }
      }
      const body = mip || data
      if (!body) { response.writeHead(404).end(); return }
      response.writeHead(200, { 'content-type': mip ? 'image/webp' : extToMime[name.split('.').pop()],
        'cache-control': small ? 'private, no-cache' : 'private, max-age=31536000, immutable',
        'x-content-type-options': 'nosniff' })
      response.end(body)
      return
    }
    if (request.method !== 'POST' || request.headers.origin !== origin) {
      reply(403, { error: 'Only the open canvas can upload images.' })
      return
    }
    const mime = request.headers['content-type']?.split(';')[0].trim().toLowerCase()
    const target = query.get('mipFor')
    if (name || (target !== null && !assetName.test(target))) {
      reply(400, { error: 'Invalid image asset name.' })
      return
    }
    if (!Object.hasOwn(mimeToExt, mime) || (target !== null && mime !== 'image/webp')) { reply(415, { error: 'Unsupported image type.' }); return }
    const chunks = []
    let bytes = 0
    for await (const chunk of request) {
      bytes += chunk.length
      if (bytes > maxAssetBytes) { reply(413, { error: 'Image is too large (max 15 MB).' }); return }
      chunks.push(chunk)
    }
    if (!bytes) { reply(400, { error: 'Empty image.' }); return }
    const filename = target ?? `${randomUUID()}.${mimeToExt[mime]}`
    try {
      if (target) {
        const orig = await verifiedPath(dir, join(dir, target), { requireFile: true })
        if (!orig) throw Object.assign(Error('Original image is missing.'), { code: 'ENOENT' })
        await access(orig)
      }
      await assertNoSymlink(dir)
      const folder = target ? mips : dir
      if (target) await assertNoSymlink(mips)
      await mkdir(folder, { recursive: true })
      const destination = await verifiedPath(folder, target ? mipFile(target) : join(dir, filename))
      await syncDirectory(dirname(folder))
      await publish(destination, Buffer.concat(chunks))
      reply(200, { asset: filename })
    } catch (error) {
      if (error.code === 'ESYMLINK') reply(403, { error: 'Symlink path is not allowed.' })
      else if (target && error.code === 'ENOENT') reply(404, { error: 'Original image is missing.' })
      else reply(500, { error: 'Could not save image.' })
    }
  }
}
