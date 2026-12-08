import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildComponentMatrixSpec, buildVariantCases } from '../scripts/flow/component-matrix.mjs'

test('buildVariantCases uses full Cartesian product for small spaces and axis sweep for large spaces', () => {
  const small = buildVariantCases({
    defaults: { tone: 'neutral', size: 'md' },
    options: { tone: ['neutral', 'accent'], size: ['sm', 'md', 'lg'] },
  })
  assert.equal(small.length, 6)

  const large = buildVariantCases({
    defaults: { variant: 'default', size: 'default' },
    options: {
      variant: Array.from({ length: 15 }, (_, i) => 'v' + i),
      size: Array.from({ length: 19 }, (_, i) => 's' + i),
    },
  }, 40)
  assert.ok(large.length <= 40, 'bounded specimen count')
  for (let i = 0; i < 15; i++) assert.ok(large.some(c => c.props.variant === 'v' + i), 'variant v' + i + ' covered')
  for (let i = 0; i < 19; i++) assert.ok(large.some(c => c.props.size === 's' + i), 'size s' + i + ' covered')
})

test('buildComponentMatrixSpec groups official UI primitives and includes official stylesheets', async t => {
  const root = await mkdtemp(join(tmpdir(), 'matrix-spec-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'src/components/ui'), { recursive: true })
  await mkdir(join(root, 'src/features'), { recursive: true })
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'demo-app', dependencies: { 'react-dom': '19.0.0' } }))
  await writeFile(join(root, 'components.json'), JSON.stringify({ tailwind: { css: 'src/index.css' }, aliases: { ui: './src/components/ui' } }))
  await writeFile(join(root, 'src/index.css'), ':root { --primary: #112233; }\n')
  await writeFile(join(root, 'src/components/ui/button.tsx'), `
    export function Button({ tone = 'solid', children }: { tone?: 'solid' | 'ghost', children?: React.ReactNode }) {
      return <button data-slot="button" className={tone}>{children}</button>
    }
  `)
  await writeFile(join(root, 'src/features/page.tsx'), `
    export function Page({ mode }: { mode: 'a' | 'b' }) { return <main>{mode}</main> }
  `)
  const spec = await buildComponentMatrixSpec(root)
  assert.deepEqual(spec.styleSheets, ['src/index.css'])
  assert.equal(spec.groups.length, 1)
  assert.equal(spec.groups[0].id, 'button')
  assert.equal(spec.groups[0].components[0].cases.length, 2)
})
