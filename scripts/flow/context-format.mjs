export const LIMITS = {
  maxBytes: 8192,
  maxBodyWords: 200,
  maxQuestion: 160,
  maxDecision: 160,
  maxBullet: 220,
}

const ALLOWED_KEYS = new Set([
  'id', 'kind', 'anchor', 'derived_from', 'doc_revision', 'created', 'updated', 'question', 'decision_needed',
])
const SECTION_LIMITS = {
  Why: { min: 1, max: 4 },
  'Ruled out': { min: 0, max: 3 },
  'Revisit if': { min: 0, max: 2 },
  Callouts: { min: 0, max: 5 },
}
const SECTION_ORDER = Object.keys(SECTION_LIMITS)

function unquoteYaml(raw, key) {
  const value = raw.trim()
  if (!value) return ''
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value)
      if (typeof parsed !== 'string') throw Error()
      return parsed
    } catch {
      throw Error(`Invalid quoted string for frontmatter key "${key}".`)
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replaceAll("''", "'")
  }
  return value
}

export function parseContextMarkdown(raw) {
  if (typeof raw !== 'string') throw Error('Expected context markdown text.')
  const bytes = Buffer.byteLength(raw, 'utf8')
  if (bytes > LIMITS.maxBytes) throw Error(`Context doc is ${bytes} bytes (max ${LIMITS.maxBytes}).`)
  const text = raw.replaceAll('\r\n', '\n')
  if (!text.startsWith('---\n')) throw Error('Context doc must start with YAML frontmatter ("---").')
  const closeIndex = text.indexOf('\n---', 4)
  if (closeIndex < 0) throw Error('Context doc frontmatter is missing a closing "---".')
  const afterClose = text.slice(closeIndex + 4)
  if (afterClose && !afterClose.startsWith('\n')) throw Error('Closing "---" must end the frontmatter line.')

  const frontmatter = {}
  for (const line of text.slice(4, closeIndex).split('\n')) {
    if (!line.trim()) continue
    const sep = line.indexOf(':')
    if (sep <= 0) throw Error(`Invalid frontmatter line: ${line.trim()}`)
    const key = line.slice(0, sep).trim()
    if (!ALLOWED_KEYS.has(key)) {
      throw Error(`Unknown frontmatter key "${key}". Allowed keys: ${[...ALLOWED_KEYS].join(', ')}.`)
    }
    if (Object.hasOwn(frontmatter, key)) throw Error(`Duplicate frontmatter key "${key}".`)
    frontmatter[key] = unquoteYaml(line.slice(sep + 1), key)
  }

  const body = afterClose.slice(1)
  const sections = Object.fromEntries(SECTION_ORDER.map(name => [name, []]))
  const seen = new Set()
  let current = null
  for (const line of body.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (trimmed.startsWith('## ')) {
      const heading = trimmed.slice(3).trim()
      if (!Object.hasOwn(SECTION_LIMITS, heading)) {
        throw Error(`Unknown section "## ${heading}". Allowed sections: ${SECTION_ORDER.join(', ')}.`)
      }
      if (seen.has(heading)) throw Error(`Duplicate section "## ${heading}".`)
      seen.add(heading)
      current = heading
      continue
    }
    if (!current) throw Error('Body content must appear under an allowed "## " heading.')
    if (!trimmed.startsWith('- ') && !trimmed.startsWith('* ')) {
      throw Error(`Section "## ${current}" expects single-line "- " bullets.`)
    }
    const bullet = trimmed.slice(2).trim()
    if (!bullet) throw Error(`Section "## ${current}" contains an empty bullet.`)
    sections[current].push(bullet)
  }

  const prose = SECTION_ORDER.flatMap(name => sections[name]).join(' ').trim()
  const bodyWords = prose ? prose.split(/\s+/).length : 0
  return { frontmatter, sections, bodyWords }
}

function validateLineField(name, value, max) {
  const clean = typeof value === 'string' ? value.trim() : ''
  if (!clean) throw Error(`Frontmatter "${name}" is required.`)
  if (/[\r\n]/.test(clean)) throw Error(`Frontmatter "${name}" must be a single line.`)
  if (clean.length > max) throw Error(`Frontmatter "${name}" has ${clean.length}/${max} chars.`)
  return clean
}

export function validateContextInput(raw) {
  const { frontmatter, sections, bodyWords } = parseContextMarkdown(raw)
  const question = validateLineField('question', frontmatter.question, LIMITS.maxQuestion)
  const decisionNeeded = validateLineField('decision_needed', frontmatter.decision_needed, LIMITS.maxDecision)
  if (bodyWords > LIMITS.maxBodyWords) {
    throw Error(`Context body has ${bodyWords}/${LIMITS.maxBodyWords} words. Tighten ## Why or optional sections.`)
  }
  for (const name of SECTION_ORDER) {
    const bullets = sections[name]
    const { min, max } = SECTION_LIMITS[name]
    if (bullets.length < min) throw Error(`Section "## ${name}" requires at least ${min} bullet.`)
    if (bullets.length > max) throw Error(`Section "## ${name}" has ${bullets.length}/${max} bullets.`)
    bullets.forEach((bullet, index) => {
      if (bullet.length > LIMITS.maxBullet) {
        throw Error(`Section "## ${name}" bullet ${index + 1} has ${bullet.length}/${LIMITS.maxBullet} chars.`)
      }
    })
  }
  return { question, decisionNeeded, sections, bodyWords }
}

export function serializeContextMarkdown(doc) {
  const lines = [
    '---',
    `id: ${doc.id}`,
    `kind: ${doc.kind || 'variant'}`,
    `anchor: ${doc.anchor}`,
    ...(doc.derivedFrom ? [`derived_from: ${doc.derivedFrom}`] : []),
    `doc_revision: ${doc.docRevision}`,
    `created: ${doc.created}`,
    `updated: ${doc.updated}`,
    `question: ${JSON.stringify(doc.question)}`,
    `decision_needed: ${JSON.stringify(doc.decisionNeeded)}`,
    '---',
    '',
  ]
  const blocks = []
  for (const name of SECTION_ORDER) {
    const bullets = doc.sections[name] ?? []
    if (!bullets.length) continue
    blocks.push([`## ${name}`, ...bullets.map(bullet => `- ${bullet}`)].join('\n'))
  }
  return `${lines.join('\n')}${blocks.join('\n\n')}\n`
}
