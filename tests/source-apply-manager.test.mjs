import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { listSnapshots, popAndRestoreSnapshot } from '../source-snapshots.mjs'
import { buildFastApplyPrompt, createSourceApplyManager } from '../source-apply-worker.mjs'
import { variantJournal } from '../scripts/flow/variant-journal.mjs'
import { tailwindFixture } from './source-apply-fixture.mjs'

test('fast CLI prompt embeds exact file:line snippet and hybrid manager splits direct + background AI edits', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'li-worker-'))
  const stateDir = join(dir, '.state')
  const repoDir = join(dir, 'app')
  try {
    await mkdir(join(repoDir, 'src'), { recursive: true })
    await tailwindFixture(repoDir)
    const file = join(repoDir, 'src/Panel.tsx')
    await writeFile(file, [
      'export function Panel({ wide }: { wide: boolean }) {',
      '  return (',
      '    <section className="p-4">',
      '      <button className={wide ? "px-6" : "px-3"}>Go</button>',
      '    </section>',
      '  )',
      '}',
    ].join('\n'), 'utf8')

    const { prompt, hintedFiles } = await buildFastApplyPrompt(repoDir, [
      { id: 'ai-1', route: '/', property: 'padding-left', before: '12px', requested: '24px', sourceLocation: 'src/Panel.tsx:4:6' },
    ])
    assert.deepEqual(hintedFiles, ['src/Panel.tsx'])
    assert.match(prompt, /Exact source hint: src\/Panel\.tsx:4:6/)
    assert.match(prompt, /4:       <button className=/)

    const retired = []
    const manager = createSourceApplyManager({
      stateDir,
      onApplied: async (_binding, ids) => { retired.push(...ids) },
      cliRunner: async () => {
        const source = await readFile(file, 'utf8')
        await writeFile(file, source.replace('"px-3"', '"px-6"'))
        return '{"appliedIds":["ai-1"],"skipped":[],"files":["src/Panel.tsx"]}'
      },
    })
    const job = await manager.startApply({ id: 'b3', source: repoDir }, [
      { id: 'dir-1', route: '/', property: 'padding', before: '16px', requested: '32px', sourceLocation: 'src/Panel.tsx:3:4' },
      { id: 'ai-1', route: '/', property: 'padding-left', before: '12px', requested: '24px', sourceLocation: 'src/Panel.tsx:4:6' },
    ])
    assert.equal(job.status, 'applying')
    assert.deepEqual(job.directAppliedIds, ['dir-1'])
    assert.equal(job.queuedCount, 1)

    for (let i = 0; i < 20; i++) {
      if (manager.getStatus('b3').status !== 'applying') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const done = manager.getStatus('b3')
    assert.equal(done.status, 'applied')
    assert.deepEqual(retired, ['dir-1', 'ai-1'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('inline text edit without sourceLocation finds file hint, records undoable history, and retires edit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'li-text-'))
  const stateDir = join(dir, '.state')
  const repoDir = join(dir, 'app')
  try {
    await mkdir(join(repoDir, 'src/components'), { recursive: true })
    const file = join(repoDir, 'src/components/Analytics.tsx')
    const initial = [
      'export function Analytics() {',
      '  return (',
      '    <section>',
      '      <p>Top sources driving traffic</p>',
      '    </section>',
      '  )',
      '}',
    ].join('\n')
    await writeFile(file, initial, 'utf8')

    const textEdit = {
      id: 'txt-1',
      route: '/',
      property: 'text',
      before: 'Top sources driving traffic',
      requested: 'Harry Potter',
      target: { kind: 'text', tag: 'div', slot: 'Text', id: null },
      component: { name: 'Text', prop: 'text' },
    }

    const { prompt, hintedFiles } = await buildFastApplyPrompt(repoDir, [textEdit])
    assert.deepEqual(hintedFiles, ['src/components/Analytics.tsx'])
    assert.match(prompt, /JSX text content/)
    assert.match(prompt, /Exact source hint: src\/components\/Analytics\.tsx:4/)
    assert.match(prompt, /Top sources driving traffic/)

    const retired = []
    const manager = createSourceApplyManager({
      stateDir,
      onApplied: async (_binding, ids) => { retired.push(...ids) },
      cliRunner: async () => {
        await writeFile(file, initial.replace('Top sources driving traffic', 'Harry Potter'), 'utf8')
        return JSON.stringify({ appliedIds: ['txt-1'], skipped: [], files: ['src/components/Analytics.tsx'] })
      },
    })

    const job = await manager.startApply({ id: 'b-text', source: repoDir }, [textEdit])
    assert.equal(job.status, 'applying')
    for (let i = 0; i < 20; i++) {
      if (manager.getStatus('b-text').status !== 'applying') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    const done = manager.getStatus('b-text')
    assert.equal(done.status, 'applied')
    assert.deepEqual(retired, ['txt-1'])
    assert.equal(done.snapshotIds.length, 1)

    const history = await listSnapshots(stateDir, 'b-text')
    assert.equal(history.length, 1)
    assert.deepEqual(history[0].editIds, ['txt-1'])
    assert.deepEqual(history[0].files, ['src/components/Analytics.tsx'])
    assert.equal(history[0].changes[0].property, 'text')
    assert.equal(history[0].changes[0].requested, 'Harry Potter')

    const undo = await popAndRestoreSnapshot(stateDir, 'b-text', repoDir, history[0].id)
    assert.deepEqual(undo.restoredFiles, ['src/components/Analytics.tsx'])
    assert.equal(await readFile(file, 'utf8'), initial)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('unhinted AI edit still records History entry and retires when CLI reports applied files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'li-unhinted-'))
  const stateDir = join(dir, '.state')
  const repoDir = join(dir, 'app')
  try {
    await mkdir(join(repoDir, 'src'), { recursive: true })
    const file = join(repoDir, 'src/Search.tsx')
    await writeFile(file, 'export const Search = () => <input placeholder="Find" />\n', 'utf8')

    const edit = {
      id: 'prop-1',
      route: '/apps',
      property: 'placeholder',
      before: 'Find',
      requested: 'Tan',
      target: { tag: 'input', slot: 'Search', id: null },
    }
    const retired = []
    const manager = createSourceApplyManager({
      stateDir,
      onApplied: async (_binding, ids) => { retired.push(...ids) },
      cliRunner: async () => {
        await writeFile(file, 'export const Search = () => <input placeholder="Tan" />\n', 'utf8')
        return JSON.stringify({ appliedIds: ['prop-1'], skipped: [], files: ['src/Search.tsx'] })
      },
    })

    await manager.startApply({ id: 'b-unhinted', source: repoDir }, [edit])
    for (let i = 0; i < 20; i++) {
      if (manager.getStatus('b-unhinted').status !== 'applying') break
      await new Promise(resolve => setTimeout(resolve, 20))
    }

    const done = manager.getStatus('b-unhinted')
    assert.equal(done.status, 'applied')
    assert.deepEqual(retired, ['prop-1'])
    const history = await listSnapshots(stateDir, 'b-unhinted')
    assert.equal(history.length, 1)
    assert.deepEqual(history[0].editIds, ['prop-1'])
    assert.deepEqual(history[0].files, ['src/Search.tsx'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('variantJournal retires applied edits even when seeded from edits.json before sqlite exists', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'li-seeded-'))
  const variantDir = join(dir, 'canvas')
  const repoDir = join(dir, 'app')
  try {
    await mkdir(variantDir, { recursive: true })
    await mkdir(join(repoDir, 'src'), { recursive: true })
    await tailwindFixture(repoDir)
    await writeFile(join(repoDir, 'src/Box.tsx'), 'export const Box = () => <div className="p-4">Hi</div>\n', 'utf8')
    await writeFile(join(variantDir, 'edits.json'), JSON.stringify({
      version: 1,
      revision: 3,
      edits: [{
        id: 'seed-1',
        route: '/',
        property: 'padding',
        before: '16px',
        requested: '24px',
        sourceLocation: 'src/Box.tsx:1:25',
      }],
    }), 'utf8')

    const journal = variantJournal(variantDir, 'original', { sourceRoot: repoDir })
    const result = await journal.handle({ type: 'applyToSource' })
    assert.equal(result.status, 'applied')
    assert.deepEqual(result.appliedIds, ['seed-1'])
    assert.equal(result.revision, 4)
    assert.equal(await journal.hasEdits(), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
