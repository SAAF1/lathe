// Synthetic dev-server bundles for the React 19 source locator tests.
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const base64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
function vlq(value) {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1
  let out = ''
  do {
    let digit = rest & 31
    rest >>>= 5
    if (rest) digit |= 32
    out += base64[digit]
  } while (rest)
  return out
}

// segments: [{ line, column, sourceLine, sourceColumn }] (all 1-based) mapped to source index 0.
export function sourceMap(source, segments) {
  const lines = []
  let previous = [0, 0, 0, 0]
  for (const { line, column, sourceLine, sourceColumn } of [...segments].sort((a, b) => a.line - b.line || a.column - b.column)) {
    while (lines.length < line) { lines.push([]); previous[0] = 0 }
    const values = [column - 1, 0, sourceLine - 1, sourceColumn - 1]
    lines[line - 1].push([values[0] - previous[0], values[1] - previous[1], values[2] - previous[2], values[3] - previous[3]].map(vlq).join(''))
    previous = values
  }
  return { version: 3, sources: [source], names: [], mappings: lines.map(line => line.join(',')).join(';') }
}

export const inlineMap = map => '//# sourceMappingURL=data:application/json;charset=utf-8;base64,' + Buffer.from(JSON.stringify(map)).toString('base64')

// webpack eval devtool wrapper: the module code is JSON-escaped inside eval("…").
export const evalModule = (id, code) => `/***/ "${id}":\n/***/ ((module) => {\n\neval(${JSON.stringify(code + '\n//# sourceURL=webpack-internal:///' + id + '\n')});\n\n/***/ }),\n`

export function position(text, needle, occurrence = 0) {
  let index = -1
  for (let i = 0; i <= occurrence; i++) index = text.indexOf(needle, index + 1)
  if (index < 0) throw Error('missing ' + needle)
  const before = text.slice(0, index).split('\n')
  return { line: before.length, column: before.at(-1).length + 1 }
}

export async function workspace(files) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lathe-locate-')))
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) }
}

// routes: { '/path': string | { body, type, status, delayMs, etag } }
export async function bundleServer(routes) {
  const requests = []
  const server = createServer((req, res) => {
    requests.push(req.url)
    const route = routes[req.url]
    if (route === undefined) return res.writeHead(404).end('missing')
    const { body, status = 200, delayMs = 0, etag } = typeof route === 'string' ? { body: route } : route
    if (etag && req.headers['if-none-match'] === etag) return res.writeHead(304).end()
    setTimeout(() => res.writeHead(status, { 'content-type': 'text/javascript', ...(etag ? { etag } : {}) }).end(body), delayMs)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: 'http://127.0.0.1:' + server.address().port, requests,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }),
  }
}
