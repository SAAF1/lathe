// Where this server's Lathe workspace lives. Normal launches use the extension's reserved path.
// Real Lathe-in-Lathe (npm run workbench) moves Outer Lathe to its own path so Inner Lathe's
// /__inspector-flow/ requests pass through to Inner.
// Guardrail: see docs/decisions/real-lathe-in-lathe.md
import { flowPath as defaultFlowPath } from '../../extension/flow-attachment.js'

const loopbackOrigin = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/

function configuredFlowPath(value) {
  if (value === undefined || value === '') return defaultFlowPath
  if (!/^\/__[a-z0-9-]+\/$/.test(value)) throw Error('INSPECTOR_FLOW_PATH must look like /__name/ (lowercase letters, digits, hyphens)')
  return value
}

// The exact public origin Inner Lathe is opened through. Never inferred from request headers.
function configuredInnerOrigin(enabled, value) {
  if (!enabled) return null
  if (!loopbackOrigin.test(value ?? '') || new URL(value).origin !== value) {
    throw Error('LATHE_INNER_OPEN_SHADOW=1 requires LATHE_INNER_PUBLIC_ORIGIN set to an exact loopback origin such as http://127.0.0.1:5485')
  }
  return value
}

export const flowPath = configuredFlowPath(process.env.INSPECTOR_FLOW_PATH)
export const nestedMode = flowPath !== defaultFlowPath
export const innerOpenShadow = process.env.LATHE_INNER_OPEN_SHADOW === '1'
export const innerPublicOrigin = configuredInnerOrigin(innerOpenShadow, process.env.LATHE_INNER_PUBLIC_ORIGIN)
