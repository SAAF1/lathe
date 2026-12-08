import { posix as path } from 'node:path'

const localHttpUrl = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i

export function validateStorybookOrigin(url) {
  const input = String(url)
  if (!localHttpUrl.test(input)) throw new TypeError('Expected a loopback HTTP Storybook URL')
  return new URL(input).origin
}

export function parseStorybookIndex(payload, origin) {
  const base = validateStorybookOrigin(origin)
  const legacy = payload?.v === 3
  const entries = legacy ? payload.stories : [4, 5].includes(payload?.v) && payload.entries
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
    throw new TypeError('Unsupported Storybook index')
  }

  const stories = []
  for (const entry of Object.values(entries)) {
    if (!entry || !(entry.type === 'story' || (legacy && entry.type === undefined))) continue
    const { id, title, name, importPath } = entry
    if (typeof id !== 'string' || !id || typeof title !== 'string' || typeof name !== 'string') continue
    const componentName = title.split('/').map(part => part.trim()).filter(Boolean).at(-1)
    if (!componentName) continue
    stories.push({
      id, title, componentName, variantName: name, importPath,
      ...(typeof entry.componentPath === 'string' && { componentPath: entry.componentPath }),
      iframeUrl: base + '/iframe.html?id=' + encodeURIComponent(id) + '&viewMode=story',
    })
  }
  return stories
}

export async function fetchStorybookStories(origin, { timeoutMs = 2500 } = {}) {
  let base
  try {
    base = validateStorybookOrigin(origin)
  } catch (error) {
    return { origin, error: error.message, stories: [] }
  }
  const errors = []
  for (const path of ['/index.json', '/stories.json']) {
    try {
      const response = await fetch(base + path, {
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error('HTTP ' + response.status)
      }
      const payload = await response.json()
      const stories = parseStorybookIndex(payload, base)
      return { origin: base, version: payload.v, stories }
    } catch (error) {
      errors.push(path + ': ' + error.message)
    }
  }
  return { origin: base, error: errors.join('; '), stories: [] }
}

// Storybook index paths are project-relative. Preserve path case for exact matches.
function sourcePath(file) {
  if (typeof file !== 'string' || !file) return ''
  return path.normalize(file.replaceAll('\\', '/')).replace(/\.[cm]?[jt]sx?$/i, '').replace(/\.(stories|story)$/i, '')
}

export function matchStorybookPreviews(components, stories) {
  const candidates = components.map(c => {
    const file = sourcePath(c.file)
    const paths = [file, ...(c.importPaths ?? []).map(sourcePath)].filter(Boolean)
    return { ...c, paths, stem: path.basename(file).toLowerCase() }
  })
  const matches = new Map(), seen = new Set()
  const identity = c => c.familyId ?? c.id
  for (const story of stories) {
    const key = story.iframeUrl || story.id
    if (seen.has(key)) continue
    seen.add(key)
    const title = story.componentName.toLowerCase()
    const titled = c => c.name.toLowerCase() === title || c.definitionName?.toLowerCase() === title
    const origin = sourcePath(story.componentPath), colocated = sourcePath(story.importPath)
    const stem = path.basename(colocated).toLowerCase()
    function atPath(file) {
      if (!file) return []
      return candidates.filter(c => c.paths.includes(file) || (titled(c) && file === sourcePath(c.source)) ||
        (!c.file && file === c.source + '/' + c.name))
    }
    let found = atPath(origin || colocated)
    if (!found.length && origin && story.componentPath.startsWith('.')) {
      found = atPath(path.join(path.dirname(colocated), origin))
    }
    if (found.length) {
      // A barrel can identify a file while the title identifies the public control.
      if (new Set(found.map(identity)).size > 1) found = found.filter(titled)
    } else if (!origin) {
      found = candidates.filter(c => titled(c) || (stem && c.stem === stem))
    }
    if (new Set(found.map(identity)).size !== 1) continue
    for (const c of found) {
      if (!matches.has(c.id)) matches.set(c.id, [])
      matches.get(c.id).push(story)
    }
  }
  return matches
}
