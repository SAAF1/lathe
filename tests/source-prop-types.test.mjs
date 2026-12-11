import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { applyComponentPropEdit, inspectComponentCallSite } from '../source-prop-apply.mjs'
import { createPropTypesClient, createPropTypesRegistry, curateTypeProps } from '../source-prop-types.mjs'
import { popAndRestoreSnapshot } from '../source-snapshots.mjs'
import { loadPageModules } from './support/source-locator-fixture.mjs'
import { locateLineCol, makeWorkspace } from './support/source-prop-fixture.mjs'

const workerPath = new URL('../source-prop-types-worker.mjs', import.meta.url).pathname
// Real TypeScript comes from a disposable fixture's node_modules (typescript, @types/react, csstype).
const typeModules = process.env.LATHE_TS_MODULES || '/tmp/lathe-ab-props-proof/node_modules'
const typesReady = ['typescript', '@types/react', 'csstype'].every(name => existsSync(join(typeModules, name, 'package.json')))
const skipTypes = !typesReady && 'TypeScript fixture modules not present at ' + typeModules
const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
const until = async (check, ms = 3000) => {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw Error('condition not met')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

async function workspace(files) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lathe-prop-types-')))
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  return dir
}

// Fake workers exercise the lifecycle without TypeScript: echo, hang, or crash depending on the file name.
const fakeWorker = `process.on('message', m => {
  if (m.file === 'hang') return
  if (m.file === 'crash') process.exit(3)
  process.send({ id: m.id, value: { available: true, tag: 'X', props: [], pid: process.pid } })
})
process.on('disconnect', () => process.exit(0))
`

test('the TypeScript worker starts lazily, recovers from a timeout and a crash, and exits when idle or disposed', async () => {
  const dir = await workspace({ 'fake-worker.mjs': fakeWorker })
  const client = createPropTypesClient({ appRoot: dir, workerPath: join(dir, 'fake-worker.mjs'), timeoutMs: 300, idleMs: 150 })
  try {
    assert.equal(client.pid, null, 'nothing runs before the first lookup')
    const first = await client.query({ file: 'a', line: 1, column: 0 })
    assert.equal(first.available, true)
    const firstPid = first.pid
    assert.equal(client.pid, firstPid)

    assert.deepEqual(await client.query({ file: 'hang', line: 1, column: 0 }), { available: false, reason: 'typescript-timeout' })
    await until(() => !alive(firstPid))
    const second = await client.query({ file: 'b', line: 1, column: 0 })
    assert.notEqual(second.pid, firstPid, 'a stuck worker is replaced')

    assert.deepEqual(await client.query({ file: 'crash', line: 1, column: 0 }), { available: false, reason: 'typescript-worker-exited' })
    const third = await client.query({ file: 'c', line: 1, column: 0 })
    assert.equal(third.available, true, 'the next lookup after a crash starts a fresh worker')

    await until(() => client.pid === null && !alive(third.pid), 2000)
    const fourth = await client.query({ file: 'd', line: 1, column: 0 })
    client.dispose()
    await until(() => !alive(fourth.pid))
    assert.deepEqual(await client.query({ file: 'e', line: 1, column: 0 }), { available: false, reason: 'typescript-worker-closed' })
  } finally {
    client.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('the real worker reports missing TypeScript and exits when the helper channel closes', async () => {
  const dir = await workspace({ 'package.json': '{}', 'src/App.tsx': 'export const App = () => <div />\n', 'tsconfig.json': '{}' })
  const registry = createPropTypesRegistry()
  try {
    const options = registry.optionsFor({ id: 'one', origin: 'http://127.0.0.1:5999', source: dir })
    assert.deepEqual(await options({ file: join(dir, 'src/App.tsx'), line: 1, column: 25 }), { available: false, reason: 'typescript-not-installed' })
    const child = fork(workerPath, [dir, dir], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    await new Promise(resolve => child.once('spawn', resolve))
    const exited = new Promise(resolve => child.once('exit', resolve))
    child.disconnect()
    assert.equal(await exited, 0)
  } finally {
    registry.disposeAll()
    await rm(dir, { recursive: true, force: true })
  }
})

test('without TypeScript, catalog components and unknown packages behave exactly as before', async () => {
  const page = `import { Button } from '../components/ui/button'\nimport { Chip } from 'some-kit'\nexport function Page() {\n  return <div><Button variant="outline">Save</Button><Chip tone="a" /></div>\n}\n`
  const ws = await makeWorkspace({ 'package.json': '{}', 'tsconfig.json': '{}', 'src/pages/Page.tsx': page })
  const registry = createPropTypesRegistry()
  try {
    const typeOptions = registry.optionsFor({ id: 'p', origin: 'o', source: ws.repoRoot })
    const button = { file: 'src/pages/Page.tsx', ...locateLineCol(page, '<Button'), componentName: 'Button' }
    const plain = await inspectComponentCallSite(ws.repoRoot, button)
    assert.equal(plain.ok, true, JSON.stringify(plain))
    assert.deepEqual(await inspectComponentCallSite(ws.repoRoot, button, { typeOptions }), plain)
    const chip = { file: 'src/pages/Page.tsx', ...locateLineCol(page, '<Chip'), componentName: 'Chip' }
    const unknown = await inspectComponentCallSite(ws.repoRoot, chip)
    assert.equal(unknown.reason, 'unverified-component-options')
    assert.deepEqual(await inspectComponentCallSite(ws.repoRoot, chip, { typeOptions }), unknown)
  } finally {
    registry.disposeAll()
    await ws.cleanup()
  }
})

test('curation keeps design props only and caps the list', () => {
  const props = [
    ...['onPress', 'aria-x', 'data-state', 'iconProps', 'disableElevation', 'centerRipple', 'sx', 'slotProps', 'disabled', 'loading', 'as']
      .map(name => ({ name, kind: 'boolean', options: [true, false] })),
    { name: 'block', kind: 'boolean', options: [true, false] },
    ...Array.from({ length: 14 }, (_, i) => ({ name: 'axis' + i, kind: 'enum', options: ['a', 'b'] })),
  ]
  const curated = curateTypeProps({ available: true, tag: 'X', props })
  assert.equal(Object.keys(curated.options).length, 12)
  assert.ok(Object.keys(curated.options).every(name => name.startsWith('axis')), 'string choices come first')
  assert.deepEqual(Object.keys(curateTypeProps({ available: true, tag: 'X', props: props.slice(0, 12) }).options), ['block'])
  const text = ['label', 'name', 'label', 'className', 'aria-label', 'onTitle', 'title']
  assert.deepEqual(curateTypeProps({ available: true, tag: 'X', props, text }).text, ['label', 'title'], 'free text skips noise, dedupes, and is not capped with options')
})

test('React 19 dropdowns need a unique, non-repeated, root-host call site', async () => {
  const ui = await loadPageModules()
  const unique = { located: true, mode: 'props-only', sourcePath: 'src/pages/Dashboard.tsx', tag: 'Button', line: 12, column: 9, columnBase: 1, hop: 3, ambiguous: false, inMap: false }
  assert.deepEqual(JSON.parse(JSON.stringify(ui.remoteSource.callSite(unique))),
    { file: 'src/pages/Dashboard.tsx', line: 12, column: 9, columnBase: 1, componentName: 'Button' })
  for (const refused of [
    { ...unique, ambiguous: true },
    { ...unique, inMap: true },
    { ...unique, hop: 0 },
    { ...unique, tag: 'button' },
    { ...unique, sourcePath: '../outside.tsx' },
    { located: false, reason: 'inner-library-element', hop: 2 },
  ]) assert.equal(ui.remoteSource.callSite(refused), null, JSON.stringify(refused))
})

// A monorepo app whose nearest tsconfig (not the root one) includes a module augmentation of a node_modules kit.
const kitTypes = `import * as React from 'react'
export interface ButtonVariantOverrides {}
export enum LegacyEnum { Alpha = 'alpha', Beta = 'beta' }
export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'solid' | 'ghost' | keyof ButtonVariantOverrides
  tone?: 'neutral' | 'brand'
  legacyEnum?: LegacyEnum
  size?: 'sm' | 'md' | 'lg'
  block?: boolean
  disabled?: boolean
  loading?: boolean
  disableRipple?: boolean
  centerRipple?: boolean
  onPress?: () => void
  slotProps?: { root?: boolean }
  'data-state'?: 'open' | 'closed'
  label?: string
}
export declare function Button(props: ButtonProps): React.JSX.Element
export interface FieldProps extends React.HTMLAttributes<HTMLDivElement> {
  label?: React.ReactNode
  placeholder?: string
  tone?: 'quiet' | 'loud'
  hint?: 'auto' | (string & {})
  loose?: any
  mixed?: 'auto' | string
  name?: string
  trackingCode?: string
  note?: string
  count?: number
}
export declare function Field(props: FieldProps): React.JSX.Element
export declare function Caption(props: { text: string }): React.JSX.Element
export declare function Many(props: { ${Array.from({ length: 14 }, (_, i) => `axis${i}?: 'a' | 'b'`).join('; ')} }): React.JSX.Element
`
const pageSource = `import { Button as KitButton, Many } from 'ui-kit'
import { Button } from './local/Button'

export function Page({ items }: { items: string[] }) {
  return (
    <main>
      <KitButton variant="solid">Save</KitButton>
      <Button kind="primary">Local</Button>
      <Many />
      <div hidden>Plain</div>
      {items.map(item => <KitButton key={item} variant="ghost">{item}</KitButton>)}
    </main>
  )
}
`

async function typedWorkspace() {
  const dir = await workspace({
    'package.json': '{"private":true,"workspaces":["packages/*"]}',
    'tsconfig.json': '{"files":[]}',
    'node_modules/ui-kit/package.json': '{"name":"ui-kit","types":"index.d.ts"}',
    'node_modules/ui-kit/index.d.ts': kitTypes,
    'node_modules/ui-kit/Button.tsx': 'export const Button = () => <button className="kit" />\n',
    'packages/app/package.json': '{"name":"app"}',
    'packages/app/tsconfig.json': JSON.stringify({ compilerOptions: { target: 'es2022', jsx: 'react-jsx', module: 'esnext', moduleResolution: 'bundler', strict: true, skipLibCheck: true, noEmit: true }, include: ['src'] }),
    'packages/app/src/theme.d.ts': `import 'ui-kit'\ndeclare module 'ui-kit' {\n  interface ButtonVariantOverrides { dashed: true }\n}\n`,
    'packages/app/src/local/Button.tsx': `export function Button({ kind }: { kind?: 'primary' | 'secondary'; children?: React.ReactNode }) {\n  return <button data-kind={kind} />\n}\n`,
    'packages/app/src/Page.tsx': pageSource,
  })
  for (const name of ['typescript', '@types/react', 'csstype']) {
    await mkdir(dirname(join(dir, 'node_modules', name)), { recursive: true })
    await symlink(join(typeModules, name), join(dir, 'node_modules', name))
  }
  const app = join(dir, 'packages/app')
  const stateDir = join(dir, '.state')
  await mkdir(stateDir)
  return { dir, app, stateDir, file: join(app, 'src/Page.tsx') }
}

const position = (source, needle, nth = 0) => {
  let index = -1
  for (let i = 0; i <= nth; i++) index = source.indexOf(needle, index + 1)
  const before = source.slice(0, index).split('\n')
  return { line: before.length, column: before.at(-1).length }
}

test('TypeScript reads the real call site: aliases, nearest tsconfig, augmentations and curated visual props', { skip: skipTypes, timeout: 60_000 }, async () => {
  const ws = await typedWorkspace()
  const registry = createPropTypesRegistry()
  const options = registry.optionsFor({ id: 'typed', origin: 'http://127.0.0.1:5998', source: ws.app, repoRoot: ws.dir })
  try {
    const at = (needle, nth) => options({ file: ws.file, ...position(pageSource, needle, nth) })
    const kit = await at('<KitButton')
    assert.equal(kit.tag, 'KitButton')
    assert.deepEqual(kit.options, { variant: ['solid', 'ghost', 'dashed'], tone: ['neutral', 'brand'], size: ['sm', 'md', 'lg'], block: [true, false] })
    assert.equal(kit.options.legacyEnum, undefined, 'P1-2: TypeScript string enums are not offered as plain strings')
    assert.deepEqual((await at('<Button')).options, { kind: ['primary', 'secondary'] }, 'the local Button is not confused with the kit Button')
    assert.equal(Object.keys((await at('<Many')).options).length, 12)
    assert.deepEqual((await at('<div')).options, {}, 'DOM attributes from React typings are never offered')

    // Editing the augmentation refreshes the cached program.
    const theme = join(ws.app, 'src/theme.d.ts')
    await writeFile(theme, (await readFile(theme, 'utf8')).replace('dashed: true', 'dashed: true; outline: true'))
    const later = new Date(Date.now() + 5000)
    await utimes(theme, later, later)
    assert.deepEqual((await at('<KitButton')).options.variant, ['solid', 'ghost', 'dashed', 'outline'])

    const client = registry.forBinding({ id: 'typed', origin: 'http://127.0.0.1:5998', source: ws.app, repoRoot: ws.dir })
    assert.equal((await client.query({ file: join(ws.dir, 'node_modules/ui-kit/Button.tsx'), line: 1, column: 27 })).reason, 'invalid-file-path')

    // P1-1: Vite-style solution tsconfig.json (files: [], references: ["./tsconfig.app.json"]) follows references
    // so path aliases and module augmentations stay intact, and an uncovered file returns available: false.
    await writeFile(join(ws.app, 'tsconfig.app.json'), JSON.stringify({
      compilerOptions: { jsx: 'react-jsx', module: 'esnext', moduleResolution: 'bundler', strict: true, skipLibCheck: true, noEmit: true, paths: { '@/*': ['./src/*'] } },
      include: ['src'],
    }))
    await writeFile(join(ws.app, 'tsconfig.json'), JSON.stringify({ files: [], references: [{ path: './tsconfig.app.json' }] }))
    const aliasedPage = pageSource.replace('./local/Button', '@/local/Button')
    await writeFile(ws.file, aliasedPage)
    const evenLater = new Date(Date.now() + 10000)
    await utimes(join(ws.app, 'tsconfig.json'), evenLater, evenLater)
    await utimes(ws.file, evenLater, evenLater)
    const afterRef = await options({ file: ws.file, ...position(aliasedPage, '<KitButton') })
    assert.deepEqual(afterRef.options.variant, ['solid', 'ghost', 'dashed', 'outline'], 'solution tsconfig follows tsconfig.app.json references')
    const afterAlias = await options({ file: ws.file, ...position(aliasedPage, '<Button') })
    assert.deepEqual(afterAlias.options, { kind: ['primary', 'secondary'] }, '@/ path alias resolves via tsconfig.app.json')
    const outsideSrc = join(ws.app, 'outside.tsx')
    await writeFile(outsideSrc, 'export const X = () => <div />\n')
    assert.equal((await options({ file: outsideSrc, line: 1, column: 23 })).available, false, 'files outside every tsconfig return available: false')
  } finally {
    registry.disposeAll()
    await rm(ws.dir, { recursive: true, force: true })
  }
})

test('TypeScript-only options edit the app call site, write unknown booleans explicitly, and Undo byte for byte', { skip: skipTypes, timeout: 60_000 }, async () => {
  const ws = await typedWorkspace()
  const registry = createPropTypesRegistry()
  const typeOptions = registry.optionsFor({ id: 'typed', origin: 'http://127.0.0.1:5997', source: ws.app, repoRoot: ws.dir })
  const snapshot = { stateDir: ws.stateDir, bindingId: 'typed', typeOptions, requireFileHash: true }
  try {
    const kit = { file: 'src/Page.tsx', ...position(pageSource, '<KitButton'), column: position(pageSource, '<KitButton').column + 1, componentName: 'KitButton' }
    const inspected = await inspectComponentCallSite(ws.app, kit, { typeOptions })
    assert.equal(inspected.ok, true, JSON.stringify(inspected))
    assert.deepEqual(inspected.definition, { name: 'KitButton', source: 'typescript', typed: true })
    assert.deepEqual(Object.keys(inspected.props).sort(), ['block', 'size', 'tone', 'variant'])
    assert.equal(inspected.props.variant.value, 'solid')
    assert.equal(inspected.props.block.defaultValue, undefined, 'TypeScript does not know runtime defaults')

    const variant = await applyComponentPropEdit(ws.app, { ...kit, fileSha256: inspected.fileSha256, prop: 'variant', authored: 'present', before: 'solid', requested: 'dashed' }, snapshot)
    assert.equal(variant.applied, true, JSON.stringify(variant))
    const block = await applyComponentPropEdit(ws.app, { ...kit, fileSha256: variant.fileSha256, prop: 'block', authored: 'omitted', requested: false }, snapshot)
    assert.equal(block.authored, 'present')
    const edited = await readFile(ws.file, 'utf8')
    assert.equal(edited, pageSource.replace('<KitButton variant="solid">', '<KitButton variant="dashed" block={false}>'))
    const on = await applyComponentPropEdit(ws.app, { ...kit, fileSha256: block.fileSha256, prop: 'block', authored: 'present', before: false, requested: true }, snapshot)
    assert.ok((await readFile(ws.file, 'utf8')).includes('<KitButton variant="dashed" block={true}>'))
    const off = await applyComponentPropEdit(ws.app, { ...kit, fileSha256: on.fileSha256, prop: 'block', authored: 'present', before: true, requested: false }, snapshot)
    assert.equal(off.authored, 'present', 'false is written, never removed, when the default is unknown')
    assert.ok((await readFile(ws.file, 'utf8')).includes('<KitButton variant="dashed" block={false}>'))

    assert.equal((await applyComponentPropEdit(ws.app, { ...kit, fileSha256: off.fileSha256, prop: 'variant', authored: 'present', before: 'dashed', requested: 'chrome' }, snapshot)).reason, 'invalid-prop-option')
    assert.equal((await applyComponentPropEdit(ws.app, { ...kit, fileSha256: off.fileSha256, prop: 'disabled', authored: 'omitted', requested: true }, snapshot)).reason, 'unsupported-prop')
    for (const result of [off, on, block, variant]) await popAndRestoreSnapshot(ws.stateDir, 'typed', ws.app, result.snapshotId)
    assert.equal(await readFile(ws.file, 'utf8'), pageSource)
  } finally {
    registry.disposeAll()
    await rm(ws.dir, { recursive: true, force: true })
  }
})

test('TypeScript options never unlock .map() rows or writes into node_modules', { skip: skipTypes, timeout: 60_000 }, async () => {
  const ws = await typedWorkspace()
  const registry = createPropTypesRegistry()
  const typeOptions = registry.optionsFor({ id: 'typed', origin: 'http://127.0.0.1:5996', source: ws.dir })
  const snapshot = { stateDir: ws.stateDir, bindingId: 'typed', typeOptions }
  try {
    const rowAt = position(pageSource, '<KitButton key')
    const row = { file: 'packages/app/src/Page.tsx', line: rowAt.line, column: rowAt.column + 1, componentName: 'KitButton' }
    const inspected = await inspectComponentCallSite(ws.dir, row, { typeOptions })
    assert.equal(inspected.reason, 'inside-repeated-map')
    assert.deepEqual(inspected.props.variant.options, [])
    assert.equal((await applyComponentPropEdit(ws.dir, { ...row, prop: 'variant', authored: 'present', before: 'ghost', requested: 'solid' }, snapshot)).reason, 'inside-repeated-map')

    const vendor = join(ws.dir, 'node_modules/ui-kit/Button.tsx')
    const before = await readFile(vendor, 'utf8')
    const tone = await applyComponentPropEdit(ws.dir, { file: 'node_modules/ui-kit/Button.tsx', line: 1, column: 28, componentName: 'button', prop: 'tone', authored: 'omitted', requested: 'brand' }, snapshot)
    assert.equal(tone.reason, 'protected-ui-root')
    assert.equal(await readFile(vendor, 'utf8'), before)
    assert.equal(await readFile(ws.file, 'utf8'), pageSource)
  } finally {
    registry.disposeAll()
    await rm(ws.dir, { recursive: true, force: true })
  }
})

const formSource = `import { Caption, Field } from 'ui-kit'

export function Form({ code }: { code: string }) {
  return (
    <form>
      <Field label="Email" placeholder={"you@example.com"} tone="quiet" hint="free" loose="x" mixed="auto" name="email"
        note={code} count={3} title="Host" id="multi" trackingCode={\`tpl\`} />
      <Caption text="Hello" />
    </form>
  )
}
`

test('TypeScript lists authored free-text props by type and a text-only component is editable', { skip: skipTypes, timeout: 60_000 }, async () => {
  const ws = await typedWorkspace()
  const form = join(ws.app, 'src/Form.tsx')
  await writeFile(form, formSource)
  const registry = createPropTypesRegistry()
  const typeOptions = registry.optionsFor({ id: 'typed', origin: 'http://127.0.0.1:5995', source: ws.app, repoRoot: ws.dir })
  try {
    const field = await typeOptions({ file: form, ...position(formSource, '<Field') })
    // mixed ('auto' | string) reduces to string, so only the live page check keeps it from showing unrendered.
    assert.deepEqual(field.text, ['label', 'placeholder', 'mixed'], 'no literal union, string & {}, any, denied, dynamic, template or host attribute')
    assert.deepEqual(field.options, { tone: ['quiet', 'loud'] })

    const at = position(formSource, '<Caption')
    const caption = { file: 'src/Form.tsx', line: at.line, column: at.column + 1, componentName: 'Caption' }
    const inspected = await inspectComponentCallSite(ws.app, caption, { typeOptions })
    assert.equal(inspected.ok, true, JSON.stringify(inspected))
    assert.deepEqual({ ...inspected.props }, { text: { authored: 'present', value: 'Hello', defaultValue: undefined, options: [], text: true, reason: null } })
    const edit = await applyComponentPropEdit(ws.app, { ...caption, fileSha256: inspected.fileSha256, prop: 'text', authored: 'present', before: 'Hello', requested: 'Hi "there"' },
      { stateDir: ws.stateDir, bindingId: 'typed', typeOptions, requireFileHash: true })
    assert.equal(edit.applied, true, JSON.stringify(edit))
    assert.equal(await readFile(form, 'utf8'), formSource.replace('text="Hello"', 'text="Hi &quot;there&quot;"'))
    await popAndRestoreSnapshot(ws.stateDir, 'typed', ws.app, edit.snapshotId)
    assert.equal(await readFile(form, 'utf8'), formSource)
  } finally {
    registry.disposeAll()
    await rm(ws.dir, { recursive: true, force: true })
  }
})
