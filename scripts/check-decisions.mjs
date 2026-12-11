// Fails when a decision record in docs/decisions/ names a file or test that no longer exists, or when a
// guarded code site lost its pointer to the record. Keeps the anti-regression notes honest as code moves.
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const project = fileURLToPath(new URL('../', import.meta.url))
const directory = join(project, 'docs/decisions')
const required = ['**Decision.**', '**Incident.**', '**What breaks if reversed.**', '**Files**', '**Guarding tests**']
const problems = []
const records = (await readdir(directory)).filter(name => name.endsWith('.md'))
for (const name of records) {
  const text = await readFile(join(directory, name), 'utf8')
  const slug = 'docs/decisions/' + name
  if (text.trimEnd().split('\n').length > 25) problems.push(slug + ' is longer than 25 lines')
  for (const heading of required) if (!text.includes(heading)) problems.push(slug + ' is missing ' + heading)
  const listed = [...text.matchAll(/^- `([^`]+)`$/gm)].map(match => match[1])
  if (!listed.some(path => path.startsWith('tests/'))) problems.push(slug + ' names no guarding test')
  let pointed = false
  for (const path of listed) {
    if (!existsSync(join(project, path))) { problems.push(slug + ' names missing file ' + path); continue }
    if (!path.startsWith('tests/') && (await readFile(join(project, path), 'utf8')).includes('Guardrail: see ' + slug)) pointed = true
  }
  if (!pointed) problems.push(slug + ': no listed file has a "Guardrail: see ' + slug + '" comment')
}
if (problems.length) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log('Verified ' + records.length + ' decision records')
