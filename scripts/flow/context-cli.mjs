import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  checkVariantContexts, getVariantContext, listVariantContexts, setVariantContext,
} from './context-docs.mjs'
import { getSectionOrientation, listSectionOrientations, setSectionOrientation } from './section-docs.mjs'
import { addVariantComment, deleteVariantComment } from './variant-feedback.mjs'
import {
  addVariantMark, deleteVariantMark, readReviewTrail, readVariantMarks, setVariantDisposition,
} from './variant-marks.mjs'
import { listVoiceTranscripts } from './prompt-decipher.mjs'
import { drainPendingPrompts } from './prompt-watcher.mjs'

function readStdin() {
  return new Promise((resolveStdin, rejectStdin) => {
    const chunks = []
    process.stdin.on('data', chunk => chunks.push(chunk))
    process.stdin.on('end', () => resolveStdin(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', rejectStdin)
  })
}

function parseFlags(args, allowed, booleanFlags = new Set()) {
  const options = new Map()
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (booleanFlags.has(token)) {
      if (options.has(token)) throw Error('Duplicate flag: ' + token)
      options.set(token, true)
      continue
    }
    if (allowed.has(token)) {
      if (i + 1 >= args.length || options.has(token)) throw Error('Expected one value for ' + token)
      options.set(token, args[++i])
      continue
    }
    if (token.startsWith('--')) throw Error('Unknown flag: ' + token)
    positional.push(token)
  }
  return { positional, options }
}

function parseQuadFlag(raw, flagName) {
  if (!raw) return null
  const parts = raw.split(',').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isFinite(n))) {
    throw Error(`Expected ${flagName} with four comma-separated numbers in [0, 1].`)
  }
  return parts
}

const findUsage = 'Usage: canvas.mjs find CANVAS_OR_APP [FRAME_ID] [--text TEXT] [--role ROLE] [--cls CLASS] [--region REGION] [--kind KIND] [--limit N]'
const staleHint = 'Recapture this screen before marking it.'

// Where visible things sit on saved screen photos, read from positions/<id>.json with no browser.
// --text matches when the visible text or accessible name contains TEXT (any case); each match reports
// its exact text, to copy into a gather mark's find.text. Rects are normalized [x, y, w, h].
export async function runFindCli(args, resolveCanvasDir) {
  const { positional, options } = parseFlags(args, new Set(['--text', '--role', '--cls', '--region', '--kind', '--limit']))
  if (positional.length < 1 || positional.length > 2) throw Error(findUsage)
  const [target, frameId] = positional
  const directory = await resolveCanvasDir(target)
  const limit = options.has('--limit') ? Number(options.get('--limit')) : 50
  if (!Number.isSafeInteger(limit) || limit < 1) throw Error('--limit must be a positive whole number')
  const query = {}
  for (const name of ['role', 'cls', 'region', 'kind']) if (options.has('--' + name)) query[name] = options.get('--' + name)
  if (options.has('--text')) query.text = { contains: options.get('--text') }
  if (!frameId && !Object.keys(query).length) throw Error('Searching every screen needs at least one of --text, --role, --cls, --region or --kind.\n' + findUsage)
  const [{ readVerifiedPositions, findBoxes }, { normalizedRect }] = await Promise.all([import('./capture-positions.mjs'), import('./canvas-gather.mjs')])
  const map = JSON.parse(await readFile(join(directory, 'map.json'), 'utf8'))
  const previews = await readFile(join(directory, 'previews.json'), 'utf8').then(JSON.parse).catch(() => null)
  const describe = (doc, { box, item }) => ({ rect: normalizedRect(box, doc.viewport), text: item.x ?? item.n ?? '', ...(item.n && item.x && { name: item.n }),
    ...(item.r && { role: item.r }), kind: item.k, ...(item.c && { cls: item.c }), tag: item.t })
  if (frameId) {
    if (!map.frames?.some(frame => frame.id === frameId)) throw Error(`Screen ${JSON.stringify(frameId)} is not in this map`)
    const verified = await readVerifiedPositions(directory, map, previews, frameId)
    if (verified.status !== 'ok') return { frameId, status: verified.status, hint: staleHint }
    const hits = findBoxes(verified.doc, query)
    const counts = {}
    for (const { item } of hits) counts[item.k] = (counts[item.k] ?? 0) + 1
    return { frameId, status: 'ok', totalMatches: hits.length, shown: Math.min(limit, hits.length), truncated: hits.length > limit,
      counts, matches: hits.slice(0, limit).map(hit => describe(verified.doc, hit)) }
  }
  const result = { totalMatches: 0, shown: 0, truncated: false, frames: [], skipped: { missing: [], stale: [] } }
  for (const frame of map.frames ?? []) {
    const verified = await readVerifiedPositions(directory, map, previews, frame.id)
    if (verified.status !== 'ok') { result.skipped[verified.status].push(frame.id); continue }
    const hits = findBoxes(verified.doc, query)
    if (!hits.length) continue
    result.totalMatches += hits.length
    const room = limit - result.shown
    if (room <= 0) { result.truncated = true; continue }
    if (hits.length > room) result.truncated = true
    const matches = hits.slice(0, room).map(hit => describe(verified.doc, hit))
    result.shown += matches.length
    result.frames.push({ frameId: frame.id, label: frame.label ?? frame.route, route: frame.route, matches })
  }
  if (result.skipped.missing.length || result.skipped.stale.length) result.hint = 'Skipped screens have no positions or a changed photo. ' + staleHint
  return result
}

export async function runContextCli(command, args, resolveCanvasDir) {
  const [subcommand, target, ...rest] = args
  if (!subcommand || !target) throw Error(`Usage: canvas.mjs ${command} <subcommand> CANVAS_OR_APP ...`)
  const directory = await resolveCanvasDir(target)

  if (command === 'context') {
    if (subcommand === 'list') {
      const { positional, options } = parseFlags(rest, new Set(['--limit']))
      if (positional.length) throw Error('Usage: canvas.mjs context list CANVAS_OR_APP [--limit N]')
      const limit = options.has('--limit') ? Number(options.get('--limit')) : undefined
      return listVariantContexts(directory, { limit })
    }
    if (subcommand === 'get' && rest.length === 1) return getVariantContext(directory, rest[0])
    if (subcommand === 'set') {
      const { positional, options } = parseFlags(rest, new Set(['--file', '--derived-from']))
      if (positional.length !== 1 || !options.has('--file')) {
        throw Error('Usage: canvas.mjs context set CANVAS_OR_APP ID --file PATH [--derived-from ID]')
      }
      const source = options.get('--file')
      const raw = source === '-' ? await readStdin() : await readFile(source, 'utf8')
      return setVariantContext(directory, positional[0], raw, { derivedFrom: options.get('--derived-from') })
    }
    if (subcommand === 'check' && rest.length === 0) {
      const report = await checkVariantContexts(directory)
      if (!report.ok) process.exitCode = 1
      return report
    }
    throw Error('Usage: canvas.mjs context list|get|set|check CANVAS_OR_APP ...')
  }

  if (command === 'section') {
    if (subcommand === 'list' && rest.length === 0) return listSectionOrientations(directory)
    if (subcommand === 'get' && rest.length === 1) return getSectionOrientation(directory, rest[0])
    if (subcommand === 'set') {
      const { positional, options } = parseFlags(rest, new Set(['--problem', '--explored']))
      if (positional.length !== 1 || !options.has('--problem')) {
        throw Error('Usage: canvas.mjs section set CANVAS_OR_APP NAME --problem TEXT [--explored TEXT]')
      }
      return setSectionOrientation(directory, positional[0], {
        problem: options.get('--problem'),
        explored: options.get('--explored'),
      })
    }
    throw Error('Usage: canvas.mjs section list|get|set CANVAS_OR_APP ...')
  }

  if (command === 'marks') {
    if (subcommand === 'list' && rest.length === 1) return readVariantMarks(directory, rest[0])
    if (subcommand === 'add') {
      const { positional, options } = parseFlags(
        rest,
        new Set(['--reaction', '--shape', '--rect', '--points', '--label', '--note', '--snapshot']),
        new Set(['--changed']),
      )
      if (positional.length !== 1) {
        throw Error('Usage: canvas.mjs marks add CANVAS_OR_APP ID (--changed --rect x,y,w,h | [--reaction NAME] [--shape box|arrow|line] [--rect x,y,w,h] [--points x1,y1,x2,y2]) [--label TEXT] [--note TEXT]')
      }
      const isAgent = Boolean(options.get('--changed'))
      return addVariantMark(directory, positional[0], {
        source: isAgent ? 'agent' : 'user',
        kind: isAgent ? 'changed' : 'reaction',
        shape: options.get('--shape'),
        reaction: options.get('--reaction'),
        rect: parseQuadFlag(options.get('--rect'), '--rect'),
        points: parseQuadFlag(options.get('--points'), '--points'),
        snapshotDigest: options.get('--snapshot'),
        label: options.get('--label'),
        note: options.get('--note'),
      })
    }
    if (subcommand === 'delete' && rest.length === 2) return deleteVariantMark(directory, rest[0], rest[1])
    if (subcommand === 'comment') {
      const { positional, options } = parseFlags(
        rest,
        new Set(['--body', '--author', '--role', '--initials', '--parent', '--mark']),
      )
      if (positional.length !== 1 || !options.has('--body')) {
        throw Error('Usage: canvas.mjs marks comment CANVAS_OR_APP ID --body TEXT [--author NAME] [--role agent|human] [--parent UUID] [--mark UUID]')
      }
      return addVariantComment(directory, positional[0], {
        body: options.get('--body'),
        author: { name: options.get('--author'), role: options.get('--role'), initials: options.get('--initials') },
        parentId: options.get('--parent'),
        markId: options.get('--mark'),
      })
    }
    if (subcommand === 'delete-comment' && rest.length === 2) {
      return deleteVariantComment(directory, rest[0], rest[1])
    }
    if (subcommand === 'disposition' && rest.length === 2) {
      return setVariantDisposition(directory, rest[0], rest[1] === 'none' ? null : rest[1])
    }
    if (subcommand === 'trail') {
      const { positional, options } = parseFlags(rest, new Set(['--since', '--limit']))
      if (positional.length) throw Error('Usage: canvas.mjs marks trail CANVAS_OR_APP [--since ISO_OR_ID] [--limit N]')
      const limit = options.has('--limit') ? Number(options.get('--limit')) : 50
      return readReviewTrail(directory, { since: options.get('--since'), limit })
    }
    if (subcommand === 'transcripts') {
      const { positional, options } = parseFlags(rest, new Set(['--limit']))
      if (positional.length) throw Error('Usage: canvas.mjs marks transcripts CANVAS_OR_APP [--limit N]')
      const limit = options.has('--limit') ? Number(options.get('--limit')) : 20
      return { transcripts: await listVoiceTranscripts(directory, { limit }) }
    }
    if (subcommand === 'ingest') {
      const { positional, options } = parseFlags(rest, new Set(['--app']), new Set(['--dry-run', '--no-ai']))
      if (positional.length) throw Error('Usage: canvas.mjs marks ingest CANVAS_OR_APP [--app DIR] [--dry-run] [--no-ai]')
      const results = await drainPendingPrompts({
        canvasDir: directory,
        appRoot: options.get('--app') ?? target,
        allowAi: !options.get('--no-ai') && process.env.INSPECTOR_NO_AI !== '1',
        dryRun: Boolean(options.get('--dry-run')),
      })
      return { processed: results.length, results }
    }
    throw Error('Usage: canvas.mjs marks list|add|delete|comment|delete-comment|disposition|trail|transcripts|ingest CANVAS_OR_APP ...')
  }

  throw Error('Unknown command: ' + command)
}
