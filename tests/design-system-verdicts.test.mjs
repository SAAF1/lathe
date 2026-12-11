import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { buildDesignSystemSheet, setDesignSystemVerdict } from '../scripts/flow/design-system-verdicts.mjs'
import { applyDirectSourceEdits } from '../source-direct-apply.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)
const project = fileURLToPath(new URL('../', import.meta.url))

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'inspector-design-system-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  async function save(path, content) {
    const file = join(dir, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, content)
  }
  return { dir, save }
}

async function start(t, args, cwd) {
  const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const exited = once(child, 'exit')
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill()
    await exited
  })
  const [output] = await Promise.race([once(child.stdout, 'data'), exited.then(([code]) => { throw Error('Child exited: ' + code + '\n' + stderr) })])
  return Number(output.toString().trim().split(' ').at(-1))
}

const listener = ['-e', "const s = require('node:http').createServer(); s.listen(0, '127.0.0.1', () => console.log(s.address().port))"]

test('binding accepts the one repository listener and reads shared CSS and MUI without expanding apply scope',
  { skip: !existsSync('/usr/sbin/lsof') }, async t => {
    const { dir, save } = await fixture(t)
    const repo = join(dir, 'repo'), app = join(repo, 'apps/web'), state = join(dir, 'state')
    await save('repo/package.json', JSON.stringify({ dependencies: { '@mui/material': '^6', tailwindcss: '^4' } }))
    await save('repo/apps/web/package.json', '{"dependencies":{"tailwindcss":"^4.0.0"}}')
    await save('repo/apps/web/main.tsx', "import { theme } from '../../packages/ui/src/theme'; export default theme")
    await save('repo/apps/web/style.css', '@import "tailwindcss";')
    await save('repo/packages/ui/src/theme.ts', "import { createTheme } from '@mui/material/styles'; export const theme = createTheme({ palette: { primary: { main: '#abcd00' } } })")
    await save('repo/packages/ui/src/theme.css', ':root { --brand: #abcd00 }')
    await save('repo/packages/ui/Card.tsx', 'export const Card = () => <div className="p-2" />')
    await save('outside.css', ':root { --outside: red }')
    await symlink(join(dir, 'outside.css'), join(app, 'outside.css'))
    const port = String(await start(t, listener, repo))
    const helper = (...args) => exec(process.execPath, [join(project, 'local-helper.mjs'), state, ...args]).then(r => JSON.parse(r.stdout))
    await assert.rejects(helper('bind', port, app), /different working copy/)
    await assert.rejects(helper('bind', port, app, '--repo', join(repo, 'packages')), /ancestor/)
    const binding = await helper('bind', port, app, '--repo', repo)
    assert.equal(binding.source, app)
    assert.equal(binding.repoRoot, repo)
    const css = '../../packages/ui/src/theme.css'
    assert.deepEqual(await helper('register-colors', port, css, '--brand'), { source: css, names: ['--brand'] })
    const { tokens } = await helper('token-policy', port)
    assert.equal(tokens.find(row => row.name === 'primary.main').file, '../../packages/ui/src/theme.ts')
    assert.equal(tokens.find(row => row.name === '--brand').verdict, 'use')
    await assert.rejects(helper('register-colors', port, 'outside.css', '--outside'), /inside the connected/)
    const other = String(await start(t, listener, join(repo, 'packages')))
    await assert.rejects(helper('bind', other, app, '--repo', repo), /different working copy/)
    const local = String(await start(t, listener, app))
    assert.equal((await helper('bind', local, app)).source, app)
    await assert.rejects(helper('register-colors', local, css, '--brand'), /inside the connected/)
    assert.equal((await helper('token-policy', local)).tokens.some(row => row.name === 'primary.main'), false)
    const edit = { sourceLocation: '../../packages/ui/Card.tsx:1', property: 'padding', requested: '16px' }
    const result = await applyDirectSourceEdits(binding.source, [edit], { stateDir: state, bindingId: binding.id })
    assert.deepEqual(result.applied, [])
    assert.equal(result.fallback[0].reason, 'shared-ui-primitive')
    assert.equal(await readFile(join(repo, 'packages/ui/Card.tsx'), 'utf8'), 'export const Card = () => <div className="p-2" />')
  })

async function inventoryFixture(t) {
  const { dir, save } = await fixture(t)
  const screen = names => save('app/Page.tsx', `import { ${names.join(', ')} } from 'kit'
    import { Search } from 'lucide-react'
    import { Button as Legacy } from 'legacy'
    export const Page = () => <><button /><Legacy /><Search />${names.map(name => '<' + name + ' />').join('')}</>`)
  await screen(['Button', 'Card'])
  await save('app/package.json', '{"dependencies":{"tailwindcss":"^4.0.0"}}')
  await save('app/tokens.css', '@import "tailwindcss"; @theme { --color-brand: #123456; }')
  await save('canvas/canvas-project.json', '{"version":1}')
  await save('canvas/map.json', '{"frames":[{"id":"home","label":"Home"}]}')
  await save('canvas/variants/screen/frame.json', '{"id":"screen","anchor":"home","route":"/","section":"Page"}')
  await save('canvas/variants/screen/marks.json', '{"version":1,"revision":3,"marks":[],"comments":[]}')
  return { dir, save, screen, canvas: join(dir, 'canvas'), app: join(dir, 'app') }
}

test('sheet groups tokens and components, inherits verdicts, retains overrides and detects new items', async t => {
  const { canvas, app, screen } = await inventoryFixture(t)
  const sheet = () => buildDesignSystemSheet(canvas, app)
  const initial = await sheet()
  const kit = s => s.sections.find(section => section.sourceGroup === 'kit')
  assert.equal(initial.sections.find(s => s.sourceGroup === 'tokens.css').items[0].type, 'token')
  assert.deepEqual(initial.duplicateNames, [{ name: 'Button', sources: ['kit', 'legacy'] }])
  assert.equal(initial.icons[0].name, 'lucide-react')
  assert.equal(initial.handBuilt[0].name, 'button')
  assert.equal(initial.sections.find(s => s.sourceGroup === 'Possible hand-built').items[0].id, 'hand-built:["native","button"]')
  assert.equal(initial.styling.tailwind.major, 4)
  assert.ok(kit(initial).items.every(i => i.bucket === 'decide-later' && !i.isNew))
  const ids = kit(initial).items.map(i => i.id)
  await setDesignSystemVerdict(canvas, { targetType: 'section', targetId: 'kit', bucket: 'use', knownItems: ids })
  await setDesignSystemVerdict(canvas, { targetType: 'item', targetId: ids[0], bucket: 'ignore' })
  await screen(['Button', 'Card', 'Banner'])
  const items = kit(await sheet()).items
  assert.equal(items.find(i => i.id === ids[0]).bucket, 'ignore')
  assert.equal(items.find(i => i.id === ids[1]).bucket, 'use')
  assert.deepEqual(items.filter(i => i.isNew).map(i => [i.name, i.bucket]), [['Banner', 'use']])
})

test('live review API persists same-origin decisions and concurrent human and agent feedback across servers', async t => {
  const { dir, app, canvas, save } = await inventoryFixture(t)
  // Reserve ephemeral ports for the actual preview CLI, which requires a concrete port.
  async function host() {
    const { createServer } = await import('node:net')
    const socket = createServer().listen(0, '127.0.0.1')
    await once(socket, 'listening')
    const port = socket.address().port
    await new Promise(resolve => socket.close(resolve))
    assert.equal(await start(t, [join(project, 'scripts/flow/serve.mjs'), app, String(port), canvas], dir), port)
    return 'http://127.0.0.1:' + port
  }
  const origin = await host(), second = await host()
  const path = '/__inspector-flow/api/design-system'
  const get = async (route, host = origin) => {
    const res = await fetch(host + route)
    assert.equal(res.status, 200)
    return (await res.json()).value
  }
  const post = (suffix, payload, host = origin, from = host) => fetch(host + path + suffix, {
    method: 'POST', headers: { origin: from, 'content-type': 'application/json' }, body: JSON.stringify(payload),
  })
  const kit = (await get(path)).sections.find(s => s.sourceGroup === 'kit')
  const id = kit.items[0].id
  const verdict = { targetType: 'section', targetId: 'kit', bucket: 'phase-out', replaceWith: 'new-kit', note: 'Move to the shared kit.' }
  const comment = { targetId: id, author: 'human', text: 'Migrate this call site first.' }
  for (const [route, body] of [['/verdict', verdict], ['/comment', comment]]) {
    assert.equal((await post(route, body, origin, second)).status, 403)
  }
  const saved = await post('/verdict', verdict)
  assert.equal(saved.status, 200)
  const sheet = (await saved.json()).value
  assert.equal(sheet.threads.kit[0].verdictBadge, 'phase-out')
  assert.ok(sheet.sections.find(s => s.sourceGroup === 'kit').items.every(i => !i.isNew && i.bucket === 'phase-out'))
  const comments = await Promise.all([post('/comment', comment), post('/comment', { ...comment, author: 'agent', text: 'Acknowledged.' }, second)])
  assert.ok(comments.every(r => r.status === 200))
  assert.equal(Math.max(...(await Promise.all(comments.map(r => r.json()))).map(r => r.value.length)), 2)
  const context = await get('/__inspector-flow/review-context', second)
  assert.equal(context.designSystem.phaseOut.find(i => i.id === id).latestHumanNote, comment.text)
  assert.equal(context.designSystem.phaseOut.find(i => i.id !== id).latestHumanNote, verdict.note)
  assert.equal(context.designSystem.phaseOut[0].replaceWith, 'new-kit')
  assert.ok(context.designSystem.decideLater.some(i => i.name === '--color-brand'))
  assert.ok(!context.designSystem.decideLater.some(i => i.type === 'hand-built'), 'Undecided hand-built candidates stay out of agent guidance')
  const doc = JSON.parse(await readFile(join(canvas, 'design-system-verdicts.json'), 'utf8'))
  assert.deepEqual(doc.sections.kit.knownItems, kit.items.map(i => i.id))
  assert.equal(await readFile(join(canvas, 'variants/screen/marks.json'), 'utf8'), '{"version":1,"revision":3,"marks":[],"comments":[]}')
  assert.deepEqual(doc.threads[id].map(c => c.author.role).sort(), ['agent', 'human'])
  await save('canvas/design-system-verdicts.json', '{malformed')
  assert.equal((await post('/comment', comment)).status, 400)
  assert.equal(await readFile(join(canvas, 'design-system-verdicts.json'), 'utf8'), '{malformed')
})

test('sheet rolls noisy sources up into designer-level groups and keeps each exact source', async t => {
  const { dir, save } = await fixture(t)
  const local = {
    UiButton: 'src/components/ui/button', Header: 'src/components/layout/header', DataTable: 'src/components/data-table/table',
    Shared: 'src/components/shared', UsersTable: 'src/features/users/components/users-table', SignIn: 'src/features/auth/sign-in/form',
    Theme: 'src/context/theme', Brand: 'src/assets/brand-icons/github', Logo: 'src/assets/logo', Kit: 'packages/ui/src/card',
  }
  for (const [name, path] of Object.entries(local)) await save('app/' + path + '.tsx', `export const ${name} = () => null`)
  const packages = {
    '@radix-ui/react-dialog': 'Dialog', '@radix-ui/react-tabs': 'Tabs', '@radix-ui/react-icons': 'Cross', '@tanstack/react-router': 'Link',
    '@tanstack/react-query': 'QueryClientProvider', 'lucide-react': 'Search', '@mui/material': 'Chip', sonner: 'Toaster', cmdk: 'Command',
    recharts: 'LineChart', '@clerk/react': 'SignedIn',
  }
  await save('app/package.json', '{}')
  await save('app/App.tsx', [
    ...Object.entries(local).map(([name, path]) => `import { ${name} } from './${path}'`),
    ...Object.entries(packages).map(([pkg, name]) => `import { ${name} } from '${pkg}'`),
    `export const App = () => <>${[...Object.keys(local), ...Object.values(packages)].map(name => '<' + name + ' />').join('')}</>`,
  ].join('\n'))
  await save('canvas/canvas-project.json', '{"version":1}')
  const { sections } = await buildDesignSystemSheet(join(dir, 'canvas'), join(dir, 'app'))
  const groups = Object.fromEntries(sections.map(section => [section.sourceGroup, section.items.map(item => item.name).sort()]))
  assert.deepEqual(groups, {
    'src/components/ui': ['UiButton'],
    'src/components': ['DataTable', 'Header', 'Shared'],
    'Feature-specific': ['SignIn', 'Theme', 'UsersTable'],
    Icons: ['Brand', 'Cross', 'Logo', 'Search'],
    'packages/ui': ['Kit'],
    '@radix-ui': ['Dialog', 'Tabs'],
    '@tanstack': ['Link', 'QueryClientProvider'],
    '@mui/material': ['Chip'],
    'Third-party': ['Command', 'LineChart', 'SignedIn', 'Toaster'],
  })
  const radix = sections.find(section => section.sourceGroup === '@radix-ui').items
  assert.deepEqual(radix.map(item => item.source).sort(), ['@radix-ui/react-dialog', '@radix-ui/react-tabs'])
  assert.equal(sections.find(section => section.sourceGroup === 'Feature-specific').items
    .find(item => item.name === 'UsersTable').source, 'src/features/users/components/users-table.tsx')
})

test('component previews attach matching Storybook stories, Vite specimen pages, and survive an offline Storybook', async t => {
  const { dir, save } = await fixture(t)
  const parts = { card: ['Card', 'CardHeader', 'CardTitle'], select: ['Select', 'SelectTrigger'], button: ['Button'] }
  for (const [file, names] of Object.entries(parts)) {
    await save('app/src/components/ui/' + file + '.tsx', names.map(name => `export const ${name} = p => <div {...p} />`).join('\n'))
  }
  await save('app/package.json', '{}')
  await save('app/Page.tsx', [
    ...Object.entries(parts).map(([file, names]) => `import { ${names.join(', ')} } from './src/components/ui/${file}'`),
    `export const Page = () => <>${Object.values(parts).flat().map(name => '<' + name + ' />').join('')}</>`,
  ].join('\n'))
  await save('canvas/canvas-project.json', '{"version":1}')
  const { createServer } = await import('node:http')
  const entries = {
    'ui-button--primary': { type: 'story', id: 'ui-button--primary', title: 'UI/Button', name: 'Primary', importPath: './src/components/ui/button.stories.tsx' },
    'ui-card--default': { type: 'story', id: 'ui-card--default', title: 'UI/Card', name: 'Default', importPath: './src/components/ui/card.stories.tsx' },
  }
  const storybook = createServer((request, response) => {
    if (request.url !== '/index.json') return response.writeHead(404).end()
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ v: 5, entries }))
  }).listen(0, '127.0.0.1')
  await once(storybook, 'listening')
  t.after(() => new Promise(resolve => storybook.close(resolve)))
  const origin = 'http://127.0.0.1:' + storybook.address().port
  const { createComponentPreviews } = await import('../scripts/flow/design-system-previews.mjs')
  const specimenSpec = () => ({ groups: [{ components: [{ source: 'src/components/ui/select.tsx', name: 'Select' }] }] })
  const frame = { id: 'frame-1', label: 'Catalog', route: '/catalog' }
  await save('canvas/map.json', JSON.stringify({ frames: [frame] }))
  await save('canvas/component-previews.json', JSON.stringify(['Button', 'Select'].map(componentName => ({
    image: 'a'.repeat(64) + '.webp', width: 120, height: 32, frameId: frame.id, frameLabel: frame.label,
    route: frame.route, source: 'src/components/ui/' + componentName.toLowerCase() + '.tsx', componentName,
  }))))
  const read = async options => {
    const sheet = await createComponentPreviews({ specimenSpec, ...options })(await buildDesignSystemSheet(join(dir, 'canvas'), join(dir, 'app')), join(dir, 'canvas'))
    return { sheet, item: name => sheet.sections.flatMap(section => section.items).find(item => item.name === name) }
  }

  const live = await read({ storybookUrl: origin, specimenSpec: () => ({ groups: [
    ...specimenSpec().groups, { components: [{ source: 'src/components/ui/button.tsx', name: 'Button' }] },
  ] }) })
  assert.deepEqual(live.item('Button').preview, { source: 'storybook',
    frames: [{ label: 'Primary', url: origin + '/iframe.html?id=ui-button--primary&viewMode=story' }] })
  assert.equal(live.item('CardHeader').preview.frames[0].url, origin + '/iframe.html?id=ui-card--default&viewMode=story',
    'Sub-parts match their file stem')
  assert.deepEqual(live.item('Select').preview, { source: 'vite',
    frames: [{ label: 'Select variants', url: '/__inspector-components/specimen?source=src%2Fcomponents%2Fui%2Fselect.tsx&name=Select' }],
    family: { label: 'parts', url: '/__inspector-components/specimen?source=src%2Fcomponents%2Fui%2Fselect.tsx&name=Select&parts=1' } })
  assert.equal(live.item('SelectTrigger').preview, undefined, 'Only components in the matrix get a specimen page')
  assert.deepEqual(live.sheet.previewSources, { storybook: { origin, stories: 2, error: null }, vite: true })

  const offline = await read({ storybookUrl: 'http://127.0.0.1:9' })
  assert.match(offline.sheet.previewSources.storybook.error, /index\.json/)
  assert.equal(offline.item('Button').preview.source, 'capture')
  assert.equal(offline.item('Select').preview.source, 'vite', 'Vite specimens remain when Storybook is offline')
})
