import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { bindingRegistrations, readTokenPolicy, auditTokenCatalog } from '../token-policy.mjs'
import { discoverProjectSetup } from '../scripts/flow/setup.mjs'

test('policy seeds verified legacy names, retains explicit verdicts and rejects stale updates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'allowed-list-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const binding = { source: dir, id: 'fixture' }
  await writeFile(join(dir, 'package.json'), JSON.stringify({ dependencies: { tailwindcss: '^4.0.0' } }))
  const css = '@import "tailwindcss"; :root { --brand: #123; --space-md: 1rem; --body-font-family: Arial; --body-font-size: 1rem; --body-font-weight: 400; --body-line-height: 1.5; --body-letter-spacing: normal } @theme inline { --color-experiment: #abc }'
  await writeFile(join(dir, 'base.css'), css)
  const setup = await discoverProjectSetup(dir)
  assert.deepEqual(setup.official.styleSheets, [])
  assert.equal(setup.discovery.styleSheets[0].recommendedOfficial, false)
  const legacy = { colors: ['--brand'], spacing: ['--space-md'], 'text-styles': ['--body'] }
  const registrations = await bindingRegistrations(binding, async (_, key) => ({ source: 'base.css', css, names: legacy[key] }))
  const policy = patch => readTokenPolicy(dir, binding, registrations, patch)
  const first = await policy()
  const id = name => first.tokens.find(token => token.name === name).id
  const brand = id('--brand'), experiment = id('--color-experiment'), space = id('--space-md')
  const file = join(dir, 'fixture-tokens.json')
  assert.deepEqual(JSON.parse(await readFile(file)).tokens.map(t => [t.id, t.verdict]),
    [[brand, 'use'], [space, 'use'], [id('--body'), 'use']])
  assert.deepEqual(auditTokenCatalog({}, first).colorCatalog.names, ['--brand'])
  const tokens = [{ id: brand, verdict: 'phase-out', replaceWith: experiment }, { id: experiment, verdict: 'use' },
    { id: space, verdict: 'phase-out' }, { id: id('--body'), verdict: 'ignore' }]
  const next = await policy({ expectedRevision: first.revision, tokens })
  assert.notEqual(next.revision, first.revision)
  assert.deepEqual(await policy(), next)
  assert.deepEqual(next.status, { color: 'set-up', spacing: 'not-set-up', typography: 'not-set-up' })
  assert.deepEqual(next.tokens.filter(t => t.verdict === 'phase-out').map(t => [t.id, t.replaceWith]),
    [[space, undefined], [brand, experiment]])
  assert.deepEqual(auditTokenCatalog({}, next).colorCatalog.tokens.map(t => [t.name, t.proof]), [['--color-experiment', null]])
  await assert.rejects(policy({ expectedRevision: first.revision, tokens }), /changed/)
  await assert.rejects(policy({ expectedRevision: next.revision, tokens: [{ id: brand, verdict: 'phase-out', replaceWith: space }] }), /same category/)
  const deferred = await policy({ expectedRevision: next.revision, tokens: [{ id: experiment, verdict: 'decide-later' }] })
  assert.equal(deferred.status.color, 'not-set-up')
  await writeFile(file, JSON.stringify({ confirmed: true, tokens: [] }))
  assert.ok((await policy()).tokens.every(row => row.verdict === 'decide-later'))
  await writeFile(file, JSON.stringify({ confirmed: false, tokens: [{ id: experiment, verdict: 'use' }] }))
  assert.ok((await policy()).tokens.every(row => row.verdict === 'decide-later'))
})

test('replacing a legacy registration after migration withdraws the previous inherited verdict', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'legacy-roles-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const css = ':root { --brand: red; --experiment: blue }'
  await writeFile(join(dir, 'base.css'), css)
  const read = names => readTokenPolicy(dir, { source: dir, id: 'fixture' },
    { colorCatalog: { source: 'base.css', css, names } })
  await read(['--brand'])
  assert.deepEqual((await read(['--experiment'])).tokens.map(t => [t.name, t.verdict]), [['--experiment', 'use']])
})
