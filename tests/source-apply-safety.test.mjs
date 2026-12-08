import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parse } from '@babel/parser'
import {
  applyDirectSourceEdits,
  checkFastRefreshSafeModule,
  defaultProtectedUiPattern,
  isProtectedPath,
  parseSourceLocation,
} from '../source-direct-apply.mjs'
import { createSourceApplyManager, runFastCliApply } from '../source-apply-worker.mjs'
import { buildSourceHandoff, featureTemplateScope } from '../source-handoff.mjs'
import { createVariantJournal } from '../scripts/flow/variant-journal.mjs'
import { tailwindFixture } from './source-apply-fixture.mjs'

const parseTsx = code => parse(code, { sourceType: 'module', plugins: ['jsx', 'typescript'] })
const forbidCli = async () => { throw Error('FORBIDDEN: cliRunner must never be called') }

function withEnv(key, value, fn) {
  const prev = process.env[key]
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
  return Promise.resolve().then(fn).finally(() => {
    if (prev === undefined) delete process.env[key]
    else process.env[key] = prev
  })
}

async function makeWorkspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'li-safety-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateDir = join(dir, '.state')
  const repoDir = join(dir, 'app')
  await mkdir(join(repoDir, 'src'), { recursive: true })
  await tailwindFixture(repoDir)
  return { dir, stateDir, repoDir }
}

test('no-ai flags and INSPECTOR_NO_AI=1 never invoke cliRunner and denial wins over truthy overrides', async t => {
  const { stateDir, repoDir } = await makeWorkspace(t)
  const file = join(repoDir, 'src/Panel.tsx')
  const initial = [
    'export function Panel({ wide }: { wide: boolean }) {',
    '  return (',
    '    <section className="p-4">',
    '      <button className={wide ? "px-6" : "px-3"}>Go</button>',
    '    </section>',
    '  )',
    '}',
  ].join('\n')
  await writeFile(file, initial, 'utf8')

  const directEdit = { id: 'dir-1', route: '/', property: 'padding', before: '16px', requested: '24px', sourceLocation: 'src/Panel.tsx:3:4' }
  const dynamicEdit = { id: 'dyn-1', route: '/', property: 'padding-left', before: '12px', requested: '24px', sourceLocation: 'src/Panel.tsx:4:6' }

  // 1. Manager allowAiFallback: false beats truthy options and binding
  const mgrDisabled = createSourceApplyManager({ stateDir, cliRunner: forbidCli, allowAiFallback: false })
  const res1 = await mgrDisabled.startApply(
    { id: 'b1', source: repoDir, allowAiFallback: true },
    [directEdit, dynamicEdit],
    { allowAiFallback: true },
  )
  assert.equal(res1.status, 'applied')
  assert.deepEqual(res1.appliedIds, ['dir-1'])
  assert.deepEqual(res1.aiAppliedIds, [])
  assert.deepEqual(res1.skipped, [{ id: 'dyn-1', reason: 'dynamic-classname-expression (ai-fallback-disabled)' }])

  // 2. Options allowAiFallback: false beats truthy manager and binding
  const mgrEnabled = createSourceApplyManager({ stateDir, cliRunner: forbidCli, allowAiFallback: true })
  const res2 = await mgrEnabled.startApply(
    { id: 'b2', source: repoDir, allowAiFallback: true },
    [dynamicEdit],
    { allowAiFallback: false },
  )
  assert.equal(res2.status, 'applied')
  assert.deepEqual(res2.appliedIds, [])
  assert.deepEqual(res2.skipped, [{ id: 'dyn-1', reason: 'dynamic-classname-expression (ai-fallback-disabled)' }])

  // 3. Binding allowAiFallback: false beats truthy manager and options
  const res3 = await mgrEnabled.startApply(
    { id: 'b3', source: repoDir, allowAiFallback: false },
    [dynamicEdit],
    { allowAiFallback: true },
  )
  assert.equal(res3.status, 'applied')
  assert.deepEqual(res3.skipped, [{ id: 'dyn-1', reason: 'dynamic-classname-expression (ai-fallback-disabled)' }])

  // 4. INSPECTOR_NO_AI=1 beats all truthy flags on manager, options, binding, and runFastCliApply directly
  await withEnv('INSPECTOR_NO_AI', '1', async () => {
    const res4 = await mgrEnabled.startApply(
      { id: 'b4', source: repoDir, allowAiFallback: true },
      [dynamicEdit],
      { allowAiFallback: true },
    )
    assert.equal(res4.status, 'applied')
    assert.deepEqual(res4.appliedIds, [])
    assert.deepEqual(res4.skipped, [{ id: 'dyn-1', reason: 'dynamic-classname-expression (ai-fallback-disabled)' }])

    const directCli = await runFastCliApply(repoDir, [dynamicEdit], { stateDir, bindingId: 'b4', cliRunner: forbidCli, allowAiFallback: true })
    assert.equal(directCli.ok, false)
    assert.equal(directCli.error, 'AI fallback disabled')
  })

  const explicitOff = await runFastCliApply(repoDir, [dynamicEdit], { stateDir, bindingId: 'b5', cliRunner: forbidCli, allowAiFallback: false })
  assert.equal(explicitOff.ok, false)
  assert.equal(explicitOff.error, 'AI fallback disabled')
})

test('createVariantJournal respects allowAiFallback and INSPECTOR_NO_AI=1 without calling cliRunner', async t => {
  const { dir, repoDir } = await makeWorkspace(t)
  await writeFile(join(repoDir, 'src/View.tsx'), 'export const View = ({ x }: { x: boolean }) => <div className={x ? "p-2" : "p-4"}>Hi</div>\n')

  const variantA = join(dir, 'variant-a')
  const variantB = join(dir, 'variant-b')
  await mkdir(variantA, { recursive: true })
  await mkdir(variantB, { recursive: true })
  const seed = JSON.stringify({
    version: 1,
    revision: 1,
    edits: [{ id: 'e-dyn', route: '/', property: 'padding', before: '8px', requested: '24px', sourceLocation: 'src/View.tsx:1:47' }],
  })
  await writeFile(join(variantA, 'edits.json'), seed)
  await writeFile(join(variantB, 'edits.json'), seed)

  const journalA = createVariantJournal(variantA, 'orig-a', { sourceRoot: repoDir, allowAiFallback: false, cliRunner: forbidCli })
  const resA = await journalA.handle({ type: 'applyToSource' })
  assert.equal(resA.status, 'applied')
  assert.deepEqual(resA.appliedIds, [])
  assert.deepEqual(resA.skipped, [{ id: 'e-dyn', reason: 'dynamic-classname-expression (ai-fallback-disabled)' }])

  await withEnv('INSPECTOR_NO_AI', '1', async () => {
    const journalB = createVariantJournal(variantB, 'orig-b', { sourceRoot: repoDir, cliRunner: forbidCli })
    const resB = await journalB.handle({ type: 'applyToSource' })
    assert.equal(resB.status, 'applied')
    assert.deepEqual(resB.appliedIds, [])
    assert.deepEqual(resB.skipped, [{ id: 'e-dyn', reason: 'dynamic-classname-expression (ai-fallback-disabled)' }])
  })
})

test('protected shared UI roots and symlinked protectedDirs are terminal and never invoke cliRunner even with AI enabled', async t => {
  const { dir, stateDir, repoDir } = await makeWorkspace(t)
  const paths = [
    'src/components/ui/Button.tsx',
    'packages/ui/Card.tsx',
    'lib/ui-components/Input.tsx',
    'src/components-common/Modal.tsx',
  ]
  for (const rel of paths) {
    await mkdir(join(repoDir, rel, '..'), { recursive: true })
    await writeFile(join(repoDir, rel), 'export const Item = () => <div className="p-2" />\n')
    assert.equal(defaultProtectedUiPattern.test(rel), true, rel)
    assert.equal(isProtectedPath(repoDir, join(repoDir, rel)), true, rel)
  }

  // Custom protectedDir inside repo + symlink pointing into an external protectedDir
  const customKit = join(repoDir, 'src/design-kit')
  const externalKit = join(dir, 'external-kit')
  await mkdir(customKit, { recursive: true })
  await mkdir(externalKit, { recursive: true })
  await writeFile(join(customKit, 'Badge.tsx'), 'export const Badge = () => <span className="p-1" />\n')
  await writeFile(join(externalKit, 'Chip.tsx'), 'export const Chip = () => <span className="p-1" />\n')
  await symlink(join(externalKit, 'Chip.tsx'), join(repoDir, 'src/ChipAlias.tsx'))
  await symlink(join(repoDir, 'packages/ui/Card.tsx'), join(repoDir, 'src/CardAlias.tsx'))

  assert.equal(isProtectedPath(repoDir, join(repoDir, 'src/design-kit/Badge.tsx'), ['src/design-kit']), true)
  assert.equal(isProtectedPath(repoDir, join(repoDir, 'src/ChipAlias.tsx'), [externalKit]), true)
  assert.equal(isProtectedPath(repoDir, join(repoDir, 'src/CardAlias.tsx')), true)
  assert.equal(isProtectedPath(repoDir, join(repoDir, 'src/Feature.tsx'), ['src/design-kit', externalKit]), false)

  const edits = [
    ...paths.map((rel, i) => ({ id: `ui-${i}`, route: '/', property: 'padding', requested: '16px', sourceLocation: `${rel}:1:26` })),
    { id: 'custom-dir', route: '/', property: 'padding', requested: '16px', sourceLocation: 'src/design-kit/Badge.tsx:1:27' },
    { id: 'symlink-ext', route: '/', property: 'padding', requested: '16px', sourceLocation: 'src/ChipAlias.tsx:1:26' },
    { id: 'symlink-ui', route: '/', property: 'padding', requested: '16px', sourceLocation: 'src/CardAlias.tsx:1:26' },
  ]

  // Direct apply marks every protected fallback item terminal: true
  const direct = await applyDirectSourceEdits(repoDir, edits, {
    stateDir, bindingId: 'prot-direct', protectedDirs: ['src/design-kit', externalKit],
  })
  assert.deepEqual(direct.applied, [])
  assert.equal(direct.fallback.length, edits.length)
  for (const item of direct.fallback) {
    assert.equal(item.terminal, true, `${item.edit.id} should be terminal`)
    assert.ok(item.reason === 'shared-ui-primitive' || item.reason === 'protected-root', item.reason)
  }

  // Manager with allowAiFallback: true STILL never calls cliRunner for any protected refusal!
  const manager = createSourceApplyManager({ stateDir, cliRunner: forbidCli, allowAiFallback: true })
  const job = await manager.startApply(
    { id: 'prot-mgr', source: repoDir, protectedDirs: ['src/design-kit', externalKit], allowAiFallback: true },
    edits,
    { allowAiFallback: true },
  )
  assert.equal(job.status, 'applied')
  assert.deepEqual(job.appliedIds, [])
  assert.equal(job.skipped.length, edits.length)
})

test('checkFastRefreshSafeModule accepts component-only files and flags roots, hooks, and non-component exports', async t => {
  assert.deepEqual(checkFastRefreshSafeModule(parseTsx(`
    import { memo, forwardRef } from 'react'
    export type Props = { title: string }
    const helper = (x: number) => x + 1
    export function Card({ title }: Props) { return <div>{title}{helper(1)}</div> }
    export const Badge = () => <span />
    export const MemoCard = memo(Card)
    export const RefBtn = forwardRef((_p, ref) => <button ref={ref} />)
    export default function Page() { return <Card title="ok" /> }
  `)), { safe: true })

  assert.equal(checkFastRefreshSafeModule(parseTsx(`
    import { createRoot } from 'react-dom/client'
    createRoot(document.getElementById('root')!).render(<App />)
  `)).safe, false)

  assert.equal(checkFastRefreshSafeModule(parseTsx(`
    import ReactDOM from 'react-dom'
    ReactDOM.render(<App />, document.body)
  `)).safe, false)

  assert.equal(checkFastRefreshSafeModule(parseTsx(`
    export function useFoo() { return 42 }
    export function Card() { return <div /> }
  `)).safe, false)

  assert.equal(checkFastRefreshSafeModule(parseTsx(`
    export const FOO = 1
    export function Card() { return <div /> }
  `)).safe, false)

  assert.equal(checkFastRefreshSafeModule(parseTsx(`
    const CONFIG = { dark: true }
    export { CONFIG }
  `)).safe, false)

  // Verify default createSourceApplyManager blocks mixed-export modules as a terminal skip (even with AI enabled)
  const { stateDir, repoDir } = await makeWorkspace(t)
  const file = join(repoDir, 'src/Mixed.tsx')
  const original = 'export const FOO = 1\nexport const Card = () => <div className="p-4">Hi</div>\n'
  await writeFile(file, original)
  const edit = { id: 'fr-1', property: 'padding', requested: '24px', sourceLocation: 'src/Mixed.tsx:2:26' }
  let cliCalled = false
  const manager = createSourceApplyManager({
    stateDir,
    allowAiFallback: true,
    cliRunner: async () => { cliCalled = true; throw Error('cliRunner must not be called for unsafe Fast Refresh modules') },
  })
  const blocked = await manager.startApply({ id: 'fr', source: repoDir }, [edit])
  assert.equal(cliCalled, false)
  assert.deepEqual(blocked.appliedIds, [])
  assert.match(blocked.skipped[0].reason, /fast-refresh-unsafe/)
  assert.equal(await readFile(file, 'utf8'), original)
})

test('variantJournal honors per-request allowAiFallback: false and text fallback stops on protected-only matches', async t => {
  const { stateDir, repoDir } = await makeWorkspace(t)
  await mkdir(stateDir, { recursive: true })
  await mkdir(join(repoDir, 'src/components/ui'), { recursive: true })
  await writeFile(join(repoDir, 'src/components/ui/SecretLabel.tsx'), 'export const SecretLabel = () => <span>UniqueSharedText</span>\n')
  await writeFile(join(repoDir, 'src/Page.tsx'), 'export const Page = () => <div className={cls}>Hello</div>\n')

  let cliCalled = false
  await writeFile(join(stateDir, 'edits.json'), JSON.stringify({
    version: 1, revision: 1,
    edits: [{
      id: 'vj-deny-1', route: '/', target: { tag: 'div', id: 'box', slot: null, sourceLocation: 'src/Page.tsx:1:26' },
      property: 'padding', before: '8px', requested: '24px', observed: '24px', restore: 'unique',
    }],
  }))
  const journal = createVariantJournal(stateDir, 'vj-req-deny', {
    sourceRoot: repoDir,
    allowAiFallback: true,
    cliRunner: async () => { cliCalled = true; throw Error('cliRunner must not be called') },
  })
  const res = await journal.handle({ type: 'applyToSource', allowAiFallback: false })
  assert.equal(cliCalled, false)
  assert.equal(res.status, 'applied')
  assert.match(res.skipped[0].reason, /ai-fallback-disabled/)

  // Text edit matching ONLY a protected shared primitive stops before cliRunner
  const textRes = await runFastCliApply(repoDir, [{
    id: 'txt-prot', route: '/', property: 'text', before: 'UniqueSharedText', requested: 'Changed',
    target: { kind: 'text', tag: 'span' },
  }], {
    stateDir, bindingId: 'tp', allowAiFallback: true,
    cliRunner: async () => { cliCalled = true; throw Error('cliRunner must not be called for protected-only text hints') },
  })
  assert.equal(cliCalled, false)
  assert.equal(textRes.ok, true)
  assert.deepEqual(textRes.appliedIds, [])
  assert.equal(textRes.skipped[0].reason, 'shared-ui-primitive')
})

test('sourceColumnBase converts 1-based column once and expectedTag guards JSX opening tag', async t => {
  assert.deepEqual(parseSourceLocation('src/Card.tsx:2:5', 0), { file: 'src/Card.tsx', line: 2, column: 5 })
  assert.deepEqual(parseSourceLocation('src/Card.tsx:2:5', 1), { file: 'src/Card.tsx', line: 2, column: 4 })
  assert.equal(parseSourceLocation('src/Card.tsx:2:0', 1), null)

  const { stateDir, repoDir } = await makeWorkspace(t)
  const file = join(repoDir, 'src/Card.tsx')
  // Line 2 has `<div` starting at 0-based column 2 (1-based column 3).
  await writeFile(file, 'export const Card = () => (\n  <div className="p-4">Hi</div>\n)\n')

  const mismatch = await applyDirectSourceEdits(repoDir, [{
    id: 'tag-bad', property: 'padding', requested: '24px',
    sourceLocation: 'src/Card.tsx:2:3', sourceColumnBase: 1, target: { expectedTag: 'button' },
  }], { stateDir, bindingId: 'col-tag' })
  assert.deepEqual(mismatch.applied, [])
  assert.equal(mismatch.fallback[0].reason, 'jsx-tag-mismatch')

  const ok = await applyDirectSourceEdits(repoDir, [{
    id: 'tag-ok', property: 'padding', requested: '24px',
    sourceLocation: 'src/Card.tsx:2:3', sourceColumnBase: 1, target: { expectedTag: 'div' },
  }], { stateDir, bindingId: 'col-tag' })
  assert.equal(ok.applied.length, 1)
  assert.match(await readFile(file, 'utf8'), /p-6/)
})

test('direct Tailwind apply refuses a reordered button when its literal id, slot, or target key conflicts', async t => {
  const { stateDir, repoDir } = await makeWorkspace(t)
  const file = join(repoDir, 'src/Actions.tsx')
  const save = '  <button id="save" data-slot={slot} className="p-2">Save</button>'
  const cancel = '  <button id="cancel" data-slot={"secondary"} data-inspector-target="cancel" className="p-2">Cancel</button>'
  const source = (first, second) => ['export const Actions = ({ slot }) => <>', first, second, '</>'].join('\n')
  await writeFile(file, source(save, cancel))
  const target = { expectedTag: 'button', sourceLocation: 'src/Actions.tsx:2:2' }
  const edits = Object.entries({ id: 'save', slot: 'primary', key: 'save' }).map(([field, value]) => ({
    id: field, target: { ...target, [field]: value }, property: 'padding', before: '8px', requested: '24px',
  }))

  const reordered = source(cancel, save)
  await writeFile(file, reordered)
  const options = { stateDir, bindingId: 'actions' }
  const result = await applyDirectSourceEdits(repoDir, edits, options)
  assert.deepEqual(result.applied, [])
  assert.deepEqual(result.fallback, edits.map(edit => ({ edit, reason: 'jsx-target-mismatch' })))
  assert.ok(result.fallback.every(item => item.terminal))
  assert.equal(result.snapshotId, null)
  assert.equal(await readFile(file, 'utf8'), reordered)

  // The correct button's slot is dynamic and its target key is supplied at runtime.
  const selected = { ...edits[0], target: { ...target, id: 'save', slot: 'primary', key: 'save', sourceLocation: 'src/Actions.tsx:3:2' } }
  const retry = await applyDirectSourceEdits(repoDir, [selected], options)
  assert.deepEqual(retry.applied, [selected])
  assert.equal(await readFile(file, 'utf8'), source(cancel, save.replace('p-2', 'p-6')))
})

test('buildSourceHandoff preserves valid sourceLocation and strips malformed or traversal paths', () => {
  const binding = { id: 'fixture', origin: 'http://127.0.0.1:5173', source: '/example/worktree' }
  const makeEdit = (id, target, extra = {}) => ({
    id, intent: featureTemplateScope, route: '/', target: { tag: 'div', slot: null, ...target },
    restore: 'unique', property: 'padding', requested: '16px', before: '8px', observed: '16px', ...extra,
  })
  const handoff = buildSourceHandoff(binding, {
    revision: 1,
    edits: [
      makeEdit('valid-target', { sourceLocation: 'src/Card.tsx:12:4' }),
      makeEdit('valid-top', {}, { sourceLocation: 'src/Button.jsx:7' }),
      makeEdit('traversal', { sourceLocation: '../secret.tsx:1:0' }),
      makeEdit('absolute', { sourceLocation: '/etc/Card.tsx:1:0' }),
      makeEdit('bad-ext', { sourceLocation: 'src/Card.css:10' }),
      makeEdit('too-long', { sourceLocation: `${'a'.repeat(260)}.tsx:1` }),
    ],
  })
  const byId = Object.fromEntries(handoff.operations.map(op => [op.id, op.changes[0].target]))
  assert.equal(byId['valid-target'].sourceLocation, 'src/Card.tsx:12:4')
  assert.equal(byId['valid-top'].sourceLocation, 'src/Button.jsx:7')
  assert.equal('sourceLocation' in byId.traversal, false)
  assert.equal('sourceLocation' in byId.absolute, false)
  assert.equal('sourceLocation' in byId['bad-ext'], false)
  assert.equal('sourceLocation' in byId['too-long'], false)
})
