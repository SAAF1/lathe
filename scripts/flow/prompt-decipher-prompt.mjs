// Builds the decipher prompt: a compact relative-time gesture timeline, the
// screens those gestures touched, and the anchoring and voice rules.
const EMOJI = { up: '👍', down: '👎', heart: '❤️' }
const DECIPHER_SCHEMA = '{"relevant":boolean,"notes":[{"target":{"variantId":string,"markId"?:string,"sketchId"?:string,"callsign"?:string},"note":string,"quotes":[string,...]}],"unplaced":[{"quote":string,"why":string}]}'

// Drops marks and sketches that were drawn and erased inside the window, and
// folds repeated focus or sketch edits into one gesture.
export function summarizeGestures(events) {
  const added = new Set()
  const erased = new Set()
  for (const event of events) {
    const id = event.markId ?? event.sketchId
    if (!id) continue
    if (event.action === 'add' || event.action === 'sketch_add') added.add(id)
    else if ((event.action === 'delete' || event.action === 'sketch_delete') && added.has(id)) erased.add(id)
  }
  const out = []
  for (const event of events) {
    const id = event.markId ?? event.sketchId
    if (id && erased.has(id)) continue
    const prev = out.at(-1)
    if (event.action === 'sketch_update' && prev?.action === 'sketch_update' && prev.sketchId === event.sketchId) {
      out[out.length - 1] = event
      continue
    }
    if (event.action === 'focus' && prev?.action === 'focus' && prev.variantId === event.variantId) continue
    out.push(event)
  }
  return out.map(e => ({
    at: e.at,
    action: e.action,
    ...(e.variantId && { variantId: e.variantId }),
    ...(e.variantLabel && { variantLabel: e.variantLabel }),
    ...(e.section && { section: e.section }),
    ...(e.markId && { markId: e.markId }),
    ...(e.callsign && { callsign: e.callsign }),
    ...(e.reaction && { reaction: e.reaction }),
    ...(typeof e.active === 'boolean' && { active: e.active }),
    ...(e.disposition !== undefined && { disposition: e.disposition }),
    ...(e.note && { note: e.note }),
    ...(e.element && { element: { label: e.element.label, tag: e.element.tag, ...(e.element.component && { component: e.element.component }) } }),
    ...(e.sketchId && { sketchId: e.sketchId }),
    ...(e.kind && { kind: e.kind }),
    ...(e.text && { text: e.text }),
  }))
}

const quoted = (text, max = 120) => JSON.stringify(String(text).length > max ? String(text).slice(0, max) + '…' : String(text))

function relativeAgo(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 90) return `${seconds}s`
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)}m`
  return `${Math.round(seconds / 3600)}h`
}

export function describeGesture(g) {
  const screen = g.variantLabel ?? g.variantId ?? 'a screen'
  const mark = g.callsign ?? 'an unnamed mark'
  const emoji = EMOJI[g.reaction]
  switch (g.action) {
    case 'focus': return `opened ${screen}`
    case 'select_element': return `selected ${g.element?.label ?? 'an element'}${g.element?.component ? ` (${g.element.component})` : ''} on ${screen}`
    case 'add': return `drew ${mark} on ${screen}${emoji ? ` with ${emoji}` : ''}${g.note ? ` noting ${quoted(g.note)}` : ''}`
    case 'update':
      if (g.note) return `noted on ${mark}: ${quoted(g.note)}`
      if (emoji) return `${emoji} ${mark}`
      return g.reaction ? `marked ${mark} as ${g.reaction}` : `cleared the reaction on ${mark}`
    case 'delete': return `erased ${mark} on ${screen}`
    case 'disposition': return g.disposition ? `marked ${screen} as ${g.disposition}` : `cleared the verdict on ${screen}`
    case 'react_comment': return `${g.active === false ? 'removed' : 'added'} ${emoji ?? g.reaction} on a comment on ${screen}`
    case 'sketch_add': return `added a ${g.kind ? g.kind + ' ' : ''}sketch${g.text ? ` ${quoted(g.text)}` : ''}`
    case 'sketch_update': return `edited a sketch${g.text ? ` to ${quoted(g.text)}` : ''}`
    case 'sketch_delete': return 'erased a sketch'
    default: return `${g.action} on ${screen}`
  }
}

export function renderGestureTimeline(gestures, promptTimeMs) {
  return gestures.map(g => `- ${relativeAgo(promptTimeMs - Date.parse(g.at))} before: ${describeGesture(g)}`).join('\n')
}

// Only screens the speaker touched in this window, or whose marks they named.
export function screenCatalog(targetIndex, gestures, mentioned = []) {
  const ids = new Set(gestures.map(g => g.variantId).filter(Boolean))
  for (const mark of mentioned) ids.add(mark.variantId)
  const screens = []
  for (const id of ids) {
    const variant = targetIndex.variants.get(id)
    if (!variant) continue
    const entry = targetIndex.marksByVariant.get(id) ?? { marks: [], comments: [] }
    screens.push({
      variantId: variant.id,
      label: variant.label,
      ...(variant.section && { section: variant.section }),
      ...(variant.official && { official: true, route: variant.route }),
      ...(variant.detached && { detached: true }),
      marks: entry.marks.map(m => {
        const existing = (entry.comments ?? []).filter(c => c.markId === m.id).slice(-3).map(c => String(c.body).slice(0, 160))
        return {
          markId: m.id,
          ...(m.callsign && { callsign: m.callsign }),
          ...(m.reaction && { reaction: EMOJI[m.reaction] ?? m.reaction }),
          ...(m.note && { note: m.note }),
          ...(existing.length && { existingComments: existing }),
        }
      }),
    })
  }
  return screens
}

export function buildDecipherPrompt(verbatimPrompt, gestures, targetIndex, { promptTimeMs = Date.now(), mentioned = [] } = {}) {
  const sketchIds = new Set(gestures.map(g => g.sketchId).filter(Boolean))
  const sketches = [...targetIndex.sketches.values()].filter(s => sketchIds.has(s.id))
  const timeline = gestures.length
    ? renderGestureTimeline(gestures, promptTimeMs)
    : `- (no new gestures; the speaker names existing marks: ${mentioned.map(m => m.callsign).join(', ')})`
  return [
    'You turn a designer\'s spoken review (speech-to-text) into short notes pinned to marks on a Lathe design canvas.',
    'Return ONLY valid JSON (no markdown fences, no commentary) matching:',
    DECIPHER_SCHEMA,
    'If the prompt is not review feedback about the screens and marks below (for example coding, email or tool instructions), return {"relevant":false,"notes":[],"unplaced":[]}.',
    '',
    'Anchoring:',
    '- Speech follows gesture order. Deictic words ("this", "that", "over here", "this button", "this modal") map to the marks and screens in the order the gestures happened.',
    '- A callsign can come after the opinion ("that\'s Falcon, the other one was Echo"). Use it to confirm or correct which mark an earlier remark was about.',
    '- Remarks stay on the current target until the speaker moves to another screen or mark.',
    '- Emoji reactions (👍 👎 ❤️) are corroborating evidence: match positive remarks to 👍/❤️ marks and negative remarks to 👎 marks.',
    '- Expect speech-to-text garble: lowercase names, odd punctuation, run-on sentences ("echo" means Echo).',
    '- Default to the active or most recent target. Use unplaced ONLY for substantive feedback that truly fits no gesture, never for filler or meta-chatter.',
    '- Role-play or test phrasing ("I\'m gonna pretend I like it", "let\'s say I don\'t like X") still states that opinion.',
    '- A sentence that only names a mark ("that\'s Falcon") is not a note by itself; it tells you which mark the remark before it was about. A mark named with no opinion anywhere gets no note. Never write "No opinion is stated".',
    '- Group by concept, not raw sentence: if the speaker revises, reverses or retracts an earlier remark about the same thing later in the prompt (for example "take the H1 down" -> "actually it\'s fine" -> "change the text to X"), emit ONLY their final settled position and drop the retracted earlier remark (if fully retracted with nothing left, omit it). Test, role-play, or meta phrasing ("this is just a test", "I don\'t actually have an opinion") is NOT a retraction.',
    '- Distinct points on the same mark stay separate: if the speaker gives two different pieces of feedback about the same mark (for example changing copy AND fixing spacing), emit separate notes for each distinct point. Check that no real like, dislike or suggestion is missing before you answer.',
    '',
    'Voice:',
    '- Write note as a concise first-person designer note in the speaker\'s own words, e.g. "Not a fan of this area." or "Don\'t like the location of the dropdown." Never third person ("The user...").',
    '- Keep only the opinion: leave filler and meta-chatter ("this is just a test", "I don\'t actually have an opinion", "I\'m gonna pretend", "let\'s say") out of note and quotes.',
    '- Leave the target\'s own callsign out of note (the UI already shows it); name a different callsign only when comparing.',
    '- Never restate an existing mark note, reaction or comment; add only new thoughts.',
    '- quotes: one or more EXACT substrings copied from USER PROMPT that support the note. Keep the speaker\'s spelling.',
    '- Use only variantId and markId values from SCREENS. Never invent IDs. Omit markId for a remark about a whole screen.',
    '',
    'GESTURES (oldest first, time before the prompt):',
    timeline,
    '',
    'SCREENS:',
    JSON.stringify(screenCatalog(targetIndex, gestures, mentioned)),
    ...(sketches.length ? ['', 'SKETCHES:', JSON.stringify(sketches)] : []),
    '',
    'USER PROMPT:',
    verbatimPrompt,
  ].join('\n')
}
