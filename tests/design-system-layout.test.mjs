import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { buildDesignSystemSheet } from '../scripts/flow/design-system-verdicts.mjs'
import { createComponentPreviews } from '../scripts/flow/design-system-previews.mjs'
import { scanTokens } from '../scripts/flow/token-inventory.mjs'

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'sheet-layout-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const [path, content] of Object.entries({ 'package.json': '{}', ...files })) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), content)
  }
  return { root, sheet: await buildDesignSystemSheet(root, root) }
}
const itemsOf = sheet => sheet.sections.flatMap(s => s.items)

test('MUI foundations retain authored ramps, unresolved evidence and mode-specific aliases and values', async t => {
  const { root, sheet } = await fixture(t, {
    'package.json': '{"dependencies":{"@mui/material":"^6"}}',
    'colors.ts': "export const brand = { 50: '#abc', 500: '#123' }",
    'theme.ts': `import { extendTheme } from '@mui/material/styles'; import { brand } from './colors'
      export const theme = extendTheme({colorSchemes:{
        light:{palette:{primary:{main:brand[50], contrastText:brand[50]}}},
        dark:{palette:{primary:{main:brand[500], contrastText:brand[50]}}}, contrast:true
      }}, dynamicOptions())`,
  })
  const { themes, ramps, unresolved } = scanTokens(root)
  assert.ok(themes.length && ramps.length && unresolved.length)
  assert.deepEqual(sheet.foundations, { themes, ramps, unresolved, modes: ['light', 'dark', 'contrast'] })
  const items = itemsOf(sheet), token = n => items.find(i => i.name === n)
  assert.deepEqual(token('brand.50').values, { default: '#abc' })
  assert.equal(token('brand.50').ramp, 'brand')
  assert.equal(token('brand.50').step, '50')
  assert.deepEqual(token('primary.main').values, { light: '#abc', dark: '#123' })
  assert.equal(token('primary.main').modes.dark.aliasOf, 'brand.500')
  assert.equal(token('primary.main').aliasOf, undefined)
  assert.equal(token('primary.contrastText').aliasOf, 'brand.50')
})

test('each primitive occurrence counts, including direct uses after the sample fills', async t => {
  const { sheet } = await fixture(t, {
    'src/components/ui/select.tsx': `import { Root, Portal } from '@radix-ui/react-select'
      export function Select() { return <Root /> }
      export function SelectContent() { return <Portal>
        <Root/>
        <Root/>
        <Root/>
      </Portal> }`,
    'src/pages/page.tsx': `import { Root } from '@radix-ui/react-select'
      import { Select, SelectContent } from '../components/ui/select'
      export const Page = () => <><Select/><SelectContent/><Root/><Root/></>`,
  })
  const items = itemsOf(sheet)
  const item = name => items.find(i => i.name === name)
  const counts = name => {
    const { directUses, wrappedUses, folded } = item(name)
    return [directUses, wrappedUses, folded]
  }
  assert.equal(item('Root').locations.length, 3)
  assert.ok(item('Root').locations.every(loc => loc.startsWith('src/components/ui/')))
  assert.deepEqual(counts('Root'), [2, 4, false])
  assert.deepEqual(counts('Portal'), [0, 1, true])
  const family = sheet.families.find(f => f.label === 'Select')
  assert.equal(family.category, 'Inputs & Forms')
  assert.deepEqual(item('Select').builtOn.map(ref => ref.itemId), [item('Root').id])
  assert.deepEqual(family.builtOn.map(ref => ref.itemId).sort(), [item('Portal').id, item('Root').id].sort())
})

test('families join canonical local definitions through barrels, count file unions and split icon libraries', async t => {
  const fixtureFiles = {
    'src/components/controls/select.tsx': `export const Select = () => <select/>
      export const SelectContent = () => <Portal/>
      export const SelectTrigger = ({ size }: {size: 'sm' | 'lg'}) => <button data-size={size}/>`,
    'src/components/index.ts': "export * from './controls/select'; export { Launch } from './layout/launch'",
    'src/components/layout/launch.tsx': 'export const Launch = () => <button/>',
    'src/components/other.tsx': 'export const Mystery = () => <div/>; export const Entry = () => <input/>',
  }
  for (let i = 0; i < 8; i++) fixtureFiles['pages/p' + i + '.tsx'] = `
    import { Select, SelectContent, SelectTrigger, Launch } from '../src/components'
    import { Select as Direct } from '../src/components/controls/select'
    import { Mystery, Entry } from '../src/components/other'
    import { Card, CardHeader, CardActions, CardContent, CardMedia, Cardboard, ThemeProvider } from '@mui/material'
    import { Search, Cross } from 'lucide-react'; import { Search as Other } from '@phosphor-icons/react'
    export const Page = () => <><Select/><Direct/><SelectTrigger/><SelectContent/><Launch/><Mystery/><Entry/><ThemeProvider/>
      ${i < 5 ? '<Card/><CardActions/><Search/>' : ''}${i > 2 ? '<CardContent/><CardMedia/><CardHeader/><Cross/>' : ''}<Cardboard/><Other/></>`
  const { root, sheet } = await fixture(t, fixtureFiles)
  const items = new Map(itemsOf(sheet).map(i => [i.id, i]))
  const family = id => sheet.families.find(f => f.id === id)
  const select = family('file:src/components/controls/select.tsx')
  assert.equal(items.get(select.primaryItemId).source, 'src/components/controls/select.tsx')
  assert.deepEqual(select.memberIds.map(id => items.get(id).name).sort(), ['Select', 'Select', 'SelectContent', 'SelectTrigger'])
  assert.deepEqual(select.axes, { size: ['sm', 'lg'] })
  assert.equal(select.category, 'Inputs & Forms')
  assert.deepEqual([select.files, select.uses, select.folderGroup], [8, 32, 'controls'])
  const card = family('@mui/material::Card')
  assert.deepEqual(card.memberIds.map(id => items.get(id).name), ['Card', 'CardActions', 'CardContent', 'CardHeader', 'CardMedia'])
  assert.deepEqual([card.uses, card.files], [25, 8])
  assert.equal(family('@mui/material::Cardboard').category, 'Uncategorized')
  assert.equal(family('@mui/material::ThemeProvider').isUtility, true)
  const { sheet: utilSheet } = await fixture(t, {
    'src/components/Box.tsx': 'export const Box = () => <div/>',
    'app.tsx': `import { Box as LocalBox } from './src/components/Box'
      import { Box, Grid, Stack, Slide } from '@mui/material'
      import { Outlet } from 'react-router-dom'
      export const App = () => <><LocalBox/><Box/><Grid/><Stack/><Slide/><Outlet/></>`,
  })
  const utilOf = id => utilSheet.families.find(f => f.id === id)?.isUtility
  assert.deepEqual(
    [utilOf('@mui/material::Box'), utilOf('@mui/material::Grid'), utilOf('@mui/material::Stack'), utilOf('@mui/material::Slide'), utilOf('react-router-dom::Outlet'), utilOf('file:src/components/Box.tsx')],
    [true, true, true, true, true, false],
  )
  const byLabel = name => sheet.families.find(f => f.label === name)
  assert.equal(byLabel('Mystery').category, 'Uncategorized')
  assert.equal(byLabel('Entry').category, 'Inputs & Forms')
  assert.equal(byLabel('Entry').folderGroup, 'Shared')
  assert.equal(byLabel('Launch').category, 'Navigation & Layout')
  assert.equal(byLabel('Launch').folderGroup, 'layout')
  assert.deepEqual(sheet.iconLibraries.map(l => [l.label, l.uses, l.files]), [['@phosphor-icons/react', 8, 8], ['lucide-react', 10, 8]])
  for (const lib of sheet.iconLibraries) assert.ok(lib.itemIds.every(id => items.get(id).sourceGroup === 'Icons'))
  assert.deepEqual((await buildDesignSystemSheet(root, root)).families, sheet.families)
})

test('Storybook resolves paths before names, skips ambiguous stories and retains twelve distinct variants', async t => {
  const { sheet } = await fixture(t, {
    'src/components/layout/button.tsx': 'export const Button = () => <button/>',
    'src/features/button.tsx': 'export const Button = () => <button/>',
    'app.tsx': `import { Button } from './src/components/layout/button'; import { Button as Feature } from './src/features/button'
      import Mui from '@mui/material/Button'; export const App = () => <><Button/><Feature/><Mui/></>`,
  })
  const story = (id, importPath, extra) => ({ id, name: id, importPath, title: 'Feedback & Display/Button', type: 'story', ...extra })
  const suite = Array.from({ length: 15 }, (_, n) => story('local-' + n, './src/components/layout/button.stories.tsx'))
  const entries = [suite[0], ...suite, story('ambiguous', './stories/button.stories.tsx'),
    story('package', './stories/examples.stories.tsx', { componentPath: '@mui/material/Button' })]
  const host = createServer((req, res) => res.end(JSON.stringify({ v: 5, entries: { ...entries } })))
  host.listen(0, '127.0.0.1')
  await once(host, 'listening')
  t.after(() => new Promise(done => host.close(done)))
  await createComponentPreviews({ storybookUrl: 'http://127.0.0.1:' + host.address().port })(sheet)
  const item = source => itemsOf(sheet).find(i => i.source === source)
  const local = item('src/components/layout/button.tsx')
  assert.deepEqual(local.preview.frames.map(f => f.label), suite.slice(0, 12).map(s => s.id))
  assert.equal(sheet.families.find(f => f.primaryItemId === local.id).category, 'Feedback & Display')
  assert.equal(item('src/features/button.tsx').preview, undefined)
  assert.deepEqual(item('@mui/material').preview.frames.map(f => f.label), ['package'])
})
