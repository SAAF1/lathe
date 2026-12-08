import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

export async function tailwindFixture(dir) {
  await writeFile(join(dir, 'package.json'), JSON.stringify({ devDependencies: { tailwindcss: '^4.0.0' } }))
  await writeFile(join(dir, 'app.css'), '@import "tailwindcss";')
}

export async function sourceFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'li-source-result-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateDir = join(dir, 'state')
  const file = join(dir, 'Card.tsx')
  const original = 'export const Card = () => <div className="p-4">Hello</div>'
  await tailwindFixture(dir)
  await writeFile(file, original)
  return { dir, stateDir, file, original, binding: { id: 'binding', source: dir } }
}
