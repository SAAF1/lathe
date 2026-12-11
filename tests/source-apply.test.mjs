import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { transformSourceTags } from '../vite-source-tagger.mjs'
import { applyDirectSourceEdits } from '../source-direct-apply.mjs'
import { createFileSnapshot, finalizeFileSnapshot, listSnapshots, popAndRestoreSnapshot, verifyAndGuardSnapshot } from '../source-snapshots.mjs'
import { buildFastApplyPrompt, undoSnapshotWithAiFallback } from '../source-apply-worker.mjs'
import { applyTailwindTokens, tailwindUpdateForEdit } from '../tailwind-class-map.mjs'
import { sourceFixture, tailwindFixture } from './source-apply-fixture.mjs'

test('vite source tagger tags native JSX elements with exact file:line:col and skips React components', () => {
  const input = [
    'export function Card() {',
    '  return (',
    '    <div className="flex flex-row p-4 rounded-md">',
    '      <Button variant="primary">Save</Button>',
    '    </div>',
    '  )',
    '}',
  ].join('\n')
  const result = transformSourceTags(input, 'src/Card.tsx')
  assert.ok(result)
  assert.match(result.code, /<div data-inspector-source="src\/Card\.tsx:3:4" className=/)
  assert.doesNotMatch(result.code, /<Button data-inspector-source/)
})

test('direct Tailwind writer handles all 7 style categories and falls back cleanly on dynamic className', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'li-direct-'))
  const stateDir = join(dir, '.state')
  const repoDir = join(dir, 'app')
  try {
    await mkdir(join(repoDir, 'src'), { recursive: true })
    await tailwindFixture(repoDir)
    const file = join(repoDir, 'src/Card.tsx')
    const initial = [
      'export function Card({ active }: { active: boolean }) {',
      '  return (',
      '    <div className="flex flex-row gap-2 p-4 rounded-md opacity-100 bg-white border border-gray-200 text-sm font-normal text-gray-900">',
      '      <button className={active ? "p-4" : "p-2"}>Upgrade</button>',
      '    </div>',
      '  )',
      '}',
    ].join('\n')
    await writeFile(file, initial, 'utf8')

    const edits = [
      { id: 'e1', route: '/', property: 'flex-direction', before: 'row', requested: 'column', sourceLocation: 'src/Card.tsx:3:4' },
      { id: 'e2', route: '/', property: 'gap', before: '8px', requested: '16px', sourceLocation: 'src/Card.tsx:3:4' },
      { id: 'e3', route: '/', property: 'padding', before: '16px', requested: '24px', sourceLocation: 'src/Card.tsx:3:4' },
      { id: 'e4', route: '/', property: 'border-radius', before: '6px', requested: '12px', sourceLocation: 'src/Card.tsx:3:4' },
      { id: 'e5', route: '/', property: 'opacity', before: '1', requested: '0.8', sourceLocation: 'src/Card.tsx:3:4' },
      { id: 'e6', route: '/', property: 'background-color', before: '#ffffff', requested: 'rgb(248, 250, 252)', sourceLocation: 'src/Card.tsx:3:4' },
      { id: 'e7', route: '/', property: 'border-width', before: '1px', requested: '2px', sourceLocation: 'src/Card.tsx:3:4' },
      { id: 'e8', route: '/', property: 'font-size', before: '14px', requested: '18px', sourceLocation: 'src/Card.tsx:3:4' },
      { id: 'e9', route: '/', property: 'font-weight', before: '400', requested: '600', sourceLocation: 'src/Card.tsx:3:4' },
      { id: 'e10', route: '/', property: 'padding', before: '16px', requested: '20px', sourceLocation: 'src/Card.tsx:4:6' },
    ]

    const result = await applyDirectSourceEdits(repoDir, edits, { stateDir, bindingId: 'b1' })
    assert.equal(result.applied.length, 9)
    assert.equal(result.fallback.length, 1)
    assert.equal(result.fallback[0].edit.id, 'e10')
    assert.equal(result.fallback[0].reason, 'dynamic-classname-expression')
    assert.ok(result.snapshotId)

    const updated = await readFile(file, 'utf8')
    assert.match(updated, /flex-col/)
    assert.match(updated, /gap-4/)
    assert.match(updated, /p-6/)
    assert.match(updated, /rounded-\[12px\]/)
    assert.match(updated, /opacity-80/)
    assert.match(updated, /bg-\[#f8fafc\]/)
    assert.match(updated, /border-2/)
    assert.match(updated, /text-lg/)
    assert.match(updated, /font-semibold/)

    // Simulate a separate Opus edit on line 4 ("Upgrade" -> "Subscribe")
    const withOpusEdit = updated.replace('Upgrade', 'Subscribe')
    await writeFile(file, withOpusEdit, 'utf8')

    // Undo should reverse the Inspector style edit while preserving Opus's label edit!
    const undo = await popAndRestoreSnapshot(stateDir, 'b1', repoDir, result.snapshotId)
    assert.deepEqual(undo.restoredFiles, ['src/Card.tsx'])
    const afterUndo = await readFile(file, 'utf8')
    assert.match(afterUndo, /flex-row gap-2 p-4 rounded-md/)
    assert.match(afterUndo, /Subscribe/)
    assert.doesNotMatch(afterUndo, /Upgrade/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('syntax guard auto-reverts broken JSX immediately', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'li-guard-'))
  const stateDir = join(dir, '.state')
  const repoDir = join(dir, 'app')
  try {
    await mkdir(join(repoDir, 'src'), { recursive: true })
    const file = join(repoDir, 'src/Broken.tsx')
    const valid = 'export const Box = () => <div className="p-4">Hi</div>\n'
    await writeFile(file, valid, 'utf8')
    const snapshot = await createFileSnapshot(stateDir, 'b2', repoDir, ['src/Broken.tsx'], { label: 'test' })
    await writeFile(file, 'export const Box = () => <div className="p-4">Hi</div\n', 'utf8')
    const check = await verifyAndGuardSnapshot(repoDir, snapshot)
    assert.equal(check.ok, false)
    assert.equal(check.reverted, true)
    assert.equal(await readFile(file, 'utf8'), valid)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('applyDirectSourceEdits requires exact column match when a column is supplied', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'li-exact-col-'))
  const repoDir = join(dir, 'app')
  const stateDir = join(dir, 'state')
  try {
    await mkdir(join(repoDir, 'src'), { recursive: true })
    await tailwindFixture(repoDir)
    await mkdir(stateDir, { recursive: true })
    const original = 'export const Tile = () => (\n  <aside className="p-2">Other</aside>\n)\n'
    await writeFile(join(repoDir, 'src/Tile.tsx'), original, 'utf8')
    const result = await applyDirectSourceEdits(repoDir, [{
      id: 'col-mismatch',
      property: 'padding',
      before: '8px',
      requested: '24px',
      sourceLocation: 'src/Tile.tsx:2:99',
    }], { stateDir, bindingId: 'b-col' })
    assert.deepEqual(result.applied, [])
    assert.equal(result.fallback[0].reason, 'jsx-element-not-found')
    assert.equal(await readFile(join(repoDir, 'src/Tile.tsx'), 'utf8'), original)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('source Undo keeps the snapshot and later edits intact on a conflict', async t => {
  const { dir, stateDir, binding, file, original } = await sourceFixture(t)
  const { snapshotId } = await applyDirectSourceEdits(dir, [
    { id: 'p', property: 'padding', requested: '20px', sourceLocation: 'Card.tsx:1' },
  ], { stateDir, bindingId: binding.id })
  const later = original.replace('p-4', 'p-8')
  await writeFile(file, later)
  await assert.rejects(undoSnapshotWithAiFallback(stateDir, binding.id, dir, snapshotId), /Cannot safely undo/)
  assert.equal(await readFile(file, 'utf8'), later)
  assert.deepEqual((await listSnapshots(stateDir, binding.id)).map(item => item.id), [snapshotId])
})

test('six concurrent saves on one binding survive finalization and individual Undo', async t => {
  const { dir, stateDir, binding } = await sourceFixture(t)
  const paths = Array.from({ length: 6 }, (_, i) => `Control${i}.tsx`)
  await Promise.all(paths.map(path => writeFile(join(dir, path), 'before ' + path)))
  const snapshots = await Promise.all(paths.map(path => createFileSnapshot(stateDir, binding.id, dir, [path])))
  await Promise.all(paths.map(path => writeFile(join(dir, path), 'after ' + path)))
  await Promise.all(snapshots.map(({ id }) => finalizeFileSnapshot(stateDir, binding.id, dir, id)))
  const ids = snapshots.map(item => item.id)
  assert.deepEqual((await listSnapshots(stateDir, binding.id)).map(item => item.id).sort(), ids.toSorted())

  // Queue a failure alongside the six restores. Later operations must still run.
  const missing = assert.rejects(popAndRestoreSnapshot(stateDir, binding.id, dir, 'missing'), /not found/)
  const restores = await Promise.all(ids.map(id => popAndRestoreSnapshot(stateDir, binding.id, dir, id)))
  await missing
  assert.deepEqual(restores.map(item => item.restoredFiles), paths.map(path => [path]))
  assert.deepEqual(await listSnapshots(stateDir, binding.id), [])
  for (const path of paths) assert.equal(await readFile(join(dir, path), 'utf8'), 'before ' + path)
})

test('Undo refuses an identical neighboring button and preserves an unrelated edit on retry', async t => {
  const { dir, file, stateDir, binding } = await sourceFixture(t)
  const original = [
    'export const Card = () => <>',
    '  <section id="first">',
    '    <button className="opacity-50">Save</button>',
    '  </section>',
    '  <section id="second">',
    '    <button className="opacity-75">Save</button>',
    '  </section>',
    '  <footer>Draft</footer>',
    '</>',
  ].join('\n')
  await writeFile(file, original)
  const { snapshotId } = await applyDirectSourceEdits(dir, [
    { id: 'opacity', property: 'opacity', requested: '0.75', sourceLocation: 'Card.tsx:3:4' },
  ], { stateDir, bindingId: binding.id })
  const applied = original.replace('opacity-50', 'opacity-75')
  assert.equal(await readFile(file, 'utf8'), applied)
  const conflicting = applied.replace('opacity-75', 'opacity-100')
  await writeFile(file, conflicting)
  await assert.rejects(popAndRestoreSnapshot(stateDir, binding.id, dir, snapshotId), /Cannot safely undo/)
  assert.equal(await readFile(file, 'utf8'), conflicting)
  assert.deepEqual((await listSnapshots(stateDir, binding.id)).map(item => item.id), [snapshotId])

  await writeFile(file, applied.replace('Draft', 'Published'))
  await popAndRestoreSnapshot(stateDir, binding.id, dir, snapshotId)
  assert.equal(await readFile(file, 'utf8'), original.replace('Draft', 'Published'))
})

test('a one-line snapshot matches only complete lines and preserves appended content', async t => {
  const { dir, file, stateDir, binding, original } = await sourceFixture(t)
  for (const eol of ['', '\n']) {
    await writeFile(file, original + eol)
    const saved = await createFileSnapshot(stateDir, binding.id, dir, ['Card.tsx'])
    const after = original.replace('Hello', 'World')
    await writeFile(file, after + eol)
    await finalizeFileSnapshot(stateDir, binding.id, dir, saved.id)
    await writeFile(file, '// ' + after + '\n// unrelated')
    await assert.rejects(popAndRestoreSnapshot(stateDir, binding.id, dir, saved.id), /Cannot safely undo/)
    await writeFile(file, after + '\n// unrelated')
    await popAndRestoreSnapshot(stateDir, binding.id, dir, saved.id)
    assert.equal(await readFile(file, 'utf8'), original + '\n// unrelated')
  }
})

test('background rewrites preserve image, layout, and variant utilities, and opacity retains precision', () => {
  const keep = 'bg-[url(/cover.png)] bg-gradient-to-r bg-cover bg-center bg-no-repeat bg-[length:4px] hover:bg-white'
  const update = tailwindUpdateForEdit({ property: 'background-color', requested: '#abcdef' })
  assert.equal(applyTailwindTokens(keep + ' bg-white bg-red-500/50', [update]), keep + ' bg-[#abcdef]')
  assert.equal(tailwindUpdateForEdit({ property: 'opacity', requested: '0.951' }).add, 'opacity-[0.951]')
  assert.equal(tailwindUpdateForEdit({ property: 'opacity', requested: '0.95' }).add, 'opacity-95')
  assert.equal(tailwindUpdateForEdit({ property: 'background-color', requested: '#abcdef',
    pendingColor: { name: '--new-color', value: '#abcdef' } }), null)
})

test('a syntax-rejected direct write restores the source and removes its temporary snapshot', async t => {
  const { dir, stateDir, binding, original, file } = await sourceFixture(t)
  const result = await applyDirectSourceEdits(dir, [
    { id: 'bad', property: 'font-size', requested: '"invalid"', sourceLocation: 'Card.tsx:1' },
  ], { stateDir, bindingId: binding.id })
  assert.equal(result.reverted, true)
  assert.match(result.error, /Syntax error/)
  assert.deepEqual(result.applied, [])
  assert.equal(await readFile(file, 'utf8'), original)
  assert.deepEqual(JSON.parse(await readFile(join(stateDir, 'binding-snapshots.json'), 'utf8')), [])
})

test('MUI and hybrid sx targets retain their exact source and create no snapshot', async t => {
  const { dir, file, stateDir, binding } = await sourceFixture(t)
  const pkg = join(dir, 'package.json')
  const dependencies = { '@mui/material': '^7.0.0' }
  await writeFile(pkg, JSON.stringify({ dependencies }))
  const original = Buffer.from('export const Card = () => <div data-inspector-source="Card.tsx:1" className="card" sx={{ p: 2 }} />\n')
  await writeFile(file, original)
  const edit = { id: 'pad', property: 'padding', requested: '24px', sourceLocation: 'Card.tsx:1' }
  async function check(source, reason) {
    const before = await readFile(join(dir, source))
    const change = { ...edit, sourceLocation: source + ':1' }
    const result = await applyDirectSourceEdits(dir, [change], { stateDir, bindingId: binding.id })
    assert.deepEqual(result, { applied: [], fallback: [{ edit: change, reason }], snapshotId: null })
    assert.deepEqual(await readFile(join(dir, source)), before)
    await assert.rejects(readFile(join(stateDir, binding.id + '-snapshots.json')), { code: 'ENOENT' })
  }
  await check('Card.tsx', 'styling-not-tailwind')
  dependencies.tailwindcss = '^4.0.0'
  await writeFile(pkg, JSON.stringify({ dependencies }))
  await check('Card.tsx', 'jsx-sx-attribute')
  await mkdir(join(dir, 'packages/ui'), { recursive: true })
  await writeFile(join(dir, 'packages/ui/Card.tsx'), 'export const Card = () => <div />')
  await check('packages/ui/Card.tsx', 'shared-ui-primitive')
  await mkdir(join(dir, 'apps/dashboard'), { recursive: true })
  await writeFile(join(dir, 'apps/dashboard/package.json'), JSON.stringify({ dependencies: { '@mui/material': '^7' } }))
  await writeFile(join(dir, 'apps/dashboard/Card.tsx'), 'export const Card = () => <div className="card" />')
  await check('apps/dashboard/Card.tsx', 'styling-not-tailwind')
})

test('legacy AI snapshots without workerVerified and CRLF traced writes both undo cleanly', async t => {
  const { dir, file, stateDir, binding } = await sourceFixture(t)
  // 1. Legacy pre-upgrade AI snapshot (no workerVerified field, CSS 16px->24px authored as p-4->p-6)
  const original = 'export const Card = () => <div className="p-4">Hi</div>\n'
  const updated = original.replace('p-4', 'p-6')
  await writeFile(file, original, 'utf8')
  const legacySnap = await createFileSnapshot(stateDir, binding.id, dir, ['Card.tsx'], {
    mode: 'ai-cli',
    changes: [{ id: 'pad', property: 'padding', before: '16px', requested: '24px' }],
  })
  await writeFile(file, updated, 'utf8')
  await finalizeFileSnapshot(stateDir, binding.id, dir, legacySnap.id)
  await popAndRestoreSnapshot(stateDir, binding.id, dir, legacySnap.id)
  assert.equal(await readFile(file, 'utf8'), original)

  // 2. CRLF multiline file traced with LF Edit strings from Claude CLI
  const crlfBefore = 'export const Card = () => (\r\n  <div className="p-4">\r\n    <span>Hi</span>\r\n  </div>\r\n)\r\n'
  const crlfAfter = crlfBefore.replace('p-4', 'p-6')
  await writeFile(file, crlfBefore, 'utf8')
  const crlfSnap = await createFileSnapshot(stateDir, binding.id, dir, ['Card.tsx'], { mode: 'ai-cli' })
  await writeFile(file, crlfAfter, 'utf8')
  await finalizeFileSnapshot(stateDir, binding.id, dir, crlfSnap.id, {
    traced: true,
    workerWrites: [{
      file: 'Card.tsx',
      before: '  <div className="p-4">\n    <span>Hi</span>',
      after: '  <div className="p-6">\n    <span>Hi</span>',
    }],
  })
  await popAndRestoreSnapshot(stateDir, binding.id, dir, crlfSnap.id)
  assert.equal(await readFile(file, 'utf8'), crlfBefore)

  // 3. Single-line search expanding into multi-line replacement on a CRLF file
  const crlfExpanded = crlfBefore.replace('<span>Hi</span>', '<span>\r\n      Hi\r\n    </span>')
  const expandSnap = await createFileSnapshot(stateDir, binding.id, dir, ['Card.tsx'], { mode: 'ai-cli' })
  await writeFile(file, crlfExpanded, 'utf8')
  await finalizeFileSnapshot(stateDir, binding.id, dir, expandSnap.id, {
    traced: true,
    workerWrites: [{
      file: 'Card.tsx',
      before: '<span>Hi</span>',
      after: '<span>\n      Hi\n    </span>',
    }],
  })
  await popAndRestoreSnapshot(stateDir, binding.id, dir, expandSnap.id)
  assert.equal(await readFile(file, 'utf8'), crlfBefore)
})

test('direct Tailwind writer handles Effects and Grid properties with clean Undo', async t => {
  const { dir, stateDir, binding } = await sourceFixture(t)
  const file = join(dir, 'Card.tsx')
  const original = 'export const Card = () => <div className="grid grid-cols-2 shadow-sm blur-xs">Hello</div>\n'
  await writeFile(file, original)
  const edits = [
    { id: 'e1', property: 'box-shadow', requested: '0px 4px 8px 0px rgba(0, 0, 0, 0.25)', sourceLocation: 'Card.tsx:1' },
    { id: 'e2', property: 'filter', requested: 'blur(6px)', sourceLocation: 'Card.tsx:1' },
    { id: 'e3', property: 'backdrop-filter', requested: 'blur(12px)', sourceLocation: 'Card.tsx:1' },
    { id: 'e4', property: 'grid-template-columns', requested: 'repeat(3, minmax(0px, 1fr))', sourceLocation: 'Card.tsx:1' },
    { id: 'e5', property: 'justify-items', requested: 'center', sourceLocation: 'Card.tsx:1' },
    { id: 'e6', property: 'align-content', requested: 'space-between', sourceLocation: 'Card.tsx:1' },
  ]
  const result = await applyDirectSourceEdits(dir, edits, { stateDir, bindingId: binding.id })
  assert.equal(result.applied.length, 6)
  assert.equal(result.fallback.length, 0)
  const updated = await readFile(file, 'utf8')
  assert.match(updated, /shadow-\[0px_4px_8px_0px_rgba\(0,0,0,0\.25\)\]/)
  assert.match(updated, /blur-\[6px\]/)
  assert.match(updated, /backdrop-blur-\[12px\]/)
  assert.match(updated, /grid-cols-3/)
  assert.match(updated, /justify-items-center/)
  assert.match(updated, /content-between/)
  await popAndRestoreSnapshot(stateDir, binding.id, dir)
  assert.equal(await readFile(file, 'utf8'), original)
})
test('source apply writes the full effect behind a hidden preview and preserves shadow colors and literal radius', async t => {
  const { dir, stateDir, binding } = await sourceFixture(t)
  const file = join(dir, 'Card.tsx')
  await writeFile(file, 'export const Card = () => <div className="shadow-sm shadow-[red_1px_2px_3px] shadow-[#cef] shadow-red-500 shadow-[color:var(--surface)] shadow-[rgb(0_0_0_/_0.5)] rounded-md" />\n')
  const shadow = '1px 2px 10px 4px rgba(0, 0, 0, 0.25)'
  const hidden = { id: 'hidden', property: 'box-shadow', before: shadow, observed: 'none', requested: 'none',
    effectSourceValue: shadow, sourceLocation: 'Card.tsx:1' }
  const result = await applyDirectSourceEdits(dir, [hidden, {
    id: 'radius', property: 'border-radius', requested: '8px', sourceLocation: 'Card.tsx:1',
  }], { stateDir, bindingId: binding.id })
  assert.equal(result.applied.length, 2)
  assert.deepEqual(result.fallback, [])
  const classes = /className="([^"]*)"/.exec(await readFile(file, 'utf8'))[1].split(' ')
  assert.deepEqual(classes, ['shadow-[#cef]', 'shadow-red-500', 'shadow-[color:var(--surface)]',
    'shadow-[rgb(0_0_0_/_0.5)]', 'shadow-[1px_2px_10px_4px_rgba(0,0,0,0.25)]', 'rounded-[8px]'])
  const { prompt } = await buildFastApplyPrompt(dir, [hidden])
  assert.ok(prompt.includes(' -> ' + shadow))
  assert.ok(!prompt.includes(' -> none'))
})
