import { componentPreviewRequest, previewButtonSize } from './component-preview.js'

const PROXY_API_ENDPOINT = '/__inspector-flow/proxy-api'
const FONT_URL = '/__inspector-flow/inter-latin.woff2'
const LONG_TIMEOUT_OPS = new Set(['applyToSource', 'undoSourceSnapshot', 'applyComponentProp'])

async function requestProxyApi(message) {
  const timeoutMs = LONG_TIMEOUT_OPS.has(message?.type) ? 50_000 : 10_000
  const response = await (globalThis.__inspectorNativeFetch ?? fetch)(PROXY_API_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || !payload?.ok) {
    throw Object.assign(Error(payload?.error || 'The inspector proxy request failed'), {
      code: payload?.code,
    })
  }
  return payload.value
}

async function mountProxyInspector() {
  if (window.__localhostInspectorProxyMounted) return
  window.__localhostInspectorProxyMounted = true

  // extension/ui/font.js reads localhostInspectorFontURL; expose both spellings.
  window.localhostInspectorFontURL = FONT_URL
  window.localhostInspectorFontUrl = FONT_URL

  window.phaseABridge = async message => {
    if (message?.type === 'inspectComponent' || message?.type === 'previewComponentSlot') {
      return componentPreviewRequest(message, location.origin)
    }
    if (message?.type === 'previewButtonSize') {
      return previewButtonSize(message.key, message.before, message.requested, message.route, location.origin)
    }
    return requestProxyApi(message)
  }

  await import('/__inspector-flow/variant-runtime.mjs')
  await window.phaseAInspectorReady
}

if (window.parent !== window && new URL(import.meta.url).searchParams.has('canvas')) {
  await import('./preview-wheel.mjs')
} else void mountProxyInspector().catch(error => {
  console.warn('Localhost Inspector proxy bridge failed to mount:', error?.message || error)
})
