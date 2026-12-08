import { flowPath } from '../../extension/flow-attachment.js'

export const probeHeaders = { 'X-Inspector-Preview-Origins': 'on-demand', 'X-Inspector-Probe': '1' }

export function loopbackUrl(input) {
  const url = URL.parse(input)
  if (url?.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password)
    throw Error('Supply an HTTP loopback URL (localhost, 127.0.0.1, or [::1]) without credentials')
  return url
}

export async function probeCanvas(origin, signal = AbortSignal.timeout(1500), allowAlias = true) {
  const url = origin + flowPath
  const response = await fetch(url + 'map.json', {
    headers: probeHeaders, redirect: 'manual', signal,
  })
  if (allowAlias && response.status === 404 && new URL(origin).hostname === 'localhost' &&
      response.headers.get('x-inspector-canonical-host') === '127.0.0.1') {
    await response.body?.cancel()
    return probeCanvas(origin.replace('://localhost', '://127.0.0.1'), signal, false)
  }
  const canonicalHost = response.headers.get('x-inspector-canonical-host')
  if (allowAlias && response.status === 307 && ['127.0.0.1', 'localhost'].includes(canonicalHost)) {
    const canonical = new URL(url)
    canonical.hostname = canonicalHost
    // Follow the known same-port loopback alias once, never an app redirect.
    if (canonical.origin !== origin && response.headers.get('location') === canonical.href + 'map.json') {
      await response.body?.cancel()
      return probeCanvas(canonical.origin, signal, false)
    }
  }
  if (response.status !== 200 || !response.headers.get('content-type')?.includes('application/json')) {
    await response.body?.cancel()
    return null
  }
  const map = await response.json().catch(() => null)
  if (map?.origin !== origin || !Array.isArray(map.frames) || typeof map.proposalEvents !== 'boolean') return null
  return {
    url, mode: response.headers.get('x-inspector-host') ?? 'canvas',
    project: response.headers.get('x-inspector-project'), canvasId: response.headers.get('x-inspector-canvas'),
    editingPosture: { aiFallback: response.headers.get('x-inspector-ai') ?? 'unknown' },
  }
}
