import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export async function makeWorkspace(files) {
  const dir = await mkdtemp(join(tmpdir(), 'inspector-prop-apply-'))
  const repoRoot = join(dir, 'repo')
  const stateDir = join(dir, 'state')
  await mkdir(repoRoot, { recursive: true })
  await mkdir(stateDir, { recursive: true })
  for (const [rel, content] of Object.entries({
    'src/components/ui/button.tsx': `export function Button({ variant, size }: {
      variant?: 'default' | 'outline' | 'destructive' | 'ghost', size?: 'default' | 'sm' | 'lg' | 'icon'
    }) { return <button data-variant={variant} data-size={size}/> }`, ...files,
  })) {
    const abs = join(repoRoot, rel)
    await mkdir(dirname(abs), { recursive: true })
    await writeFile(abs, content, 'utf8')
  }
  return {
    dir,
    repoRoot,
    stateDir,
    bindingId: 'test-binding',
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

export function locateLineCol(code, snippet, columnBase = 1) {
  const idx = code.indexOf(snippet)
  assert.notEqual(idx, -1, `Snippet not found: ${snippet}`)
  const before = code.slice(0, idx)
  const lines = before.split('\n')
  const line = lines.length
  const col0 = lines[lines.length - 1].length
  return { line, column: columnBase === 1 ? col0 + 1 : col0, columnBase }
}
