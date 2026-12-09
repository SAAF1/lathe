import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { mergeSuiteRows } from '../../scripts/flow/journey-suite.mjs'
import { runWalkthrough } from '../../scripts/flow/run-walkthrough.mjs'

const wizard = `<!doctype html><html><head><title>Wizard</title></head><body><main>
  <h1>Step 1: Plan</h1><label>Name <input aria-label="Project name"></label><p id="echo"></p>
  <button>Next</button></main><script>
  let step = 1
  const titles = ['Plan', 'Details', 'Review', 'Done']
  document.querySelector('input').oninput = event => { document.querySelector('#echo').textContent = 'Name: ' + event.target.value }
  document.querySelector('button').onclick = () => { step = Math.min(4, step + 1); document.querySelector('h1').textContent = 'Step ' + step + ': ' + titles[step - 1] }
</script></body></html>`

async function wizardServer(t) {
  const server = createServer((request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(wizard)).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  return 'http://127.0.0.1:' + server.address().port
}

test('a saved walkthrough imports 4 ordered steps with identical IDs on re-run and merges into suite.json', { timeout: 60000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-walkthrough-')))
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(root, 'state')
  t.after(async () => {
    if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = previous
    await rm(root, { recursive: true, force: true })
  })
  const app = join(root, 'app')
  await mkdir(join(app, '.git'), { recursive: true })
  const file = join(root, 'create-project.json')
  await writeFile(file, JSON.stringify({ version: 1, key: 'create-project', title: 'Create a project', start: '/', steps: [
    { key: 'plan', label: 'Plan' },
    { key: 'details', label: 'Details', click: { role: 'button', label: 'Next' } },
    { key: 'named', label: 'Named', fill: { role: 'textbox', label: 'Project name', value: 'Demo' }, expectText: 'Name: Demo' },
    { key: 'review', label: 'Review', click: { role: 'button', label: 'Next' }, expectText: 'Step 3: Review' },
  ] }))
  const suite = join(root, 'suite')
  await mergeSuiteRows(suite, [{ id: 'e2e-test', title: 'Checkout', file: 'checkout.test.ts', target: 'web', status: 'not-run', checkpoints: 0 }])

  const first = await runWalkthrough({ appRoot: app, origin: await wizardServer(t), file, suite })
  assert.deepEqual(first.frames.map(frame => frame.label), ['Plan', 'Details', 'Named', 'Review'])
  assert.deepEqual(first.connections.map(edge => [edge.from, edge.to]), first.frames.slice(1).map((frame, index) => [first.frames[index].id, frame.id]))
  assert.ok(first.frames.every(frame => /^[a-f0-9]{64}$/.test(frame.id) && frame.width === 1440 && frame.height === 900))
  assert.deepEqual(first.frames.map(frame => frame.assertions), [[], [], ['Text visible: Name: Demo'], ['Text visible: Step 3: Review']])
  assert.equal(new Set(first.frames.map(frame => frame.sha256)).size, 4, 'each step is a distinct screenshot')

  // Another port, same walkthrough: the same journey and frame IDs.
  const second = await runWalkthrough({ appRoot: app, origin: await wizardServer(t), file, suite })
  assert.equal(second.id, first.id)
  assert.deepEqual(second.frames.map(frame => frame.id), first.frames.map(frame => frame.id))

  const saved = JSON.parse(await readFile(join(suite, 'suite.json'), 'utf8'))
  assert.deepEqual(saved.rows.map(row => row.id), ['e2e-test', 'walkthrough:create-project'], 'merging kept the earlier row')
  assert.deepEqual(saved.totals, { 'not-run': 1, flow: 1 })
  const row = saved.rows[1]
  assert.deepEqual([row.journey, row.checkpoints, row.assertions], [first.id, 4, 2])
  const journey = JSON.parse(await readFile(join(suite, 'journeys', first.id, 'journey.json'), 'utf8'))
  assert.equal(journey.source.runner, 'walkthrough')
})
