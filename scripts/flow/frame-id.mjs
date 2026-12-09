import { createHash } from 'node:crypto'

// Stable mapped-screen identity. IDs stay digits-only (`frame-<12 digits>`) because
// every frame-file allow-list matches `frame-\d+`. Recorded journeys keep their own
// `recorded-<64 hex>` IDs and are not minted here.
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

export function frameKey({ scenario = 'default', route, steps = [], theme = 'light', state = 'live' }) {
  const clicks = steps.map(step => [step.role ?? '', step.label ?? ''])
  return JSON.stringify([scenario, route, clicks, theme || 'light', state || 'live'])
}

export function stableFrameId(key) {
  const digits = BigInt('0x' + sha256(key).slice(0, 16)) % 10n ** 12n
  return 'frame-' + digits.toString().padStart(12, '0')
}

// A repeated key or a hash collision gets a deterministic salted ID, never a duplicate.
export function claimFrameId(key, taken) {
  let id = stableFrameId(key)
  for (let salt = 2; taken.has(id); salt++) id = stableFrameId(key + '#' + salt)
  taken.add(id)
  return id
}

export function frameKeyOf(frame) {
  return frame.frameKey ?? frameKey({ route: frame.route, steps: frame.steps ?? [], theme: frame.theme, state: frame.edgeState })
}

// Old map frame ID -> new map frame ID for frames with the same identity key.
export function remapFrameIds(oldFrames, newFrames) {
  const byKey = new Map(newFrames.map(frame => [frameKeyOf(frame), frame.id]))
  const remap = new Map()
  for (const frame of oldFrames) {
    if (frame.recorded || frame.id.startsWith('recorded-')) continue
    const next = byKey.get(frameKeyOf(frame))
    if (next && next !== frame.id) remap.set(frame.id, next)
  }
  return remap
}
