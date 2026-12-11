import { randomUUID } from 'node:crypto'
import { validateRect } from './variant-marks.mjs'
import {
  MARKS_LIMITS,
  UUID_PATTERN,
  VALID_EMOJI_REACTIONS,
  annotateSnapshotStaleness,
  appendTrailEvent,
  readMarksFile,
  readSnapshotDigests,
  requireScreenStore,
  saveMarksFile,
  withMarksLock,
} from './variant-marks-io.mjs'

const VALID_ROLES = new Set(['agent', 'human'])

function deriveInitials(name, role) {
  if (role === 'agent' && name.toLowerCase() === 'agent') return 'AI'
  const parts = name.trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return role === 'agent' ? 'AI' : 'U'
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts.at(-1)[0]).toUpperCase()
}

function cleanAuthor(input) {
  const role = input?.role === 'human' ? 'human' : 'agent'
  if (input?.role && !VALID_ROLES.has(input.role)) throw Error('Expected author role to be "agent" or "human".')
  const rawName = typeof input?.name === 'string' ? input.name.trim() : (typeof input === 'string' ? input.trim() : '')
  const name = rawName || (role === 'agent' ? 'Agent' : 'Reviewer')
  if (name.length > 60 || /[\r\n]/.test(name)) throw Error('Author name must be a single line up to 60 chars.')
  const rawInitials = typeof input?.initials === 'string' ? input.initials.trim().toUpperCase() : ''
  const initials = rawInitials && rawInitials.length <= 2 ? rawInitials : deriveInitials(name, role)
  return { name, role, initials }
}

function cleanBody(raw) {
  if (typeof raw !== 'string') throw Error('Expected comment body to be a string.')
  const body = raw.trim()
  if (!body) throw Error('Comment body is required.')
  if (body.length > MARKS_LIMITS.maxCommentBody) {
    throw Error(`Comment body has ${body.length}/${MARKS_LIMITS.maxCommentBody} chars.`)
  }
  return body
}

function sanitizeElement(input) {
  const fields = ['tag', 'label', 'component', 'slot', 'role', 'id']
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => key !== 'rect' && !fields.includes(key))) throw Error('Invalid element descriptor.')
  const element = {}
  for (const field of fields) {
    if (!Object.hasOwn(input, field) && field !== 'tag' && field !== 'label') continue
    const value = input[field]
    if (typeof value !== 'string') throw Error(`Expected element ${field} to be a string.`)
    const clean = value.replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim()
    if (!clean || clean.length > 120) throw Error(`Expected element ${field} to contain 1–120 characters.`)
    element[field] = clean
  }
  if (Object.hasOwn(input, 'rect')) {
    if (!Array.isArray(input.rect)) throw Error('Expected element rect to be an array.')
    element.rect = validateRect(input.rect)
  }
  return element
}

export function recordVariantFocus(canvasDir, variantId) {
  return recordGesture(canvasDir, variantId, { action: 'focus' })
}

export function recordElementSelection(canvasDir, variantId, input) {
  return recordGesture(canvasDir, variantId, { action: 'select_element', element: sanitizeElement(input) })
}

function recordGesture(canvasDir, variantId, gesture) {
  return withMarksLock(canvasDir, async () => {
    const { entry } = await requireScreenStore(canvasDir, variantId)
    const event = {
      eventId: randomUUID(),
      at: new Date().toISOString(),
      ...gesture,
      variantId,
      variantLabel: entry.label,
      section: entry.section,
    }
    await appendTrailEvent(canvasDir, event)
    return event
  })
}

export async function addVariantComment(canvasDir, variantId, input) {
  return withMarksLock(canvasDir, async () => {
    const { storeDir, entry } = await requireScreenStore(canvasDir, variantId)
    const body = cleanBody(input?.body)
    const author = cleanAuthor(input?.author ?? { name: input?.authorName, role: input?.role, initials: input?.initials })
    const doc = await readMarksFile(storeDir)
    if (doc.comments.length >= MARKS_LIMITS.maxComments) {
      throw Error(`Variant already has ${doc.comments.length}/${MARKS_LIMITS.maxComments} comments.`)
    }

    let parentId = null
    if (input?.parentId) {
      if (typeof input.parentId !== 'string' || !UUID_PATTERN.test(input.parentId)) {
        throw Error('Expected parentId to be a valid comment UUID.')
      }
      const target = doc.comments.find(c => c.id === input.parentId)
      if (!target) throw Error(`Unknown parent comment ID: ${input.parentId}`)
      // Enforce flat 1-level threading (Loom anatomy).
      parentId = target.parentId ?? target.id
    }

    let markId = null
    if (input?.markId) {
      if (typeof input.markId !== 'string' || !UUID_PATTERN.test(input.markId)) {
        throw Error('Expected markId to be a valid mark UUID.')
      }
      if (!doc.marks.some(m => m.id === input.markId)) throw Error(`Unknown mark ID: ${input.markId}`)
      markId = input.markId
    }

    const reactions = []
    if (Array.isArray(input?.reactions)) {
      for (const r of input.reactions) {
        if (!VALID_EMOJI_REACTIONS.has(r)) throw Error(`Invalid comment reaction "${r}".`)
        if (!reactions.includes(r)) reactions.push(r)
      }
    }

    const source = input?.source === 'voice' ? 'voice' : null
    const transcriptId = typeof input?.transcriptId === 'string' && UUID_PATTERN.test(input.transcriptId) ? input.transcriptId : null
    const now = new Date().toISOString()
    const comment = {
      id: randomUUID(),
      parentId,
      author,
      body,
      ...(markId ? { markId } : {}),
      ...(source ? { source } : {}),
      ...(transcriptId ? { transcriptId } : {}),
      reactions,
      createdAt: now,
    }
    const next = { ...doc, revision: doc.revision + 1, comments: [...doc.comments, comment] }
    await saveMarksFile(storeDir, next)
    if (author.role === 'human' && source !== 'voice') {
      await appendTrailEvent(canvasDir, {
        eventId: randomUUID(),
        at: now,
        action: 'comment',
        variantId,
        variantLabel: entry.label,
        section: entry.section,
        commentId: comment.id,
        ...(parentId ? { parentId } : {}),
        ...(markId ? { markId } : {}),
        author: author.name,
        body,
      })
    }
    const digests = await readSnapshotDigests(canvasDir)
    return { comment, state: annotateSnapshotStaleness(next, digests.get(variantId) ?? null) }
  })
}

export async function toggleCommentReaction(canvasDir, variantId, commentId, reaction) {
  return withMarksLock(canvasDir, async () => {
    if (typeof commentId !== 'string' || !UUID_PATTERN.test(commentId)) throw Error('Expected a valid comment UUID.')
    if (typeof reaction !== 'string' || !VALID_EMOJI_REACTIONS.has(reaction)) {
      throw Error(`Expected reaction to be one of: ${[...VALID_EMOJI_REACTIONS].join(', ')}.`)
    }
    const { storeDir, entry } = await requireScreenStore(canvasDir, variantId)
    const doc = await readMarksFile(storeDir)
    const existing = doc.comments.find(c => c.id === commentId)
    if (!existing) throw Error(`Unknown comment ID: ${commentId}`)
    const current = Array.isArray(existing.reactions) ? existing.reactions : []
    const active = !current.includes(reaction)
    const reactions = active ? [...current, reaction] : current.filter(item => item !== reaction)
    const updated = { ...existing, reactions }
    const next = {
      ...doc,
      revision: doc.revision + 1,
      comments: doc.comments.map(c => (c.id === commentId ? updated : c)),
    }
    await saveMarksFile(storeDir, next)
    await appendTrailEvent(canvasDir, {
      eventId: randomUUID(),
      at: new Date().toISOString(),
      action: 'react_comment',
      variantId,
      variantLabel: entry.label,
      section: entry.section,
      commentId,
      reaction,
      active,
    })
    const digests = await readSnapshotDigests(canvasDir)
    return { comment: updated, state: annotateSnapshotStaleness(next, digests.get(variantId) ?? null) }
  })
}

export async function deleteVariantComment(canvasDir, variantId, commentId) {
  return withMarksLock(canvasDir, async () => {
    if (typeof commentId !== 'string' || !UUID_PATTERN.test(commentId)) throw Error('Expected a valid comment UUID.')
    const { storeDir, entry } = await requireScreenStore(canvasDir, variantId)
    const doc = await readMarksFile(storeDir)
    if (!doc.comments.some(c => c.id === commentId)) throw Error(`Unknown comment ID: ${commentId}`)
    const comments = doc.comments.filter(c => c.id !== commentId && c.parentId !== commentId)
    const next = { ...doc, revision: doc.revision + 1, comments }
    await saveMarksFile(storeDir, next)
    await appendTrailEvent(canvasDir, {
      eventId: randomUUID(),
      at: new Date().toISOString(),
      action: 'delete_comment',
      variantId,
      variantLabel: entry.label,
      section: entry.section,
      commentId,
    })
    const digests = await readSnapshotDigests(canvasDir)
    return annotateSnapshotStaleness(next, digests.get(variantId) ?? null)
  })
}
