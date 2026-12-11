import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { applyComponentPropEdit, inspectComponentCallSite } from '../source-prop-apply.mjs'
import { makeWorkspace, locateLineCol } from './support/source-prop-fixture.mjs'
import { listSnapshots } from '../source-snapshots.mjs'

test('rejects spreads, dynamic expressions, duplicates, tag mismatch, stale hash, stale value, and invalid options with zero disk writes', async () => {
  const edgeCode = `import React from 'react'
import { Button } from '../components/ui/button'

export function EdgePage({ flag }: { flag: boolean }) {
  const extra = { size: 'sm' as const }
  return (
    <div>
      <Button data-testid="spread" {...extra}>Spread</Button>
      <Button data-testid="dyn-ternary" size={flag ? 'lg' : 'sm'}>Dyn</Button>
      <Button data-testid="dyn-tpl" size={\`sm\`}>Tpl</Button>
      <Button data-testid="dyn-bool" size>Bool</Button>
      <Button data-testid="dup" size="sm" size="lg">Dup</Button>
      <Button data-testid="ok" variant="outline">Ok</Button>
    </div>
  )
}
`
  const ws = await makeWorkspace({ 'src/pages/EdgePage.tsx': edgeCode })
  try {
    const file = 'src/pages/EdgePage.tsx'
    const opts = { stateDir: ws.stateDir, bindingId: ws.bindingId }

    const cases = [
      ['unsupported-prop', { ...locateLineCol(edgeCode, '<Button data-testid="ok"'), prop: 'className', authored: 'present', before: 'a', requested: 'b' }],
      ['invalid-prop-option', { ...locateLineCol(edgeCode, '<Button data-testid="ok"'), prop: 'variant', authored: 'present', before: 'outline', requested: 'bad\nvalue' }],
      ['invalid-prop-option', { ...locateLineCol(edgeCode, '<Button data-testid="ok"'), prop: 'variant', authored: 'present', before: 'outline', requested: 'a'.repeat(65) }],
      ['invalid-prop-option', { ...locateLineCol(edgeCode, '<Button data-testid="ok"'), prop: 'variant', authored: 'present', before: 'outline', requested: 'danger', validOptions: ['default', 'outline'] }],
      ['stale-file-version', { ...locateLineCol(edgeCode, '<Button data-testid="ok"'), prop: 'variant', authored: 'present', before: 'outline', requested: 'ghost', fileSha256: 'deadbeef' }],
      ['component-tag-mismatch', { ...locateLineCol(edgeCode, '<Button data-testid="ok"'), componentName: 'Link', prop: 'variant', authored: 'present', before: 'outline', requested: 'ghost' }],
      ['uses-spread-props', { ...locateLineCol(edgeCode, '<Button data-testid="spread"'), prop: 'variant', authored: 'omitted', requested: 'ghost' }],
      ['dynamic-prop-expression', { ...locateLineCol(edgeCode, '<Button data-testid="dyn-ternary"'), prop: 'size', authored: 'present', before: 'sm', requested: 'lg' }],
      ['dynamic-prop-expression', { ...locateLineCol(edgeCode, '<Button data-testid="dyn-tpl"'), prop: 'size', authored: 'present', before: 'sm', requested: 'lg' }],
      ['dynamic-prop-expression', { ...locateLineCol(edgeCode, '<Button data-testid="dyn-bool"'), prop: 'size', authored: 'present', before: 'true', requested: 'lg' }],
      ['duplicate-prop-attribute', { ...locateLineCol(edgeCode, '<Button data-testid="dup"'), prop: 'size', authored: 'present', before: 'sm', requested: 'lg' }],
      ['stale-prop-value', { ...locateLineCol(edgeCode, '<Button data-testid="ok"'), prop: 'variant', authored: 'present', before: 'ghost', requested: 'default' }],
      ['prop-already-present', { ...locateLineCol(edgeCode, '<Button data-testid="ok"'), prop: 'variant', authored: 'omitted', requested: 'default' }],
      ['prop-not-found', { ...locateLineCol(edgeCode, '<Button data-testid="ok"'), prop: 'size', authored: 'present', before: 'sm', requested: 'lg' }],
    ]

    for (const [expectedReason, req] of cases) {
      const res = await applyComponentPropEdit(ws.repoRoot, { file, componentName: 'Button', ...req }, opts)
      assert.equal(res.ok, false, `Expected failure for ${expectedReason}`)
      assert.equal(res.applied, false)
      assert.equal(res.reason, expectedReason)
    }

    // Also test allowedOptions passed via options parameter.
    const optRes = await applyComponentPropEdit(
      ws.repoRoot,
      { file, ...locateLineCol(edgeCode, '<Button data-testid="ok"'), componentName: 'Button', prop: 'variant', authored: 'present', before: 'outline', requested: 'ghost' },
      { ...opts, allowedOptions: { variant: ['default', 'outline'] } },
    )
    assert.deepEqual(optRes, { ok: false, reason: 'invalid-prop-option', applied: false })

    // File must remain byte-identical and zero snapshots written.
    assert.equal(await readFile(join(ws.repoRoot, file), 'utf8'), edgeCode)
    assert.deepEqual(await listSnapshots(ws.stateDir, ws.bindingId), [])
  } finally {
    await ws.cleanup()
  }
})

test('rejects non-Fast-Refresh-safe files (mixed exports, hooks, createRoot, ReactDOM.render) and protected UI roots', async () => {
  const mixedCode = `import React from 'react'
import { Button } from '../components/ui/button'
export const SOME_CONST = 42
export function MixedExportPage() {
  return <Button variant="outline">Mixed</Button>
}
`
  const hookCode = `import React from 'react'
export function useCounter() { return 1 }
export function HookPage() {
  return <Button variant="outline">Hook</Button>
}
`
  const entryCode = `import React from 'react'
import { createRoot } from 'react-dom/client'
createRoot(document.getElementById('root')!).render(<Button variant="outline">Root</Button>)
`
  const legacyEntryCode = `import React from 'react'
import ReactDOM from 'react-dom'
ReactDOM.render(<Button variant="outline">Legacy</Button>, document.getElementById('root'))
`
  const uiButtonCode = `import React from 'react'
export function ButtonDemo() {
  return <Button variant="outline">Shared</Button>
}
`
  const ws = await makeWorkspace({
    'src/pages/MixedExportPage.tsx': mixedCode,
    'src/pages/HookPage.tsx': hookCode,
    'src/index.tsx': entryCode,
    'src/legacy.tsx': legacyEntryCode,
    'src/components/ui/button.tsx': uiButtonCode,
    'packages/ui/button.tsx': uiButtonCode,
    'lib/ui-components/Button.tsx': uiButtonCode,
    'src/components-common/Button.tsx': uiButtonCode,
    'src/design-system/Button.tsx': uiButtonCode,
  })

  try {
    const opts = { stateDir: ws.stateDir, bindingId: ws.bindingId, protectedDirs: ['src/design-system'] }

    for (const [file, code] of [
      ['src/pages/MixedExportPage.tsx', mixedCode],
      ['src/pages/HookPage.tsx', hookCode],
      ['src/index.tsx', entryCode],
      ['src/legacy.tsx', legacyEntryCode],
    ]) {
      const res = await applyComponentPropEdit(ws.repoRoot, {
        file, ...locateLineCol(code, '<Button variant="outline"'), componentName: 'Button',
        prop: 'variant', authored: 'present', before: 'outline', requested: 'ghost',
      }, opts)
      assert.deepEqual(res, { ok: false, reason: 'not-fast-refresh-safe', applied: false }, `Failed for ${file}`)
    }

    for (const file of [
      'src/components/ui/button.tsx',
      'packages/ui/button.tsx',
      'lib/ui-components/Button.tsx',
      'src/components-common/Button.tsx',
      'src/design-system/Button.tsx',
    ]) {
      const res = await applyComponentPropEdit(ws.repoRoot, {
        file, ...locateLineCol(uiButtonCode, '<Button variant="outline"'), componentName: 'Button',
        prop: 'variant', authored: 'present', before: 'outline', requested: 'ghost',
      }, opts)
      assert.deepEqual(res, { ok: false, reason: 'protected-ui-root', applied: false }, `Failed for ${file}`)
    }

    // Path traversal & absolute paths must be rejected.
    const escapeRes = await applyComponentPropEdit(ws.repoRoot, {
      file: '../outside.tsx', line: 1, column: 1, componentName: 'Button',
      prop: 'variant', authored: 'present', before: 'outline', requested: 'ghost',
    }, opts)
    assert.deepEqual(escapeRes, { ok: false, reason: 'path-escapes-repo', applied: false })

    const absRes = await applyComponentPropEdit(ws.repoRoot, {
      file: '/etc/passwd', line: 1, column: 1, componentName: 'Button',
      prop: 'variant', authored: 'present', before: 'outline', requested: 'ghost',
    }, opts)
    assert.deepEqual(absRes, { ok: false, reason: 'invalid-file-path', applied: false })

    assert.deepEqual(await listSnapshots(ws.stateDir, ws.bindingId), [])
  } finally {
    await ws.cleanup()
  }
})

test('requires a unique local value binding through aliases and explicit exports', async t => {
  const file = 'src/pages/Page.tsx'
  const ws = await makeWorkspace({
    [file]: '',
    'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
    'src/components/badge.tsx': "export default function Badge({ tone }: { tone?: 'info' | 'danger' }) { return <i className={tone}/> }",
    'src/components/index.ts': "export { default as Status } from './badge'",
    'src/components/barrel.ts': "export * from './index'",
    'src/components/types.ts': "export type { default as Status } from './badge'",
    'src/components/ambiguous.tsx': "export { default as Status } from './badge'",
    'src/components/ambiguous.ts': "export { default as Status } from './badge'",
  })
  t.after(ws.cleanup)
  const path = join(ws.repoRoot, file)
  for (const [imports, tag, params, prefix, valid] of [
    ["import { Status as Badge } from '@/components/index'", 'Badge', '', '', true],
    ["import Badge from '@/components/badge'", 'Badge', '', '', true],
    ["function Badge({tone}: {tone: 'info' | 'danger'}) { return <span className={tone}/> }", 'Badge', '', '', true],
    ["function Outer() { function Badge({tone}: {tone: 'info' | 'danger'}) { return <i className={tone}/> } return <Badge/> } const Badge = Other", 'Badge', '', '', false],
    ["import { Button } from '@mui/material'", 'Button', '', '', false],
    ["import Badge from '@mui/material/Badge'", 'Badge', '', '', false],
    ["import * as UI from '@/components/index'", 'UI.Status', '', '', false],
    ["import { Status } from '@/components/barrel'", 'Status', '', '', false],
    ["import { Status } from '@/components/types'", 'Status', '', '', false],
    ["import { Status } from '@/components/ambiguous'", 'Status', '', '', false],
    ["import Badge from '@/components/badge'", 'Badge', '{Badge}', '', false],
    ["import Badge from '@/components/badge'", 'Badge', 'props', 'const { Badge } = props;', false],
  ]) {
    const prop = tag === 'Button' ? 'variant' : 'tone'
    const code = imports + '\nexport function Page(' + params + ') { ' + prefix + ' return <' + tag + ' /> }'
    await writeFile(path, code)
    const req = { file, ...locateLineCol(code, '<' + tag + ' />'), componentName: tag, prop, authored: 'omitted', requested: prop === 'variant' ? 'ghost' : 'danger' }
    const site = await inspectComponentCallSite(ws.repoRoot, req)
    assert.equal(site.ok, valid, code)
    const res = await applyComponentPropEdit(ws.repoRoot, req, ws)
    assert.equal(res.ok, valid, JSON.stringify({ code, res }))
    if (valid) assert.equal(site.props[prop].defaultValue, undefined)
    else assert.equal(res.reason, 'unverified-component-options')
    assert.equal(await readFile(path, 'utf8'), valid ? code.replace(' />', ' ' + prop + '="' + req.requested + '" />') : code)
  }
})

test('rejects denied props, numeric options, duplicate and non-literal booleans', async t => {
  const file = 'Page.tsx'
  const ws = await makeWorkspace({ [file]: '' })
  t.after(ws.cleanup)
  const options = { pill: [true, false], level: [1, 2] }
  const names = ['type', 'href', 'open', 'loading', 'disabled', 'asChild', 'aria-hidden', 'data-tone', 'onClick']
  for (const name of names) options[name] = [true, false]
  const catalogDefs = [{ name: 'Badge', source: file, options }]
  for (const [prop, attr, expected] of [
    ...names.map(name => [name, '', 'unsupported-prop']),
    ['level', '', 'unverified-component-options'],
    ['pill', ' pill="false"', 'dynamic-prop-expression'],
    ['pill', ' pill={condition}', 'dynamic-prop-expression'],
    ['pill', ' pill pill={false}', 'duplicate-prop-attribute'],
  ]) {
    const code = 'function Badge() { return <i/> }\nexport function Page() { return <Badge' + attr + '/> }'
    await writeFile(join(ws.repoRoot, file), code)
    const request = { file, ...locateLineCol(code, '<Badge'), componentName: 'Badge', prop,
      authored: attr ? 'present' : 'omitted', before: false, requested: true }
    const result = await applyComponentPropEdit(ws.repoRoot, request, { ...ws, catalogDefs })
    assert.equal(result.reason, expected, prop)
    assert.equal(await readFile(join(ws.repoRoot, file), 'utf8'), code)
  }
  assert.deepEqual(await listSnapshots(ws.stateDir, ws.bindingId), [])
})

test('free-text props refuse omitted, unsafe, stale and blocked edits with zero disk writes', async t => {
  const ws = await makeWorkspace({})
  t.after(ws.cleanup)
  const catalog = file => [{ name: 'Badge', source: file, options: { tone: ['a', 'b'] }, strings: ['label', 'type'] }]
  const page = attrs => 'function Badge() { return <i/> }\nexport function Page({ items, rest, name }) { return <Badge' + attrs + '/> }'
  const mapped = 'function Badge() { return <i/> }\nexport function Page({ items }) { return items.map(i => <Badge key={i} label="Old"/>) }'
  for (const [label, edit, expected, code = page(' tone="a" label="Old" caption="Old"'), file = 'Page.tsx'] of [
    ['omitted', { authored: 'omitted' }, 'prop-not-found', page('')],
    ['absent attribute', {}, 'prop-not-found', page('')],
    ['denied', { prop: 'type' }, 'unsupported-prop'],
    ['off-list dropdown', { prop: 'tone', before: 'a' }, 'invalid-prop-option'],
    ...['\n', '\r', ' ', ' ', '\u0007', '\ud800'].map(ch => [JSON.stringify(ch), { requested: 'a' + ch + 'b' }, 'invalid-prop-value']),
    ['501 characters', { requested: 'x'.repeat(501) }, 'invalid-prop-value'],
    ['multiline literal', { before: 'a\nb' }, 'prop-not-found', page(' label="a\nb"')],
    ['dynamic expression', {}, 'dynamic-prop-expression', page(' label={name}')],
    ['template literal', {}, 'dynamic-prop-expression', page(' label={`Old`}')],
    ['stale before', { before: 'Older' }, 'stale-prop-value'],
    ['stale hash', { fileSha256: 'stale' }, 'stale-file-version'],
    ['.map()', {}, 'inside-repeated-map', mapped],
    ['spread', {}, 'uses-spread-props', page(' {...rest} label="Old"')],
    ['protected root', {}, 'protected-ui-root', undefined, 'src/components/ui/Page.tsx'],
    ['not a text prop', { prop: 'caption' }, 'unverified-component-options'],
  ]) {
    await writeFile(join(ws.repoRoot, file), code)
    const request = { file, ...locateLineCol(code, '<Badge'), componentName: 'Badge', prop: 'label',
      authored: 'present', before: 'Old', requested: 'New', ...edit }
    const result = await applyComponentPropEdit(ws.repoRoot, request, { ...ws, catalogDefs: catalog(file) })
    assert.equal(result.reason, expected, label)
    assert.equal(await readFile(join(ws.repoRoot, file), 'utf8'), code, label)
  }
  assert.deepEqual(await listSnapshots(ws.stateDir, ws.bindingId), [])
  const multiline = page(' label="a\nb"')
  await writeFile(join(ws.repoRoot, 'Page.tsx'), multiline)
  const inspected = await inspectComponentCallSite(ws.repoRoot, { file: 'Page.tsx', ...locateLineCol(multiline, '<Badge'), componentName: 'Badge' },
    { catalogDefs: catalog('Page.tsx') })
  assert.equal(inspected.props.label, undefined, 'multiline literals are not offered')
})
