import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const ALWAYS_ALLOWED = new Set('ping load check colorCatalog spacingCatalog textStyleCatalog fontFamilyCatalog variablesCatalog inspectComponentCallSite locateSource save saveTextStyleDefinition saveButtonSize saveComponentProperty saveSharedPadding savePairedPadding saveSelectionPaint saveTypography saveGridTracks saveStroke saveEffects saveTextStyle saveCornerRadii saveFlexLayout saveGap setPreviewVisibility removeEdit undo reset resetAll applyStatus'.split(' '))
const DIRECT_WRITE_OPS = new Set(['applyToSource', 'undoSourceSnapshot', 'applyComponentProp'])

const failure = (status, message, code) => Object.assign(Error(message), { status, code })

export function helperClient(stateDir, binding, { helperPort = 5188, allowDirectWrite = false, noAi = false, manualSave = false } = {}) {
  if (!Number.isInteger(helperPort) || helperPort < 1 || helperPort > 65535) throw Error('Expected a valid helper port')
  return async function handle(message) {
    // Guardrail: see docs/decisions/direct-write-opt-in.md
    if (DIRECT_WRITE_OPS.has(message.type)) {
      if (!allowDirectWrite) throw failure(403, 'Direct source writes require --allow-direct-write', 'DIRECT_WRITE_DISABLED')
    } else if (!ALWAYS_ALLOWED.has(message.type)) throw failure(403, 'Unsupported proxy operation', 'OPERATION_DENIED')
    if (!binding) throw failure(503, 'Helper state directory not configured', 'HELPER_UNCONFIGURED')
    let key
    try { key = (await readFile(join(stateDir, 'pairing-key'), 'utf8')).trim() } catch { throw failure(502, 'The paired Inspector helper pairing key is unavailable.', 'HELPER_OFFLINE') }
    const forwarded = { ...message, origin: binding.origin, expectedBindingId: binding.id, ...(noAi ? { allowAiFallback: false } : {}) }
    let helperRes
    try {
      helperRes = await fetch(`http://127.0.0.1:${helperPort}/inspector`, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify(forwarded),
        signal: AbortSignal.timeout(DIRECT_WRITE_OPS.has(message.type) ? 50_000 : 10_000),
      })
    } catch {
      throw failure(502, 'The paired Inspector helper is offline. Restart it and reload to edit.', 'HELPER_OFFLINE')
    }
    const result = await helperRes.json().catch(() => ({}))
    if (!helperRes.ok) throw failure(helperRes.status, result.error || 'The paired Inspector rejected this change', result.code)
    let value = result.value
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      value = { ...value }
      delete value.file
      delete value.visualEvidence
      if (message.type === 'applyStatus') {
        value = {
          ...value,
          autoSave: Boolean(value.autoSave !== false && !manualSave),
          allowAiFallback: Boolean(value.allowAiFallback !== false && !noAi),
          allowDirectWrite: Boolean(allowDirectWrite),
          supported: Boolean(allowDirectWrite && value.supported),
        }
      }
    }
    return value
  }
}
