import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { frameKey, stableFrameId } from '../scripts/flow/frame-id.mjs'
import { askClaude, buildPrompt, chooseSourceFiles, isExcludedSource, validateRecipe } from '../scripts/flow/recipe-compiler.mjs'
import { runRecipePass } from '../scripts/flow/recipe-runner.mjs'
import { privateRepoState } from '../scripts/flow/repo-config.mjs'

const recipe = { name: 'Second wizard step', route: '/projects/new', steps: [
  { op: 'fill', label: 'Project name', value: 'Sample project' },
  { op: 'click', role: 'button', label: 'Next' },
], expectText: 'Step 2 of 3' }

async function withEnv(name, value, run) {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  try { return await run() } finally { if (previous === undefined) delete process.env[name]; else process.env[name] = previous }
}

async function tempRepo(t, files = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-recipes-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.git'))
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true })
    await writeFile(join(root, path), text)
  }
  return root
}

test('the v1 recipe schema accepts labels and refuses selectors, unknown keys and secrets', () => {
  const valid = validateRecipe(recipe)
  assert.match(valid.id, /^[0-9a-f]{16}$/)
  assert.deepEqual(validateRecipe(recipe), valid)
  const refused = [
    { ...recipe, steps: [{ op: 'click', selector: '#next', label: 'Next' }] },
    { ...recipe, steps: [{ op: 'click', label: 'button[type=submit]' }] },
    { ...recipe, steps: [{ op: 'click', label: '//button[text()="Next"]' }] },
    { ...recipe, steps: [{ op: 'click', label: 'div.card > button' }] },
    { ...recipe, steps: [{ op: 'select', label: 'Region', option: 'css=.option' }] },
    { ...recipe, xpath: '//main' },
    { ...recipe, route: 'projects/new' },
    { ...recipe, steps: [{ op: 'fill', label: 'Token', value: 'sk-live_abcdefghijklmnopqrstuvwxyz' }] },
    { ...recipe, steps: [{ op: 'expectText', label: 'Only a check' }] },
  ]
  for (const raw of refused) assert.throws(() => validateRecipe(raw), JSON.stringify(raw.steps[0]))
  assert.equal(validateRecipe({ ...recipe, steps: [{ op: 'click', label: 'Next.js' }, { op: 'click', label: '#general' }] }).steps.length, 2)
})

test('the source filter sends app code and what it imports, never env files, seeds, tests, fixtures or mocks', async t => {
  for (const path of ['.env', 'src/.env.local', 'env.local.ts', 'src/seed.ts', 'db/seeders/users.ts', 'src/tests/form.tsx', 'src/Form.test.tsx',
    'src/__mocks__/api.ts', 'src/fixtures/user.ts', 'test-utils/render.tsx', 'src/mocks/handlers.ts', '.storybook/main.ts', 'src/spec/a.ts']) {
    assert.equal(isExcludedSource(path), true, path)
  }
  for (const path of ['src/pages/Signup.tsx', 'src/components/field.ts', 'src/testimonials/Quote.tsx']) assert.equal(isExcludedSource(path), false, path)
  const root = await tempRepo(t, {
    'src/pages/Signup.tsx': "import { Field } from '../components/Field'\nimport { plans } from '@/lib/plans'\nimport users from '../seed/users'\nexport const Signup = () => <form onSubmit={save}><Field /></form>",
    'src/components/Field.tsx': 'export const Field = () => null',
    'src/lib/plans.ts': 'export const plans = []',
    'src/seed/users.ts': 'export default [{ email: "real@example.com" }]',
    'src/Unrelated.tsx': 'export const Unrelated = 1',
    'src/tests/Signup.test.tsx': '<form onSubmit>',
    '.env': 'SECRET=1',
  })
  const chosen = (await chooseSourceFiles(root, { gaps: [] })).map(file => file.path)
  assert.deepEqual(chosen.sort(), ['src/components/Field.tsx', 'src/lib/plans.ts', 'src/pages/Signup.tsx'])
})

test('the prompt reaches claude over stdin with no tools, and INSPECTOR_NO_AI=1 never starts it', async () => {
  const calls = []
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    let input = ''
    child.stdin = { end: text => { input = text; queueMicrotask(() => { child.stdout.emit('data', '[]'); child.emit('close', 0) }) } }
    child.kill = () => {}
    calls.push({ command, args, options, input: () => input })
    return child
  }
  const prompt = 'PROMPT '.repeat(40000)
  await withEnv('INSPECTOR_NO_AI', undefined, async () => assert.equal(await askClaude(prompt, { spawnImpl }), '[]'))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, 'claude')
  assert.deepEqual(calls[0].args, ['-p', '--tools', ''])
  assert.equal(calls[0].options.cwd, tmpdir())
  assert.equal(calls[0].input(), prompt)
  await withEnv('INSPECTOR_NO_AI', '1', () => assert.rejects(askClaude(prompt, { spawnImpl }), /INSPECTOR_NO_AI/))
  assert.equal(calls.length, 1)
})

test('frame keys stay identical for existing frames and add recipe fields only when they differ from the default', () => {
  const legacy = [
    [{ route: '/' }, '["default","/",[],"light","live"]'],
    [{ route: '/', steps: [{ role: 'button', label: 'Open' }] }, '["default","/",[["button","Open"]],"light","live"]'],
    [{ route: '/t', steps: [{ role: 'button', label: 'Open menu', nth: 0, popup: true, inMain: true }], theme: 'dark' }, '["default","/t",[["button","Open menu",0]],"dark","live"]'],
  ]
  for (const [fields, key] of legacy) {
    assert.equal(frameKey(fields), key)
    assert.equal(frameKey({ ...fields, startRoute: fields.route }), key)
  }
  assert.equal(stableFrameId(frameKey({ route: '/', steps: [{ role: 'button', label: 'Open' }] })), stableFrameId('["default","/",[["button","Open"]],"light","live"]'))
  assert.equal(frameKey({ route: '/', steps: [{ op: 'click', role: 'button', label: 'Open' }] }), legacy[1][1])
  assert.equal(frameKey({ route: '/form', startRoute: '/start', steps: [{ op: 'fill', label: 'Name', value: 'Ada' }, { op: 'select', label: 'Size', option: 'Large' }] }),
    '["default","/form",[["","Name",{"op":"fill","value":"Ada"}],["","Size",{"op":"select","option":"Large"}]],"light","live",{"startRoute":"/start"}]')
})

test('committed recipes need one local approval, and INSPECTOR_NO_AI=1 replays the cache without any AI call', async t => {
  const root = await tempRepo(t, { 'inspector.recipes.json': JSON.stringify({ recipes: [recipe] }) })
  await withEnv('INSPECTOR_STATE_DIR', join(root, 'state'), async () => {
    const verified = []
    const verify = async item => { verified.push(item.name); return { ok: true, nonGetRequests: 0, fullReload: false } }
    const ask = async () => { throw Error('AI must not be called') }
    const map = { gaps: [{ route: '/projects/new', reason: 'Control budget reached' }] }
    const unapproved = await runRecipePass({ appRoot: root, map, verify, ask })
    assert.deepEqual(verified, [])
    assert.match(unapproved.gaps[0].reason, /--approve-recipes/)
    assert.equal((await runRecipePass({ appRoot: root, map, verify, ask, approve: true })).verified.length, 1)
    assert.equal((await runRecipePass({ appRoot: root, map, verify, ask })).verified.length, 1)
    await writeFile(join(root, 'inspector.recipes.json'), JSON.stringify({ recipes: [{ ...recipe, expectText: 'Changed' }] }))
    assert.match((await runRecipePass({ appRoot: root, map, verify, ask })).gaps[0].reason, /--approve-recipes/)

    const cached = { ...recipe, name: 'Cached wizard', expectText: 'Step 3 of 3' }
    await mkdir(privateRepoState(root), { recursive: true })
    await writeFile(join(privateRepoState(root), 'recipes.json'), JSON.stringify({ version: 1, recipes: [cached] }))
    verified.length = 0
    // Real data without synthetic/sandbox attestation refuses --recipes before calling AI.
    await assert.rejects(() => runRecipePass({ appRoot: root, map, verify, ask, compile: true, allowAiData: false }), /synthetic or sandbox/)
    const offline = await withEnv('INSPECTOR_NO_AI', '1', () => runRecipePass({ appRoot: root, map, verify, ask, compile: true, allowAiData: true }))
    assert.deepEqual(verified, ['Cached wizard'])
    assert.equal(offline.aiCalls, 0)
    const rerun = await withEnv('INSPECTOR_NO_AI', undefined, () => runRecipePass({ appRoot: root, map, verify, ask, compile: true, allowAiData: true }))
    assert.equal(rerun.aiCalls, 0)
    assert.equal(rerun.verified.length, 1)
    const prompt = buildPrompt({ map: { frames: [{ route: '/patients/8841', label: 'Detail' }], gaps: [{ route: '/orders/550e8400-e29b-41d4-a716-446655440000', reason: 'Missing' }] }, files: [] })
    assert.ok(prompt.includes('/patients/:id') && !prompt.includes('8841'))
    assert.ok(prompt.includes('/orders/:id') && !prompt.includes('550e8400'))
  })
})
