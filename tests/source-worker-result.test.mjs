import assert from 'node:assert/strict'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { listSnapshots, popAndRestoreSnapshot } from '../source-snapshots.mjs'
import { createSourceApplyManager, runFastCliApply } from '../source-apply-worker.mjs'
import { sourceFixture } from './source-apply-fixture.mjs'

const textEdit = { id: 'text', property: 'text', before: 'Hello', requested: 'World', sourceLocation: 'Card.tsx:1' }

async function settledJob(manager, binding) {
  for (let i = 0; i < 200; i++) {
    const job = manager.getStatus(binding.id)
    if (job.status !== 'applying') return job
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('Source worker did not settle')
}

test('unverified worker output fails without retiring edits or publishing recovery snapshots', async t => {
  const { stateDir, binding } = await sourceFixture(t)
  for (const output of ['', 'not JSON', '{"files":[]}', '{"appliedIds":[],"skipped":[],"files":[]}',
    '{"appliedIds":["unknown"],"skipped":[],"files":["Card.tsx"]}',
    '{"appliedIds":["text"],"skipped":[],"files":["Card.tsx"]}']) {
    const retired = []
    const manager = createSourceApplyManager({ stateDir, cliRunner: async () => output,
      onApplied: async (_, ids) => retired.push(...ids) })
    await manager.startApply(binding, [textEdit])
    const job = await settledJob(manager, binding)
    assert.equal(job.status, 'error', output)
    assert.deepEqual(job.appliedIds, [])
    assert.deepEqual(retired, [])
    assert.equal(job.recoverySnapshotId, undefined)
    assert.deepEqual(await listSnapshots(stateDir, binding.id), [])
    assert.deepEqual(JSON.parse(await readFile(join(stateDir, 'binding-snapshots.json'), 'utf8')), [])
  }
})

test('a CLI timeout after writing valid JSX restores the original bytes and removes the pending snapshot', async t => {
  const { stateDir, binding, file, original } = await sourceFixture(t)
  const result = await runFastCliApply(binding.source, [textEdit], { stateDir, bindingId: binding.id,
    cliRunner: async () => {
      await writeFile(file, original.replace('Hello', 'Interrupted'))
      throw Error('Worker timed out')
    } })
  assert.equal(result.ok, false)
  assert.match(result.error, /timed out/)
  assert.match(result.error, /reverted/i)
  assert.equal(result.reverted, true)
  assert.equal(result.recoverySnapshotId, null)
  assert.deepEqual(await readFile(file), Buffer.from(original))
  const stored = JSON.parse(await readFile(join(stateDir, 'binding-snapshots.json'), 'utf8'))
  assert.deepEqual(stored, [])
  assert.deepEqual(await listSnapshots(stateDir, binding.id), [])
  await assert.rejects(popAndRestoreSnapshot(stateDir, binding.id, binding.source), /snapshot/i)
})

test('report-only failure rolls back a style write at its hint and retains ambiguous edits for recovery', async t => {
  const { stateDir, binding, file, original } = await sourceFixture(t)
  const before = original + '\n// developer note\n'
  const style = { id: 'style', property: 'padding', before: '16px', requested: '24px', sourceLocation: 'Card.tsx:1' }
  for (const mixed of [false, true]) {
    await writeFile(file, before)
    const after = before.replace('p-4', 'p-6').replace('developer note', mixed ? 'meeting note' : 'developer note')
    const result = await runFastCliApply(binding.source, [style], { stateDir, bindingId: binding.id,
      cliRunner: async () => { await writeFile(file, after); throw Error('Worker interrupted') } })
    assert.equal(result.ok, false)
    assert.equal(result.reverted, !mixed)
    assert.equal(Boolean(result.recoverySnapshotId), mixed)
    assert.equal(await readFile(file, 'utf8'), mixed ? after : before)
  }
})

test('a failed rollback reports its cause and keeps the pending backup', async t => {
  const { stateDir, binding, file, original } = await sourceFixture(t)
  const result = await runFastCliApply(binding.source, [textEdit], { stateDir, bindingId: binding.id,
    cliRunner: async () => {
      await rename(file, file + '.moved')
      await mkdir(file)
      throw Error('Worker stopped')
    } })
  assert.equal(result.ok, false)
  assert.equal(result.reverted, false)
  assert.match(result.error, /Worker stopped.*recovery failed:.*EISDIR/i)
  const [backup] = JSON.parse(await readFile(join(stateDir, 'binding-snapshots.json'), 'utf8'))
  assert.equal(backup.id, result.recoverySnapshotId)
  assert.equal(backup.state, 'pending')
  assert.equal(backup.files[0].content, original)
})

test('Undo preserves a developer edit saved before a report-only worker returns', async t => {
  const { stateDir, binding, file, original } = await sourceFixture(t)
  const wrote = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const saving = runFastCliApply(binding.source, [textEdit], { stateDir, bindingId: binding.id,
    cliRunner: async () => {
      await writeFile(file, original.replace('Hello', 'World'))
      wrote.resolve()
      await finish.promise
      return '{"appliedIds":["text"],"skipped":[],"files":["Card.tsx"]}'
    } })
  await wrote.promise
  // The developer and the worker even changed the same JSX line.
  const mixed = (await readFile(file, 'utf8')).replace('p-4', 'p-8')
  await writeFile(file, mixed)
  finish.resolve()
  const result = await saving
  assert.equal(result.ok, true)
  await assert.rejects(popAndRestoreSnapshot(stateDir, binding.id, binding.source, result.snapshotId), /Cannot safely undo/)
  assert.equal(await readFile(file, 'utf8'), mixed)
  assert.deepEqual((await listSnapshots(stateDir, binding.id)).map(item => item.id), [result.snapshotId])
})

test('CLI Edit receipts verify a disjoint style batch and detect an unreported change between its targets', async t => {
  const { dir, stateDir, binding, file } = await sourceFixture(t)
  const original = [
    'export const Card = () => <>', '  <button className="p-2" />',
    '  <aside>Notes</aside>', '  <footer className="m-2" />', '</>',
  ].join('\n')
  const edits = [
    { id: 'button', property: 'padding', before: '8px', requested: '20px', sourceLocation: 'Card.tsx:2' },
    { id: 'footer', property: 'margin', before: '8px', requested: '16px', sourceLocation: 'Card.tsx:4' },
  ]
  const binary = join(dir, 'fixture-worker.cjs')
  const previous = process.env.INSPECTOR_CLI_BIN
  t.after(() => {
    if (previous === undefined) delete process.env.INSPECTOR_CLI_BIN
    else process.env.INSPECTOR_CLI_BIN = previous
  })
  process.env.INSPECTOR_CLI_BIN = binary
  await writeFile(binary, `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const path = require('node:path').resolve('Card.tsx')
if (!process.argv.includes('stream-json')) process.exit(2)
if (process.env.LATHE_DECIPHER !== '1') process.exit(4) // The worker must never feed the voice drop-box hook.
function emit(event) { console.log(JSON.stringify(event)) }
for (const [id, before, after] of [['button', 'p-2', 'p-5'], ['footer', 'm-2', 'm-4']]) {
  emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', id,
    input: { file_path: path, old_string: before, new_string: after } }] } })
  writeFileSync(path, readFileSync(path, 'utf8').replace(before, after))
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } })
}
if (existsSync('manual')) {
  const source = readFileSync(path, 'utf8')
  const next = readFileSync('manual', 'utf8') === 'between' ? source.replace('Notes', 'Meeting') : source + '\\n// meeting'
  writeFileSync(path, next)
}
emit({ type: 'result', result: JSON.stringify({ appliedIds: ['button', 'footer'], files: ['Card.tsx'], skipped: [] }) })
`, { mode: 0o700 })
  for (const manual of ['', 'after', 'between']) {
    await writeFile(file, original)
    if (manual) await writeFile(join(dir, 'manual'), manual)
    const result = await runFastCliApply(dir, edits, { stateDir, bindingId: binding.id })
    assert.equal(result.ok, true, result.error)
    const applied = original.replace('p-2', 'p-5').replace('m-2', 'm-4')
    const undo = popAndRestoreSnapshot(stateDir, binding.id, dir, result.snapshotId)
    if (manual === 'between') {
      await assert.rejects(undo, /Cannot safely undo/)
      assert.equal(await readFile(file, 'utf8'), applied.replace('Notes', 'Meeting'))
    } else {
      assert.deepEqual((await undo).editIds, ['button', 'footer'])
      assert.equal(await readFile(file, 'utf8'), manual ? original + '\n// meeting' : original)
    }
  }
})

test('direct and CLI group members retire together only after the final member succeeds', async t => {
  const { stateDir, binding, original, file } = await sourceFixture(t)
  const edits = [
    { id: 'first', group: 'first', property: 'padding', requested: '20px', sourceLocation: 'Card.tsx:1' },
    { ...textEdit, group: 'first' },
    { id: 'standalone', property: 'border-radius', requested: '8px', sourceLocation: 'Card.tsx:1' },
  ]
  const partial = createSourceApplyManager({ stateDir })
  await assert.rejects(partial.startApply(binding, [edits[1]]), /complete grouped operation/)
  assert.equal(await readFile(file, 'utf8'), original)
  for (const skip of [true, false]) {
    await writeFile(file, original)
    let resume
    const ready = new Promise(resolve => { resume = resolve })
    const retired = []
    const manager = createSourceApplyManager({ stateDir, onApplied: async (_, ids) => retired.push(ids),
      cliRunner: async () => {
        await ready
        if (skip) return '{"appliedIds":[],"skipped":[{"id":"text","reason":"Ambiguous"}],"files":[]}'
        await writeFile(file, (await readFile(file, 'utf8')).replace('Hello', 'World'))
        return '{"appliedIds":["text"],"skipped":[],"files":["Card.tsx"]}'
      } })
    const initial = await manager.startApply(binding, edits)
    assert.deepEqual(initial.appliedIds, ['standalone'])
    assert.deepEqual(retired, [['standalone']])
    resume()
    const done = await settledJob(manager, binding)
    assert.equal(done.status, 'applied')
    assert.deepEqual(retired, skip ? [['standalone']] : [['standalone'], ['first', 'text']])
    assert.deepEqual(done.skipped.map(edit => edit.id), skip ? ['text'] : [])
  }
})

test('an already-present edit needs a matching source line and creates no Undo entry', async t => {
  const { dir, stateDir, binding, original } = await sourceFixture(t)
  const edit = { ...textEdit, requested: 'Hello' }
  const options = { stateDir, bindingId: binding.id }
  const report = { appliedIds: ['text'], skipped: [], files: ['Card.tsx'] }
  for (const source of ['invented line', original]) {
    const alreadyPresent = [{ id: edit.id, file: 'Card.tsx', line: 1, source }]
    const result = await runFastCliApply(dir, [edit], { ...options,
      cliRunner: async () => JSON.stringify({ ...report, alreadyPresent }) })
    assert.equal(result.ok, source === original)
    assert.equal(result.snapshotId, null)
    assert.deepEqual(await listSnapshots(stateDir, binding.id), [])
  }
})

test('syntax-breaking AI write falls back to full snapshot restore even when trace mismatches', async t => {
  const { dir, stateDir, binding, original, file } = await sourceFixture(t)
  const result = await runFastCliApply(dir, [textEdit], {
    stateDir, bindingId: binding.id,
    cliRunner: async () => {
      await writeFile(file, 'export const Card = () => <div className="p-4">Broken</div\n', 'utf8')
      return '{"appliedIds":["text"],"skipped":[],"files":["Card.tsx"]}'
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.reverted, true)
  assert.match(result.error, /Syntax error/)
  assert.equal(await readFile(file, 'utf8'), original)
  assert.deepEqual(await listSnapshots(stateDir, binding.id), [])
})

test('syntax recovery in one file preserves a developer edit in a skipped sibling file and keeps the snapshot', async t => {
  const { dir, stateDir, binding, original, file } = await sourceFixture(t)
  const sibling = join(dir, 'Sibling.tsx')
  const siblingOriginal = 'export const Sibling = () => <span>One</span>\n'
  const siblingDevEdit = 'export const Sibling = () => <span>Draft</span>\n'
  await writeFile(sibling, siblingOriginal, 'utf8')
  const edits = [
    textEdit,
    { id: 'sib', property: 'textContent', before: 'One', requested: 'Two', sourceLocation: 'Sibling.tsx:1' },
  ]
  const result = await runFastCliApply(dir, edits, {
    stateDir, bindingId: binding.id,
    cliRunner: async () => {
      await writeFile(file, 'export const Card = () => <div className="p-4">Broken</div\n', 'utf8')
      await writeFile(sibling, siblingDevEdit, 'utf8')
      return '{"appliedIds":["text"],"skipped":[{"id":"sib","reason":"Skipped"}],"files":["Card.tsx"]}'
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.reverted, true)
  assert.ok(result.recoverySnapshotId)
  assert.equal(await readFile(file, 'utf8'), original)
  assert.equal(await readFile(sibling, 'utf8'), siblingDevEdit)
})

test('traced AI fallback backups on non-hinted files preserve concurrent developer edits and refuse untraced overwrites', async t => {
  const { dir, stateDir, binding } = await sourceFixture(t)
  const pageFile = join(dir, 'Dashboard.tsx')
  const originalPage = 'export const Dashboard = () => (\n  <main>\n    <Card className="m-2" />\n    <p>Notes</p>\n  </main>\n)\n'
  const binary = join(dir, 'non-hinted-worker.cjs')
  const previous = process.env.INSPECTOR_CLI_BIN
  t.after(() => {
    if (previous === undefined) delete process.env.INSPECTOR_CLI_BIN
    else process.env.INSPECTOR_CLI_BIN = previous
  })
  await writeFile(binary, `#!${process.execPath}
const { readFileSync, writeFileSync } = require('node:fs')
const path = require('node:path').resolve('Dashboard.tsx')
if (process.env.LATHE_DECIPHER !== '1') process.exit(4)
const emit = event => console.log(JSON.stringify(event))
emit({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', id: 'e1',
  input: { file_path: path, old_string: 'm-2', new_string: 'm-6' } }] } })
writeFileSync(path, readFileSync(path, 'utf8').replace('m-2', 'm-6'))
emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'e1' }] } })
writeFileSync(path, readFileSync(path, 'utf8').replace('Notes', 'Developer note'))
emit({ type: 'result', result: JSON.stringify({ appliedIds: ['edit'], skipped: [], files: ['Dashboard.tsx'] }) })
`, { mode: 0o700 })
  process.env.INSPECTOR_CLI_BIN = binary

  for (const hinted of [false, true]) {
    await writeFile(pageFile, originalPage, 'utf8')
    const edit = { id: 'edit', property: 'margin', before: '8px', requested: '24px', ...(hinted ? { sourceLocation: 'Card.tsx:1' } : {}) }
    const result = await runFastCliApply(dir, [edit], { stateDir, bindingId: binding.id })
    assert.equal(result.ok, true, result.error)
    assert.ok(result.snapshotId)
    const restored = await popAndRestoreSnapshot(stateDir, binding.id, dir, result.snapshotId)
    assert.equal(restored.restoredFiles.includes('Dashboard.tsx'), true)
    assert.equal(await readFile(pageFile, 'utf8'), originalPage.replace('Notes', 'Developer note'))
  }

  // Report-only runner (no Edit trace) cannot account for an arbitrary rewrite on a non-hinted file, so Undo refuses.
  await writeFile(pageFile, originalPage, 'utf8')
  const untraced = await runFastCliApply(dir, [{ id: 'edit', property: 'margin', before: '8px', requested: '24px' }], {
    stateDir, bindingId: binding.id,
    cliRunner: async () => {
      await writeFile(pageFile, originalPage.replace('m-2', 'm-6').replace('Notes', 'Developer note'), 'utf8')
      return JSON.stringify({ appliedIds: ['edit'], skipped: [], files: ['Dashboard.tsx'] })
    },
  })
  assert.equal(untraced.ok, true)
  await assert.rejects(popAndRestoreSnapshot(stateDir, binding.id, dir, untraced.snapshotId), /Cannot safely undo/)
  assert.equal(await readFile(pageFile, 'utf8'), originalPage.replace('m-2', 'm-6').replace('Notes', 'Developer note'))
})
