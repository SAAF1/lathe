import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { scanComponentUsage } from '../scripts/flow/component-usage.mjs'

test('usage inventory preserves component origins, reuse, variants and raw-control evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'component-usage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  async function save(file, code) {
    const path = join(root, file)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, code)
  }
  const a = 'apps/site/src/home/page.tsx', b = 'apps/site/src/settings/page.jsx'
  const ui = 'packages/ui/controls/index.tsx'
  await save('tsconfig.base.json', '{ "compilerOptions": { "paths": { "@ui/*": ["missing/*", "packages/ui/*"], }, }, }')
  await save('apps/site/tsconfig.json', '{ /* package config */ "extends": "../../tsconfig.base" }')
  await save(ui, 'export const Chip = () => <button />')
  await save(a, `import { Chip as Label } from '@ui/controls'
import MuiButton from '@mui/material/Button'
import { Button } from '@acme/ui/button'
import { Search } from 'lucide-react'
import * as Dialog from '@acme/dialog'
export const Page = ({active}) => <>
  <Label size="sm" disabled /><Label size={'sm'} disabled={false} /><Label size={active} />
  <MuiButton /><Button /><Button /><Dialog.Root /><Search />
  <button /><input /><select /><table /><span role={'button'} /><div onClick={active} />
  <div role={active} /><span />
</>
export const Shadow = ({ Button }) => <Button />`)
  await save(b, `import { Chip } from '../../../../packages/ui/controls'
import { Button } from '@mui/material'
import { Search } from 'lucide-react'
export const Page = () => <><Chip /><Button /><Search /><button /></>`)
  for (const file of ['node_modules/fake/x.jsx', 'dist/x.tsx', 'build/x.jsx', '.next/x.tsx',
    '.git/x.tsx', 'coverage/x.tsx', 'ui.test.tsx', 'ui.spec.jsx', 'ui.stories.tsx']) await save(file, '<table />')
  const scan = scanComponentUsage(root, { top: 1 })
  assert.equal(scan.scannedFiles, 3)
  assert.deepEqual(scan.diagnostics, [])
  assert.equal(scan.unattributedUses, 1)
  const [chip] = scan.topReusable
  assert.equal(scan.topReusable.length, 1)
  assert.deepEqual([chip.name, chip.source, chip.sourceGroup, chip.uses, chip.files, chip.folders],
    ['Chip', ui, 'packages/ui/controls', 4, 2, 2])
  assert.deepEqual({ ...chip.variants.size }, { sm: 2 })
  assert.deepEqual({ ...chip.variants.disabled }, { true: 1, false: 1 })
  assert.deepEqual(chip.locations, [a + ':7', b + ':4'])
  assert.deepEqual(scan.duplicateNames, [{ name: 'Button', sources: ['@acme/ui', '@mui/material'] }])
  assert.deepEqual(scan.iconSummary, [{ name: 'lucide-react', components: 1, uses: 2 }])
  assert.equal(scan.featureSpecific, 2)
  assert.deepEqual(scan.sources.find(row => row.name === '@acme/ui'), { name: '@acme/ui', components: 1, uses: 2 })
  assert.deepEqual(scan.components.filter(row => row.name === 'Button').map(r => [r.source, r.uses, r.files]),
    [['@mui/material', 2, 2], ['@acme/ui', 2, 1]])
  assert.equal(scan.components.find(row => row.name === 'Dialog.Root').source, '@acme/dialog')
  const full = scanComponentUsage(root)
  assert.deepEqual(full.topReusable.map(r => r.name), ['Chip', 'Button'])
  const button = full.handBuilt.find(r => r.name === 'button')
  assert.deepEqual([button.kind, button.uses, button.files, button.locations], ['native', 2, 2, [a + ':9', b + ':4']])
  assert.deepEqual(Object.fromEntries(full.handBuilt.map(r => [r.name, [r.kind, r.uses]])), {
    button: ['native', 2], input: ['native', 1], select: ['native', 1], table: ['native', 1],
    div: ['clickable', 1], span: ['clickable', 1],
  })
})
