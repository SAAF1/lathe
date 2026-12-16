import { createHash, randomUUID } from 'node:crypto'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { photoRoute, readPhotoFile } from './component-photo-files.mjs'
import { createComponentPreviews } from './design-system-previews.mjs'
import { lazyReviewContext } from './review-context-summary.mjs'
import { addDesignSystemComment, buildDesignSystemSheet, designSystemGuidance, refreshSheetVerdicts, setDesignSystemVerdict } from './design-system-verdicts.mjs'
import { canvasVariants } from './canvas.mjs'
import { getVariantContext, listVariantContexts } from './context-docs.mjs'
import { screenFrameId } from './official-screen-marks.mjs'
import { listSectionOrientations, readQueueState, setSectionSettled } from './section-docs.mjs'
import {
  addVariantComment, deleteVariantComment, recordElementSelection, recordVariantFocus, toggleCommentReaction,
} from './variant-feedback.mjs'
import { appendTrailEvent, requireScreenStore } from './variant-marks-io.mjs'
import {
  addVariantMark, collectUsedCallsigns, deleteVariantMark, listScreenFeedback, readReviewTrail,
  readSnapshotDigests, readVariantMarks, setVariantDisposition, updateVariantMark,
} from './variant-marks.mjs'

const MAX_POST_BYTES = 32768

export function reply(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(JSON.stringify(body))
}

export async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_POST_BYTES) throw Object.assign(Error('Request payload too large'), { status: 413 })
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(Error('Expected valid JSON payload'), { status: 400 })
  }
}

function sameOriginJson(request, origin) {
  return request.headers.origin === origin && request.headers['content-type']?.split(';')[0].trim() === 'application/json'
}

// Skips the same generated and dependency folders the component scan skips (component-usage.mjs).
const unscannedDirs = new Set(['node_modules', 'dist', 'build', '.next', '.git', 'coverage'])

// A cheap stat-only fingerprint of the app's sources: any added, removed, renamed or edited file
// (or a changed node_modules folder after an install) changes it. No watcher, so nothing keeps Node alive.
export function sourceFingerprint(appRoot) {
  const hash = createHash('sha1')
  const stamp = (path, stat) => hash.update(path + '\0' + stat.mtimeMs + '\0' + stat.size + '\n')
  try { stamp('node_modules', statSync(join(appRoot, 'node_modules'))) } catch { /* No installed packages. */ }
  const walk = dir => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { if (!unscannedDirs.has(entry.name)) walk(path); continue }
      try { stamp(path, statSync(path)) } catch { /* Removed while walking; the next read sees it. */ }
    }
  }
  walk(appRoot)
  return hash.digest('hex')
}

// attachPreviews (design-system-previews.mjs) adds live component previews to the sheet a client reads.
// The source scan (buildSheet) is cached until the app's files change; verdicts and threads are re-read
// from the canvas on every request, so a verdict or comment is never served stale.
export function createReviewApi(canvasDir, getRows = () => canvasVariants(canvasDir), appRoot,
  { attachPreviews = createComponentPreviews(), buildSheet = buildDesignSystemSheet } = {}) {
  const lazyContext = lazyReviewContext(canvasDir, getRows)
  const withPreviews = sheet => attachPreviews(sheet, canvasDir)
  let scan = null // { fingerprint, sheet: Promise }
  // Every request gets fresh copies of sections, items and families, so attachPreviews never edits the cached scan.
  async function currentSheet() {
    const fingerprint = sourceFingerprint(appRoot)
    let current = scan
    if (current?.fingerprint !== fingerprint) {
      const next = current = scan = { fingerprint, sheet: Promise.resolve().then(() => buildSheet(canvasDir, appRoot)) }
      next.sheet.catch(() => { if (scan === next) scan = null })
    }
    const sheet = refreshSheetVerdicts(canvasDir, await current.sheet)
    return sheet.families ? { ...sheet, families: sheet.families.map(family => ({ ...family })) } : sheet
  }
  return async function handleReviewApi(request, response, origin, route, url) {
    if (route.startsWith(photoRoute)) {
      if (request.method !== 'GET') return reply(response, 405, { ok: false, error: 'Method not allowed' })
      const image = await readPhotoFile(canvasDir, route.slice(photoRoute.length)).catch(() => null)
      if (!image) return reply(response, 404, { ok: false, error: 'Component photo missing' })
      response.writeHead(200, { 'content-type': 'image/webp', 'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=31536000, immutable' }).end(image)
      return
    }
    if (['api/design-system', 'api/design-system/verdict', 'api/design-system/comment'].includes(route)) {
      const read = route === 'api/design-system'
      if (request.method !== (read ? 'GET' : 'POST')) return reply(response, 405, { ok: false, error: 'Method not allowed' })
      if (!read && !sameOriginJson(request, origin)) return reply(response, 403, { ok: false, error: 'Expected a same-origin JSON request' })
      if (!appRoot) return reply(response, 404, { ok: false, error: 'No app directory for this canvas' })
      try {
        const payload = read ? null : await readJsonBody(request)
        const sheet = await currentSheet()
        if (read) return reply(response, 200, { ok: true, value: await withPreviews(sheet) })
        const section = sheet.sections.find(row => row.sourceGroup === payload?.targetId)
        const item = sheet.sections.some(row => row.items.some(i => i.id === payload?.targetId))
        if (route.endsWith('/comment')) {
          if (!item && !section) throw Error('Unknown feedback target')
          const thread = await addDesignSystemComment(canvasDir, payload)
          return reply(response, 200, { ok: true, value: thread })
        }
        if (payload?.targetType === 'section' ? !section : !item) throw Error('Unknown verdict target')
        if (section && payload.knownItems === undefined) payload.knownItems = section.items.map(i => i.id)
        await setDesignSystemVerdict(canvasDir, payload)
        return reply(response, 200, { ok: true, value: await withPreviews(refreshSheetVerdicts(canvasDir, sheet)) })
      } catch (error) {
        return reply(response, error.status ?? 400, { ok: false, error: error.message })
      }
    }
    if (route === 'review-context') {
      if (request.method !== 'GET') { reply(response, 405, { ok: false, error: 'Method not allowed' }); return }
      const id = url.searchParams.get('id')
      try {
        if (!id && (url.searchParams.has('section') || url.searchParams.get('summary') === '1')) {
          const value = await lazyContext(url.searchParams.get('section'))
          return reply(response, 200, { ok: true, value })
        }
        if (id && screenFrameId(id)) {
          // Official screens have no context doc; the store refuses unknown or out-of-map IDs.
          const { entry: { section: _section, ...entry } } = await requireScreenStore(canvasDir, id)
          return reply(response, 200, { ok: true, value: { ...await readVariantMarks(canvasDir, id), ...entry, kind: 'screen' } })
        }
        const guidance = appRoot ? { designSystem: await designSystemGuidance(canvasDir, appRoot) } : {}
        if (id) {
          const [context, marks] = await Promise.all([
            getVariantContext(canvasDir, id),
            readVariantMarks(canvasDir, id).catch(() => null),
          ])
          reply(response, 200, { ok: true, value: { ...context, ...guidance, ...(marks ? { marks } : {}) } })
          return
        }
        const [sections, queueState, list, snapshotMap, usedCallsigns, screens] = await Promise.all([
          listSectionOrientations(canvasDir),
          readQueueState(canvasDir),
          listVariantContexts(canvasDir),
          readSnapshotDigests(canvasDir),
          collectUsedCallsigns(canvasDir),
          listScreenFeedback(canvasDir),
        ])
        const variants = await Promise.all(list.items.map(async item => {
          if (item.kind === 'flow') return item
          const marks = await readVariantMarks(canvasDir, item.id, { snapshotMap })
          return { ...item, disposition: marks.disposition, marks: marks.marks, comments: marks.comments }
        }))
        reply(response, 200, { ok: true, value: { ...guidance, sections, queueState: queueState.sections, variants, screens, usedCallsigns: [...usedCallsigns] } })
      } catch (error) {
        reply(response, 400, { ok: false, error: error.message })
      }
      return
    }

    if (route === 'marks-trail') {
      if (request.method !== 'GET') { reply(response, 405, { ok: false, error: 'Method not allowed' }); return }
      try {
        const since = url.searchParams.get('since') || undefined
        const rawLimit = url.searchParams.get('limit')
        const limit = rawLimit ? Number(rawLimit) : 50
        const value = await readReviewTrail(canvasDir, { since, limit })
        reply(response, 200, { ok: true, value })
      } catch (error) {
        reply(response, 400, { ok: false, error: error.message })
      }
      return
    }

    if (route === 'marks') {
      if (request.method !== 'POST') { reply(response, 405, { ok: false, error: 'Method not allowed' }); return }
      if (!sameOriginJson(request, origin)) {
        reply(response, 403, { ok: false, error: 'Expected a same-origin JSON request' })
        return
      }
      try {
        const body = await readJsonBody(request)
        const { action, variantId } = body ?? {}
        if (action === 'settleSection') {
          const result = await setSectionSettled(canvasDir, body.sectionKey ?? body.section, Boolean(body.settled), body.section ?? null)
          await appendTrailEvent(canvasDir, {
            eventId: randomUUID(), at: new Date().toISOString(),
            action: result.settledAt ? 'settle' : 'unsettle', section: result.section, sectionKey: result.sectionKey,
          })
          reply(response, 200, { ok: true, value: result })
          return
        }
        if (!variantId) { reply(response, 400, { ok: false, error: 'Expected variantId' }); return }
        if (action === 'add') {
          const result = await addVariantMark(canvasDir, variantId, {
            source: body.source === 'agent' ? 'agent' : 'user',
            kind: body.source === 'agent' ? 'changed' : 'reaction',
            shape: body.shape,
            intent: body.intent,
            reaction: body.reaction,
            rect: body.rect,
            points: body.points,
            snapshotDigest: body.snapshotDigest,
            callsign: body.callsign,
            label: body.label,
            note: body.note,
          })
          reply(response, 200, { ok: true, value: result })
          return
        }
        if (action === 'update') {
          const patch = {}
          if (Object.hasOwn(body, 'reaction')) patch.reaction = body.reaction
          if (Object.hasOwn(body, 'note')) patch.note = body.note
          const result = await updateVariantMark(canvasDir, variantId, body.markId, patch)
          reply(response, 200, { ok: true, value: result })
          return
        }
        if (action === 'delete') {
          const state = await deleteVariantMark(canvasDir, variantId, body.markId)
          reply(response, 200, { ok: true, value: state })
          return
        }
        if (action === 'disposition') {
          const state = await setVariantDisposition(canvasDir, variantId, body.disposition)
          reply(response, 200, { ok: true, value: state })
          return
        }
        if (action === 'focus') {
          const event = await recordVariantFocus(canvasDir, variantId)
          reply(response, 200, { ok: true, value: event })
          return
        }
        if (action === 'selectElement') {
          const event = await recordElementSelection(canvasDir, variantId, body.element)
          reply(response, 200, { ok: true, value: event })
          return
        }
        if (action === 'comment') {
          const result = await addVariantComment(canvasDir, variantId, body)
          reply(response, 200, { ok: true, value: result })
          return
        }
        if (action === 'reactComment') {
          const result = await toggleCommentReaction(canvasDir, variantId, body.commentId, body.reaction)
          reply(response, 200, { ok: true, value: result })
          return
        }
        if (action === 'deleteComment') {
          const state = await deleteVariantComment(canvasDir, variantId, body.commentId)
          reply(response, 200, { ok: true, value: state })
          return
        }
        reply(response, 400, {
          ok: false,
          error: 'Expected action: add, update, delete, disposition, focus, comment, reactComment, or deleteComment',
        })
      } catch (error) {
        reply(response, error.status ?? 400, { ok: false, error: error.message })
      }
      return
    }

    reply(response, 404, { ok: false, error: 'Unknown review route' })
  }
}
