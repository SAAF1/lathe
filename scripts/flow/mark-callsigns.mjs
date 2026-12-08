export const CALLSIGN_WORDS = [
  'Amber', 'Bravo', 'Cedar', 'Delta', 'Echo', 'Falcon', 'Ginger', 'Harbor', 'Indigo', 'Jasper',
  'Kilo', 'Lemon', 'Mango', 'Nectar', 'Olive', 'Pepper', 'Quartz', 'River', 'Silver', 'Tango',
  'Umber', 'Velvet', 'Walnut', 'Yellow', 'Zebra',
  'Acorn', 'Bison', 'Coral', 'Dahlia', 'Ember', 'Fable', 'Granite', 'Hazel', 'Ivory', 'Juniper',
  'Kelp', 'Lantern', 'Maple', 'Nutmeg', 'Opal', 'Pebble', 'Quill', 'Redwood', 'Saffron', 'Timber',
  'Upland', 'Verbena', 'Willow', 'Yarrow', 'Zenith',
]

const VALID_CALLSIGN = /^[A-Za-z][A-Za-z0-9 -]{1,23}$/

export function normalizeCallsign(value) {
  if (typeof value !== 'string') return null
  const clean = value.trim().replace(/\s+/g, ' ')
  return VALID_CALLSIGN.test(clean) ? clean : null
}

export function pickNextCallsign(usedIterable, preferred = null) {
  const taken = new Set()
  for (const item of usedIterable ?? []) {
    if (typeof item === 'string' && item.trim()) taken.add(item.trim().toLowerCase())
  }
  const cleanPreferred = normalizeCallsign(preferred)
  if (cleanPreferred && !taken.has(cleanPreferred.toLowerCase())) return cleanPreferred
  for (const word of CALLSIGN_WORDS) {
    if (!taken.has(word.toLowerCase())) return word
  }
  for (let round = 2; round < 1000; round++) {
    for (const word of CALLSIGN_WORDS) {
      const candidate = `${word} ${round}`
      if (!taken.has(candidate.toLowerCase())) return candidate
    }
  }
  return `Mark ${taken.size + 1}`
}

export function formatSpokenRef(variantLabel, callsign) {
  const label = typeof variantLabel === 'string' ? variantLabel.trim() : ''
  return label ? `${label} · ${callsign}` : callsign
}
