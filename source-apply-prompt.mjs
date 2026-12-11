import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isProtectedPath, parseSourceLocation } from './source-direct-apply.mjs'

const ignoredSearchDirs = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', '.svelte-kit', '.turbo', 'coverage', '.cache', 'out'])
const searchableSourceFile = /\.(tsx|jsx|ts|js|mjs|cjs|html|vue|svelte|mdx)$/i

export async function readSourceFile(repoRoot, file) {
  if (isAbsolute(file)) throw Error('Expected a relative source path.')
  const root = await realpath(repoRoot)
  const target = await realpath(resolve(root, file))
  const rel = relative(root, target)
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw Error('Expected a repository source file.')
  return { file: rel.split(sep).join('/'), content: await readFile(target, 'utf8') }
}

async function readCodeSnippet(repoRoot, loc) {
  if (!loc) return null
  try {
    const { file, content } = await readSourceFile(repoRoot, loc.file)
    const lines = content.split('\n')
    const start = Math.max(1, loc.line - 20)
    const end = Math.min(lines.length, loc.line + 20)
    const numbered = lines.slice(start - 1, end).map((text, idx) => `${start + idx}: ${text}`).join('\n')
    return { file, start, end, snippet: numbered }
  } catch {
    return null
  }
}

async function findTextEditHints(repoRoot, edit, { maxFiles = 600, maxMatches = 3, protectedDirs = [] } = {}) {
  const isTextEdit = edit?.property === 'text' || edit?.target?.kind === 'text'
  const needle = typeof edit?.before === 'string' ? edit.before.trim() : ''
  if (!isTextEdit || needle.length < 2) return { matches: [], protectedOnly: false }
  let root
  try { root = await realpath(repoRoot) } catch { return { matches: [], protectedOnly: false } }
  const srcDir = join(root, 'src')
  const startDir = await stat(srcDir).then(info => (info.isDirectory() ? srcDir : root), () => root)
  const queue = [startDir]
  const matches = []
  let protectedMatches = 0
  let scanned = 0
  while (queue.length && scanned < maxFiles && matches.length < maxMatches) {
    const dir = queue.shift()
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (scanned >= maxFiles || matches.length >= maxMatches) break
      if (entry.isDirectory()) {
        if (!ignoredSearchDirs.has(entry.name) && !entry.name.startsWith('.')) queue.push(join(dir, entry.name))
        continue
      }
      if (!entry.isFile() || !searchableSourceFile.test(entry.name)) continue
      const fullPath = join(dir, entry.name)
      const info = await stat(fullPath).catch(() => null)
      if (!info || info.size > 512 * 1024) continue
      scanned++
      const content = await readFile(fullPath, 'utf8').catch(() => null)
      if (!content) continue
      const idx = content.indexOf(needle)
      if (idx < 0) continue
      if (isProtectedPath(root, fullPath, protectedDirs)) { protectedMatches++; continue }
      const line = content.slice(0, idx).split('\n').length
      const rel = relative(root, fullPath).split(sep).join('/')
      if (rel && !rel.startsWith('..')) matches.push({ file: rel, line, column: null })
    }
  }
  return { matches, protectedOnly: matches.length === 0 && protectedMatches > 0 }
}

export async function buildFastApplyPrompt(repoRoot, edits, { protectedDirs = [] } = {}) {
  const hintedFiles = new Set()
  const sections = []
  const protectedEdits = []
  for (const edit of edits) {
    const loc = parseSourceLocation(edit.sourceLocation ?? edit.target?.sourceLocation)
    let hints = []
    if (loc) {
      if (isProtectedPath(repoRoot, loc.file, protectedDirs)) {
        protectedEdits.push({ id: edit.id, reason: 'protected-root' })
        continue
      }
      hints = [loc]
    } else {
      const found = await findTextEditHints(repoRoot, edit, { protectedDirs })
      if (found.protectedOnly) {
        protectedEdits.push({ id: edit.id, reason: 'shared-ui-primitive' })
        continue
      }
      hints = found.matches
    }
    if (edit.pendingColor?.source) hintedFiles.add(edit.pendingColor.source)
    const snippets = []
    for (const hint of hints) {
      const snippet = await readCodeSnippet(repoRoot, hint)
      if (snippet) {
        hintedFiles.add(snippet.file)
        snippets.push({ hint, snippet })
      }
    }
    const desc = [
      `- Edit ID: ${edit.id}`,
      `  Route: ${edit.route}`,
      `  Property: ${edit.property}`,
      `  Change: ${edit.before} -> ${edit.effectSourceValue ?? edit.requested}`,
      edit.effectsSource ? `  Effects operation ${edit.group ?? edit.id}: verify the authored declaration is absent or a supported literal. Preserve variable-backed shadows, rings, and filter chains. If the group has two entries, apply both declarations together or skip the group.` : null,
      edit.component?.name ? `  Component: ${edit.component.name}${edit.component.prop ? ' (prop: ' + edit.component.prop + ')' : ''}` : null,
      edit.pendingColor ? `  New color definition: declare ${edit.pendingColor.name} = ${edit.pendingColor.value} in ${edit.pendingColor.source} and bind this property to it. Skip if either change cannot be made.` : null,
      edit.colorToken ? `  Color token: ${edit.colorToken.name} (${edit.colorToken.source})` : null,
      edit.spacingToken ? `  Spacing token: ${edit.spacingToken.name} (${edit.spacingToken.source})` : null,
      edit.target?.tag ? `  Element: <${edit.target.tag}>${edit.target.id ? '#' + edit.target.id : ''}${edit.target.slot ? ' slot=' + edit.target.slot : ''}` : null,
      ...snippets.map(({ hint }) => `  Exact source hint: ${hint.file}:${hint.line}${hint.column !== null ? ':' + hint.column : ''}`),
    ].filter(Boolean).join('\n')
    const codeBlocks = snippets.map(({ snippet }) =>
      `  Code (${snippet.file} lines ${snippet.start}-${snippet.end}):\n\`\`\`\n${snippet.snippet}\n\`\`\``)
    sections.push(codeBlocks.length ? `${desc}\n${codeBlocks.join('\n')}` : desc)
  }

  const prompt = [
    'Apply these UI edits directly to the repository source files as fast and cleanly as possible.',
    'Rules:',
    '1. Use the exact source hints and snippets below to edit on Turn 1 without broad repo searching.',
    '2. Edit ONLY the JSX classes, style props, component props, JSX text content, or CSS declarations needed for the requested changes.',
    '3. NEVER modify React hooks, component export signatures, or root config files so React Fast Refresh preserves live app state.',
    '4. Match the project’s existing styling conventions (Tailwind classes, CSS variables, etc.). Avoid inline style={{}} unless the file already uses it.',
    '5. Scope rule: if the source hint is inside a shared UI primitive (like components/ui/card.tsx or packages/ui/button.tsx), prefer applying the change at the specific page/feature call site (for example by passing a className or prop on that route) rather than changing every instance across the whole app, unless the user explicitly edited a shared template.',
    '6. If an edit’s requested change is ALREADY present in the source file, include its ID in appliedIds and provide alreadyPresent evidence for it: {"id":"...","file":"relative/path","line":1,"source":"exact source line showing the requested change"}. Only put an edit in skipped if its target is genuinely ambiguous or unsafe.',
    '7. End with a single JSON block: {"appliedIds":["..."],"skipped":[{"id":"...","reason":"..."}],"files":["relative/path"],"alreadyPresent":[]}',
    '',
    'Edits to apply:',
    ...sections,
  ].join('\n')

  return { prompt, hintedFiles: [...hintedFiles], protectedEdits }
}
