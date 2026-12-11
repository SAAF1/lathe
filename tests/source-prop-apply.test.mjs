import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { applyComponentPropEdit, inspectComponentCallSite } from '../source-prop-apply.mjs'
import { makeWorkspace, locateLineCol } from './support/source-prop-fixture.mjs'
import { createHash } from 'node:crypto'
import { listSnapshots, popAndRestoreSnapshot } from '../source-snapshots.mjs'

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex')

const PORTAL_TSX = `import React, { useState } from 'react'
import { Button } from '../components/ui/button'

export type PortalProps = { title?: string }

export function PortalPage({ title = 'Portal' }: PortalProps) {
  const [toggle, setToggle] = useState(false)
  const extraProps = { variant: 'ghost' as const }
  return (
    <main>
      <h1>{title}</h1>
      <Button data-testid="signout-btn" variant="outline" size="sm">Sign out</Button>
      <Button data-testid="save-btn">Save</Button>
      <Button data-testid="neighbor-btn" variant="default">Cancel</Button>
      <Button data-testid="dynamic-btn" size={toggle ? 'lg' : 'sm'}>Submit</Button>
      <Button data-testid="spread-btn" {...extraProps}>More</Button>
      <Button data-testid="bare-btn" />
      <Button>Bare</Button>
    </main>
  )
}
`

test('edits existing explicit literal prop, leaves siblings untouched, and supports Snapshot Undo', async () => {
  const ws = await makeWorkspace({ 'src/pages/PortalPage.tsx': PORTAL_TSX })
  try {
    const loc = locateLineCol(PORTAL_TSX, '<Button data-testid="signout-btn"', 1)
    const res = await applyComponentPropEdit(
      ws.repoRoot,
      {
        file: 'src/pages/PortalPage.tsx',
        ...loc,
        componentName: 'Button',
        prop: 'variant',
        authored: 'present',
        before: 'outline',
        requested: 'destructive',
        fileSha256: sha256(PORTAL_TSX),
        validOptions: ['default', 'outline', 'destructive', 'ghost'],
      },
      { stateDir: ws.stateDir, bindingId: ws.bindingId },
    )

    assert.equal(res.ok, true)
    assert.equal(res.applied, true)
    assert.equal(res.file, 'src/pages/PortalPage.tsx')
    assert.equal(res.authored, 'present')
    assert.equal(res.value, 'destructive')
    assert.ok(res.snapshotId)

    const updated = await readFile(join(ws.repoRoot, 'src/pages/PortalPage.tsx'), 'utf8')
    assert.equal(res.fileSha256, sha256(updated))
    assert.ok(updated.includes('<Button data-testid="signout-btn" variant="destructive" size="sm">Sign out</Button>'))
    assert.ok(updated.includes('<Button data-testid="save-btn">Save</Button>'))
    assert.ok(updated.includes('<Button data-testid="neighbor-btn" variant="default">Cancel</Button>'))

    const undone = await popAndRestoreSnapshot(ws.stateDir, ws.bindingId, ws.repoRoot, res.snapshotId)
    assert.deepEqual(undone.restoredFiles, ['src/pages/PortalPage.tsx'])
    assert.equal(await readFile(join(ws.repoRoot, 'src/pages/PortalPage.tsx'), 'utf8'), PORTAL_TSX)
  } finally {
    await ws.cleanup()
  }
})

test('omitted default insert adds attribute cleanly and Snapshot Undo removes it completely', async () => {
  const ws = await makeWorkspace({ 'src/pages/PortalPage.tsx': PORTAL_TSX })
  try {
    const loc = locateLineCol(PORTAL_TSX, '<Button data-testid="save-btn">', 1)
    const res = await applyComponentPropEdit(
      ws.repoRoot,
      {
        file: 'src/pages/PortalPage.tsx',
        ...loc,
        componentName: 'Button',
        prop: 'variant',
        authored: 'omitted',
        requested: 'destructive',
      },
      { stateDir: ws.stateDir, bindingId: ws.bindingId },
    )

    assert.equal(res.ok, true)
    const updated = await readFile(join(ws.repoRoot, 'src/pages/PortalPage.tsx'), 'utf8')
    assert.ok(updated.includes('<Button data-testid="save-btn" variant="destructive">Save</Button>'))

    await popAndRestoreSnapshot(ws.stateDir, ws.bindingId, ws.repoRoot, res.snapshotId)
    const restored = await readFile(join(ws.repoRoot, 'src/pages/PortalPage.tsx'), 'utf8')
    assert.equal(restored, PORTAL_TSX)
  } finally {
    await ws.cleanup()
  }
})

test('intervening conflicting manual edit blocks Snapshot Undo and preserves human edit', async () => {
  const ws = await makeWorkspace({ 'src/pages/PortalPage.tsx': PORTAL_TSX })
  try {
    const loc = locateLineCol(PORTAL_TSX, '<Button data-testid="save-btn">', 1)
    const res = await applyComponentPropEdit(
      ws.repoRoot,
      {
        file: 'src/pages/PortalPage.tsx',
        ...loc,
        componentName: 'Button',
        prop: 'size',
        authored: 'omitted',
        requested: 'lg',
      },
      { stateDir: ws.stateDir, bindingId: ws.bindingId },
    )
    assert.equal(res.ok, true)

    const filePath = join(ws.repoRoot, 'src/pages/PortalPage.tsx')
    const afterEdit = await readFile(filePath, 'utf8')
    const humanEdit = afterEdit.replace(
      '<Button data-testid="save-btn" size="lg">Save</Button>',
      '<Button data-testid="save-btn" size="lg" variant="ghost">Save changes</Button>',
    )
    await writeFile(filePath, humanEdit, 'utf8')

    await assert.rejects(
      popAndRestoreSnapshot(ws.stateDir, ws.bindingId, ws.repoRoot, res.snapshotId),
      /Cannot safely undo/,
    )
    assert.equal(await readFile(filePath, 'utf8'), humanEdit)
  } finally {
    await ws.cleanup()
  }
})

test('preserves single quotes, self-closing tags, bare elements, JSX expression string literals, and multiline comments', async () => {
  const code = `import React from 'react'
import { Button } from '../components/ui/button'

export function FormattingPage() {
  return (
    <div>
      <Button data-testid='single-edit' variant='outline'>Edit</Button>
      <Button data-testid='single-omitted'>Add</Button>
      <Button data-testid="expr-lit" variant={'outline'}>Expr</Button>
      <Button />
      <Button>Bare</Button>
      <Button
        data-testid="multi-btn" // keep testid
      >
        Multi
      </Button>
    </div>
  )
}
`
  const ws = await makeWorkspace({ 'src/pages/FormattingPage.tsx': code })
  try {
    const file = 'src/pages/FormattingPage.tsx'
    const opts = { stateDir: ws.stateDir, bindingId: ws.bindingId }

    // 1. Single-quote preservation on present prop (0-based column).
    let current = code
    let loc = locateLineCol(current, "<Button data-testid='single-edit'", 0)
    let res = await applyComponentPropEdit(ws.repoRoot, {
      file, ...loc, componentName: 'Button', prop: 'variant', authored: 'present', before: 'outline', requested: 'ghost',
    }, opts)
    assert.equal(res.ok, true)
    current = await readFile(join(ws.repoRoot, file), 'utf8')
    assert.ok(current.includes("<Button data-testid='single-edit' variant='ghost'>Edit</Button>"))

    // 2. Single-quote detection on omitted prop.
    loc = locateLineCol(current, "<Button data-testid='single-omitted'>", 1)
    res = await applyComponentPropEdit(ws.repoRoot, {
      file, ...loc, componentName: 'Button', prop: 'size', authored: 'omitted', requested: 'lg',
    }, opts)
    assert.equal(res.ok, true)
    current = await readFile(join(ws.repoRoot, file), 'utf8')
    assert.ok(current.includes("<Button data-testid='single-omitted' size='lg'>Add</Button>"))

    // 3. JSXExpressionContainer wrapping StringLiteral preserves quotes & braces.
    loc = locateLineCol(current, '<Button data-testid="expr-lit"', 1)
    res = await applyComponentPropEdit(ws.repoRoot, {
      file, ...loc, componentName: 'Button', prop: 'variant', authored: 'present', before: 'outline', requested: 'destructive',
    }, opts)
    assert.equal(res.ok, true)
    current = await readFile(join(ws.repoRoot, file), 'utf8')
    assert.ok(current.includes(`<Button data-testid="expr-lit" variant={'destructive'}>Expr</Button>`))

    // 4. Self-closing <Button /> with no attributes.
    loc = locateLineCol(current, '<Button />', 1)
    res = await applyComponentPropEdit(ws.repoRoot, {
      file, ...loc, componentName: 'Button', prop: 'size', authored: 'omitted', requested: 'icon',
    }, opts)
    assert.equal(res.ok, true)
    current = await readFile(join(ws.repoRoot, file), 'utf8')
    assert.ok(current.includes("<Button size='icon' />") || current.includes('<Button size="icon" />'))

    // 5. Bare <Button>Bare</Button> with no attributes.
    loc = locateLineCol(current, '<Button>Bare</Button>', 1)
    res = await applyComponentPropEdit(ws.repoRoot, {
      file, ...loc, componentName: 'Button', prop: 'variant', authored: 'omitted', requested: 'outline',
    }, opts)
    assert.equal(res.ok, true)
    current = await readFile(join(ws.repoRoot, file), 'utf8')
    assert.ok(current.includes('<Button variant=') && current.includes('>Bare</Button>'))

    // 6. Multiline JSX attributes with inline comment preserved.
    loc = locateLineCol(current, '<Button\n        data-testid="multi-btn"', 1)
    res = await applyComponentPropEdit(ws.repoRoot, {
      file, ...loc, componentName: 'Button', prop: 'variant', authored: 'omitted', requested: 'ghost',
    }, opts)
    assert.equal(res.ok, true)
    current = await readFile(join(ws.repoRoot, file), 'utf8')
    assert.ok(current.includes('        data-testid="multi-btn" // keep testid\n        variant="ghost"\n      >'))
  } finally {
    await ws.cleanup()
  }
})

test('visual booleans preserve literal syntax, remove defaults, and undo to the exact source', async t => {
  const definition = `export function Badge({ pill, raised = true }: { pill?: boolean, raised?: boolean }) {
    return <span className={pill ? 'pill' : ''}>{raised && <i/>}</span>
  }`
  const file = 'src/pages/Page.tsx'
  const ws = await makeWorkspace({ 'src/components/ui/badge.tsx': definition, [file]: '' })
  t.after(ws.cleanup)
  const path = join(ws.repoRoot, file)
  const opts = { stateDir: ws.stateDir, bindingId: ws.bindingId }
  const cases = [
    ['<Badge />', 'pill', undefined, true, '<Badge pill />'],
    ['<Badge pill />', 'pill', true, false, '<Badge />'],
    ['<Badge pill={ /* keep */ false } />', 'pill', false, true, '<Badge pill={ /* keep */ true } />'],
    ['<Badge a="1" pill={true} b="2" />', 'pill', true, false, '<Badge a="1" b="2" />'],
    ['<Badge\r\n  a="1"\r\n  pill\r\n  b="2"\r\n/>', 'pill', true, false, '<Badge\r\n  a="1"\r\n  b="2"\r\n/>'],
    ['<Badge />', 'raised', undefined, false, '<Badge raised={false} />'],
    ['<Badge raised />', 'raised', true, false, '<Badge raised={false} />'],
    ['<Badge raised={true} />', 'raised', true, false, '<Badge raised={false} />'],
    ['<Badge raised={false} />', 'raised', false, true, '<Badge />'],
    ['<Badge />', 'raised', undefined, true, '<Badge />'],
  ]
  for (const [element, prop, before, requested, expected] of cases) {
    const code = "import { Badge } from '../components/ui/badge'\nexport function Page() { return " + element + ' }'
    await writeFile(path, code)
    const request = { file, ...locateLineCol(code, '<Badge'), componentName: 'Badge', prop, before, requested,
      authored: before === undefined ? 'omitted' : 'present' }
    const result = await applyComponentPropEdit(ws.repoRoot, request, opts)
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(await readFile(path, 'utf8'), code.replace(element, expected))
    assert.equal(result.value, requested)
    if (element === expected) {
      assert.equal(result.applied, false)
      assert.equal(result.snapshotId, undefined)
      continue
    }
    await popAndRestoreSnapshot(ws.stateDir, ws.bindingId, ws.repoRoot, result.snapshotId)
    assert.equal(await readFile(path, 'utf8'), code)
  }

  const code = "import { Badge } from '../components/ui/badge'\nexport function Page() { return <Badge pill/> }"
  await writeFile(path, code)
  const result = await applyComponentPropEdit(ws.repoRoot, { file, ...locateLineCol(code, '<Badge'),
    componentName: 'Badge', prop: 'pill', authored: 'present', before: true, requested: false }, opts)
  assert.equal(result.ok, true)
  const humanEdit = code.replace('pill/>', 'pill={preference}/>')
  await writeFile(path, humanEdit)
  await assert.rejects(popAndRestoreSnapshot(ws.stateDir, ws.bindingId, ws.repoRoot, result.snapshotId), /Cannot safely undo/)
  assert.equal(await readFile(path, 'utf8'), humanEdit)
})

test('authored free-text props round-trip quoted and expression literals, and Undo byte for byte', async t => {
  const page = `import { Card } from '../components/Card'
export function Page() {
  return (
    <main>
      <Card title="Hello" />
      <Card title={'Hello'} subtitle={"Hi"} />
      <Card />
    </main>
  )
}
`
  const ws = await makeWorkspace({
    'src/components/Card.tsx': `import type { ReactNode } from 'react'
export function Card({ title, subtitle, trackingCode }: { title?: string, subtitle?: ReactNode, trackingCode?: string }) {
  return <h2 data-code={trackingCode}>{title}{subtitle}</h2>
}`,
    'src/pages/Page.tsx': page,
  })
  t.after(ws.cleanup)
  const file = join(ws.repoRoot, 'src/pages/Page.tsx')
  const values = [`He said "hi" & 'bye'`, '<b>{x}</b>', 'back\\slash', 'a &amp; b', '🎉 party', '  padded  ', '']
  for (const snippet of ['<Card title="Hello"', "<Card title={'Hello'}"]) {
    const site = { file: 'src/pages/Page.tsx', ...locateLineCol(page, snippet), componentName: 'Card' }
    const inspected = await inspectComponentCallSite(ws.repoRoot, site)
    assert.deepEqual(inspected.props.title, { authored: 'present', value: 'Hello', defaultValue: undefined, options: [], text: true, reason: null })
    assert.equal(inspected.props.trackingCode, undefined, 'omitted text props are never offered')
    let before = 'Hello'
    let fileSha256 = inspected.fileSha256
    const snapshots = []
    for (const requested of values) {
      const result = await applyComponentPropEdit(ws.repoRoot, { ...site, prop: 'title', authored: 'present', before, requested, fileSha256 }, ws)
      assert.equal(result.applied, true, JSON.stringify({ requested, result }))
      const read = await inspectComponentCallSite(ws.repoRoot, site)
      assert.equal(read.props.title.value, requested, 'reads back exactly')
      snapshots.push(result.snapshotId)
      before = requested
      fileSha256 = result.fileSha256
    }
    assert.ok((await readFile(file, 'utf8')).includes(snippet.startsWith('<Card title="') ? '<Card title="" />' : "<Card title={''}"), '"" is written explicitly')
    for (const id of snapshots.reverse()) await popAndRestoreSnapshot(ws.stateDir, ws.bindingId, ws.repoRoot, id)
    assert.equal(await readFile(file, 'utf8'), page)
  }
  const subtitle = { file: 'src/pages/Page.tsx', ...locateLineCol(page, "<Card title={'Hello'}"), componentName: 'Card' }
  const result = await applyComponentPropEdit(ws.repoRoot, { ...subtitle, prop: 'subtitle', authored: 'present', before: 'Hi', requested: 'x'.repeat(45) }, ws)
  assert.equal(result.applied, true, 'ReactNode props are free text too')
  assert.equal((await listSnapshots(ws.stateDir, ws.bindingId))[0].label, `Set Card subtitle="${'x'.repeat(39)}…"`)
})

test('inspectComponentCallSite reports literal sx/style overrides on matching props and ignores unrelated spacing', async t => {
  const page = `import { Fab } from '../components/Fab'
export function Page() {
  return (
    <>
      <Fab color="error" size="large" variant="extended" sx={{ width: 48, height: 48, bgcolor: 'grey.800' }} />
      <Fab color="primary" size="small" variant="circular" sx={{ mt: 2, width: '100%', borderRadius: 2 }} />
      <Fab color="primary" size="small" sx={{ color: '#333', p: 2 }} />
    </>
  )
}
`
  const ws = await makeWorkspace({
    'src/components/Fab.tsx': `export function Fab({ color, size, variant }: { color?: 'primary' | 'error'; size?: 'small' | 'large'; variant?: 'circular' | 'extended'; sx?: any }) { return <button data-color={color} data-size={size} data-variant={variant} /> }`,
    'src/pages/Page.tsx': page,
  })
  t.after(ws.cleanup)
  const overridden = await inspectComponentCallSite(ws.repoRoot, { file: 'src/pages/Page.tsx', ...locateLineCol(page, '<Fab color="error"'), componentName: 'Fab' })
  assert.deepEqual(overridden.props.color.fixedStyle, { label: 'Fixed fill', value: 'grey.800' })
  assert.deepEqual(overridden.props.size.fixedStyle, { label: 'Fixed size', value: '48 × 48' })
  assert.deepEqual(overridden.props.variant.fixedStyle, { label: 'Fixed size', value: '48 × 48' })

  const clean = await inspectComponentCallSite(ws.repoRoot, { file: 'src/pages/Page.tsx', ...locateLineCol(page, '<Fab color="primary" size="small" variant="circular"'), componentName: 'Fab' })
  assert.equal(clean.props.color.fixedStyle, undefined)
  assert.equal(clean.props.size.fixedStyle, undefined)
  assert.equal(clean.props.variant.fixedStyle, undefined)

  const textStyle = await inspectComponentCallSite(ws.repoRoot, { file: 'src/pages/Page.tsx', ...locateLineCol(page, '<Fab color="primary" size="small" sx={{ color'), componentName: 'Fab' })
  assert.deepEqual(textStyle.props.color.fixedStyle, { label: 'Fixed color', value: '#333' })
  assert.deepEqual(textStyle.props.size.fixedStyle, { label: 'Fixed size', value: 'p 2' })
})
