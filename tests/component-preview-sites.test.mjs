import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from '@babel/parser'
import { componentPreviewSites } from '../scripts/flow/component-preview-sites.mjs'

test('an Inspector build binds imported slot contracts to the rendered component and tracks type changes', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'preview-contract-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const types = join(root, 'props.ts')
  await writeFile(types, "export type TileProps = { tone: 'quiet' | 'loud', children: React.ReactNode }")
  const plugin = componentPreviewSites(root)
  const watched = new Set()
  const code = `import React from 'react'
    import type { TileProps } from './props'
    const Tile = React.memo(({tone = 'quiet', children}: TileProps) => (
      <section className={tone}>{children}</section>
    ))
    function PlainRow() { return <div data-slot="row" /> }`
  const compile = () => plugin.transform.call({ addWatchFile: path => watched.add(path) }, code, join(root, 'Tile.tsx')).code
  const first = compile()
  assert.doesNotThrow(() => parse(first, { sourceType: 'module', plugins: ['jsx','typescript'] }))
  assert.deepEqual([...watched], [types])
  assert.equal(first.split('data-inspector-instance').length - 1, 1)
  assert.match(first, /"tone":\["quiet","loud"\]/)
  assert.match(first, /const \{tone = 'quiet', children\} = __liPreview\.props/)
  await writeFile(types, "export type TileProps = { tone: 'quiet' | 'saturated', children: React.ReactNode }")
  assert.match(compile(), /"tone":\["quiet","saturated"\]/)
})

test('an Inspector build instruments useRender component prop objects', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'preview-userender-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const plugin = componentPreviewSites(root)
  const code = `
    import { mergeProps } from '@base-ui/react/merge-props'
    import { useRender } from '@base-ui/react/use-render'
    import { cva } from 'class-variance-authority'
    const recipe = cva('', { variants: { size: { sm: '', lg: '' } }, defaultVariants: { size: 'sm' } })
    export function Action({ size, render, ...props }: { size?: 'sm' | 'lg', render?: any }) {
      const defaultProps = { className: recipe({ size }), 'data-slot': 'action' }
      return useRender({ defaultTagName: 'button', props: mergeProps(defaultProps, props), render })
    }
  `
  const transformed = plugin.transform.call({ addWatchFile() {} }, code, join(root, 'Action.tsx')).code
  assert.doesNotThrow(() => parse(transformed, { sourceType: 'module', plugins: ['jsx', 'typescript'] }))
  assert.match(transformed, /"data-inspector-source": __liPreview\.source/)
  assert.match(transformed, /"data-inspector-instance": __liPreview\.id/)
})
