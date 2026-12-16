import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { listVariantContexts } from './context-docs.mjs'
import { withMarksLock } from './variant-marks-io.mjs'

export const SECTIONS_DIR = 'sections'
export const SECTION_LIMITS = {
  maxName: 120,
  maxKey: 240,
  maxProblem: 200,
  maxExplored: 240,
  maxBytes: 4096,
  maxQueueBytes: 65536,
}

const ALLOWED_KEYS = new Set(['section', 'created', 'updated', 'problem', 'explored'])
const missing = error => { if (error.code !== 'ENOENT') throw error }

export function sectionFileName(sectionName) {
  const clean = validateLine('section', sectionName, SECTION_LIMITS.maxName)
  const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'section'
  const hash = createHash('sha256').update(clean).digest('hex').slice(0, 8)
  return `${slug}-${hash}.md`
}

function validateLine(name, value, max, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return ''
  const clean = typeof value === 'string' ? value.trim() : ''
  if (!clean) throw Error(`Section "${name}" is required.`)
  if (/[\r\n]/.test(clean)) throw Error(`Section "${name}" must be a single line.`)
  if (clean.length > max) throw Error(`Section "${name}" has ${clean.length}/${max} chars.`)
  return clean
}

function unquote(raw, key) {
  const value = raw.trim()
  if (!value) return ''
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value)
      if (typeof parsed !== 'string') throw Error()
      return parsed
    } catch {
      throw Error(`Invalid quoted string for section key "${key}".`)
    }
  }
  return value
}

export function parseSectionMarkdown(raw) {
  if (typeof raw !== 'string') throw Error('Expected section markdown text.')
  const bytes = Buffer.byteLength(raw, 'utf8')
  if (bytes > SECTION_LIMITS.maxBytes) throw Error(`Section doc is ${bytes} bytes (max ${SECTION_LIMITS.maxBytes}).`)
  const text = raw.replaceAll('\r\n', '\n')
  if (!text.startsWith('---\n')) throw Error('Section doc must start with YAML frontmatter ("---").')
  const close = text.indexOf('\n---', 4)
  if (close < 0) throw Error('Section doc frontmatter is missing closing "---".')
  const data = {}
  for (const line of text.slice(4, close).split('\n')) {
    if (!line.trim()) continue
    const sep = line.indexOf(':')
    if (sep <= 0) throw Error(`Invalid section frontmatter line: ${line.trim()}`)
    const key = line.slice(0, sep).trim()
    if (!ALLOWED_KEYS.has(key)) throw Error(`Unknown section frontmatter key "${key}".`)
    if (Object.hasOwn(data, key)) throw Error(`Duplicate section frontmatter key "${key}".`)
    data[key] = unquote(line.slice(sep + 1), key)
  }
  const section = validateLine('section', data.section, SECTION_LIMITS.maxName)
  const problem = validateLine('problem', data.problem, SECTION_LIMITS.maxProblem)
  const explored = validateLine('explored', data.explored, SECTION_LIMITS.maxExplored, true)
  return { section, problem, explored: explored || null, created: data.created || null, updated: data.updated || null }
}

export function serializeSectionMarkdown({ section, problem, explored, created, updated }) {
  return [
    '---',
    `section: ${JSON.stringify(section)}`,
    `created: ${created}`,
    `updated: ${updated}`,
    `problem: ${JSON.stringify(problem)}`,
    ...(explored ? [`explored: ${JSON.stringify(explored)}`] : []),
    '---',
    '',
  ].join('\n')
}

async function readSectionFile(file) {
  const info = await lstat(file).catch(missing)
  if (!info) return null
  if (info.isSymbolicLink() || !info.isFile()) throw Error('Expected section doc to be a regular file.')
  return parseSectionMarkdown(await readFile(file, 'utf8'))
}

export async function readSectionOrientationFile(canvasDir, sectionName) {
  const section = validateLine('section', sectionName, SECTION_LIMITS.maxName)
  return readSectionFile(join(canvasDir, SECTIONS_DIR, sectionFileName(section)))
}

function isOpenDecision(value) {
  if (!value) return false
  return !/^none\b/i.test(value.trim())
}

export async function setSectionOrientation(canvasDir, sectionName, { problem, explored } = {}) {
  const section = validateLine('section', sectionName, SECTION_LIMITS.maxName)
  const cleanProblem = validateLine('problem', problem, SECTION_LIMITS.maxProblem)
  const cleanExplored = validateLine('explored', explored, SECTION_LIMITS.maxExplored, true)
  const dir = join(canvasDir, SECTIONS_DIR)
  await mkdir(dir, { recursive: true })
  const file = join(dir, sectionFileName(section))
  const prior = await readSectionFile(file).catch(() => null)
  const now = new Date().toISOString()
  const content = serializeSectionMarkdown({
    section,
    problem: cleanProblem,
    explored: cleanExplored || null,
    created: prior?.created || now,
    updated: now,
  })
  const temp = `${file}.${randomUUID()}`
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    await rename(temp, file)
  } finally {
    await rm(temp, { force: true })
  }
  return getSectionOrientation(canvasDir, section)
}

const QUEUE_STATE_FILE = 'queue-state.json'

export async function readQueueState(canvasDir, { strict = false } = {}) {
  const file = join(canvasDir, SECTIONS_DIR, QUEUE_STATE_FILE)
  const info = await lstat(file).catch(missing)
  if (!info) return { version: 1, sections: {} }
  if (info.isSymbolicLink() || !info.isFile()) {
    if (strict) throw Error('Expected queue-state.json to be a regular file.')
    return { version: 1, sections: {} }
  }
  if (info.size > SECTION_LIMITS.maxQueueBytes) {
    if (strict) throw Error(`Saved queue-state.json exceeds ${SECTION_LIMITS.maxQueueBytes} bytes.`)
    return { version: 1, sections: {} }
  }
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed?.version !== 1 || !parsed.sections || typeof parsed.sections !== 'object' || Array.isArray(parsed.sections)) {
      if (strict) throw Error('Invalid saved queue-state.json document.')
      return { version: 1, sections: {} }
    }
    return { version: 1, sections: parsed.sections }
  } catch (error) {
    if (strict) throw Error(error?.message || 'Invalid saved queue-state.json document.')
    return { version: 1, sections: {} }
  }
}

export async function setSectionSettled(canvasDir, sectionKey, settled, sectionName = null) {
  const key = validateLine('section', sectionKey, SECTION_LIMITS.maxKey)
  const display = sectionName ? validateLine('section', sectionName, SECTION_LIMITS.maxName) : key
  return withMarksLock(`queue:${canvasDir}`, async () => {
    const dir = join(canvasDir, SECTIONS_DIR)
    await mkdir(dir, { recursive: true })
    const state = await readQueueState(canvasDir, { strict: true })
    const settledAt = settled ? new Date().toISOString() : null
    const nextSections = { ...state.sections }
    if (settledAt) nextSections[key] = { settledAt }
    else delete nextSections[key]
    const payload = JSON.stringify({ version: 1, sections: nextSections }, null, 2) + '\n'
    if (Buffer.byteLength(payload, 'utf8') > SECTION_LIMITS.maxQueueBytes) {
      throw Error(`Queue state exceeds ${SECTION_LIMITS.maxQueueBytes} bytes.`)
    }
    const file = join(dir, QUEUE_STATE_FILE)
    const temp = `${file}.${randomUUID()}`
    try {
      await writeFile(temp, payload, { flag: 'wx', mode: 0o600 })
      await rename(temp, file)
    } finally {
      await rm(temp, { force: true })
    }
    return { sectionKey: key, section: display, settledAt }
  })
}

export async function listSectionOrientations(canvasDir) {
  const docsByName = new Map()
  const dir = join(canvasDir, SECTIONS_DIR)
  const [files, queueState] = await Promise.all([
    readdir(dir, { withFileTypes: true }).catch(missing),
    readQueueState(canvasDir),
  ])
  if (files) {
    for (const item of files) {
      if (!item.isFile() || !item.name.endsWith('.md')) continue
      try {
        const parsed = await readSectionFile(join(dir, item.name))
        if (parsed) docsByName.set(parsed.section, parsed)
      } catch { /* Surface invalid docs via check or skip silently on list. */ }
    }
  }

  const { items } = await listVariantContexts(canvasDir)
  const stats = new Map()
  for (const item of items) {
    if (!item.section || item.kind === 'flow') continue
    let entry = stats.get(item.section)
    if (!entry) {
      entry = { variantCount: 0, openDecisionCount: 0 }
      stats.set(item.section, entry)
    }
    entry.variantCount++
    if (item.hasContext && isOpenDecision(item.decisionNeeded)) entry.openDecisionCount++
  }

  const plainQueueNames = Object.keys(queueState.sections).filter(key => !key.startsWith('['))
  const names = [...new Set([...docsByName.keys(), ...stats.keys(), ...plainQueueNames])].sort((a, b) => a.localeCompare(b))
  return names.map(section => {
    const doc = docsByName.get(section)
    const count = stats.get(section) ?? { variantCount: 0, openDecisionCount: 0 }
    const settledAt = queueState.sections[section]?.settledAt ?? null
    return {
      section,
      hasDoc: Boolean(doc),
      problem: doc?.problem ?? null,
      explored: doc?.explored ?? null,
      created: doc?.created ?? null,
      updated: doc?.updated ?? null,
      settledAt,
      variantCount: count.variantCount,
      openDecisionCount: count.openDecisionCount,
    }
  })
}

export async function getSectionOrientation(canvasDir, sectionName) {
  const section = validateLine('section', sectionName, SECTION_LIMITS.maxName)
  const all = await listSectionOrientations(canvasDir)
  return all.find(item => item.section === section) ?? {
    section,
    hasDoc: false,
    problem: null,
    explored: null,
    created: null,
    updated: null,
    settledAt: null,
    variantCount: 0,
    openDecisionCount: 0,
  }
}
