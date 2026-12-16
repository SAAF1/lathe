import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { project } from '../../scripts/check-modules.mjs'
import { frameKey, stableFrameId } from '../../scripts/flow/frame-id.mjs'

const exec = promisify(execFile)
const mapScript = join(project, 'scripts/flow/map.mjs')

const show = id => `document.getElementById('${id}').hidden = false`
// Three combobox triggers and two aria-haspopup="listbox" buttons, each with its own option list.
const combobox = (id, name, options) => `<button role="combobox" aria-label="${name}" aria-controls="${id}" aria-expanded="false"
  onclick="${show(id)}; this.setAttribute('aria-expanded', 'true')">${name}</button>
  <div id="${id}" role="listbox" aria-label="${name} options" hidden>${options.map(o => '<p>' + o + '</p>').join('')}</div>`
const listboxButton = (id, name, options) => `<button aria-haspopup="listbox" onclick="${show(id)}">${name}</button>
  <div id="${id}" role="listbox" aria-label="${name} options" hidden>${options.map(o => '<p>' + o + '</p>').join('')}</div>`

// Pickers come first in the page, so ordering them last is the mapper's doing.
const pages = {
  '/': `<!doctype html><title>Settings</title><main><h1>Settings</h1><a href="/team">Team</a>
    ${combobox('country', 'Country', ['Atlantis', 'Utopia'])}
    ${combobox('language', 'Language', ['Esperanto', 'Klingon'])}
    ${combobox('timezone', 'Time zone', ['UTC', 'UTC+1'])}
    ${listboxButton('currency', 'Currency', ['Credits', 'Tokens'])}
    ${listboxButton('units', 'Units', ['Metric', 'Imperial'])}
    <button aria-haspopup="dialog" onclick="document.getElementById('invite').showModal()">Invite</button>
    <dialog id="invite" aria-label="Invite member"><p>Invite a synthetic teammate.</p></dialog>
    <button aria-haspopup="menu" onclick="${show('actions-menu')}">Actions</button>
    <div id="actions-menu" role="menu" aria-label="Actions menu" hidden><p>Rename workspace</p></div></main>`,
  // A drawer with eight pickers plus a plain menu button shares the route's allowance with the page's own picker,
  // and tests that pickers ordered past the 8-slot follow-up slice are still counted as skipped.
  '/team': `<!doctype html><title>Team</title><main><h1>Team</h1>
    ${listboxButton('sort', 'Sort', ['Newest', 'Oldest'])}
    <button aria-haspopup="dialog" onclick="document.getElementById('filters').showModal()">Filters</button>
    <dialog id="filters" aria-label="Filters drawer"><p>Narrow the synthetic team list.</p>
      ${combobox('role-filter', 'Role', ['Owner', 'Member'])}
      ${combobox('status-filter', 'Seat', ['Active', 'Invited'])}
      ${combobox('region-filter', 'Region', ['North', 'South'])}
      ${combobox('tier-filter', 'Tier', ['Starter', 'Team'])}
      ${combobox('plan-filter', 'Plan', ['Monthly', 'Annual'])}
      ${combobox('office-filter', 'Office', ['Remote', 'Onsite'])}
      ${combobox('shift-filter', 'Shift', ['Early', 'Late'])}
      ${combobox('badge-filter', 'Badge', ['Blue', 'Green'])}
      <button aria-haspopup="menu" onclick="${show('filter-views')}">Saved views</button>
      <div id="filter-views" role="menu" aria-label="Saved views" hidden><p>Active owners</p></div>
    </dialog></main>`,
}

const runMap = (root, origin, output, ...flags) => exec(process.execPath, [mapScript, root, origin, output, ...flags], { timeout: 90000 })
const read = async output => JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
const pickerGaps = map => map.gaps.filter(gap => gap.reason === 'Value pickers not captured')
const labels = (map, route) => map.frames.filter(frame => frame.route === route && frame.steps.length).map(frame => frame.label).sort()

test('mapper probes value pickers last, caps them per route, and keeps frame steps unchanged', { timeout: 240000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'inspector-picker-cap-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    response.end(pages[new URL(request.url, 'http://127.0.0.1').pathname] ?? pages['/'])
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  const origin = 'http://127.0.0.1:' + server.address().port

  await t.test('bad limits are refused before anything launches', async () => {
    await assert.rejects(runMap(root, origin, join(root, 'bad-1'), '--picker-limit', '-1'), /--picker-limit expects a whole number/)
    await assert.rejects(runMap(root, origin, join(root, 'bad-2'), '--preview-concurrency', '0'), /--preview-concurrency expects a whole number/)
    await assert.rejects(runMap(root, origin, join(root, 'bad-3'), '--preview-concurrency', '1.5'), /--preview-concurrency expects a whole number/)
  })

  await t.test('default: dialog and menu first, two pickers per route, one gap row each', async () => {
    const output = join(root, 'default')
    const { stdout } = await runMap(root, origin, output, '--presets', 'desktop')
    assert.match(stdout, /Pass 2 previews: 2 at a time\n/, 'a batch run renders two previews at a time at normal priority')
    const map = await read(output)
    const home = labels(map, '/')
    assert.ok(home.includes('Invite') && home.includes('Actions'), 'the dialog and menu are captured')
    assert.deepEqual(home.filter(label => !['Invite', 'Actions'].includes(label)), ['Country', 'Language'],
      'only the first two value pickers are opened')
    assert.deepEqual(labels(map, '/team'), ['Filters', 'Role', 'Saved views', 'Seat'], 'plain follow-up button runs before drawer pickers; page picker waits')
    assert.deepEqual(pickerGaps(map).sort((a, b) => a.route.localeCompare(b.route)), [
      { route: '/', reason: 'Value pickers not captured', skipped: 3 },
      { route: '/team', reason: 'Value pickers not captured', skipped: 7 },
    ])
    assert.ok(!map.gaps.some(gap => gap.reason === 'Control budget reached'), 'capped pickers do not spend the control budget')

    const country = map.frames.find(frame => frame.label === 'Country')
    assert.deepEqual(country.steps, [{ role: 'combobox', label: 'Country', inMain: true, popup: false }])
    for (const frame of map.frames) {
      for (const step of frame.steps) assert.ok(!('picker' in step), 'classification stays out of steps')
      assert.equal(frame.id, stableFrameId(frameKey({ route: frame.route, steps: frame.steps })), 'frame IDs keep their role/label hash')
    }
  })

  await t.test('override: uncapped pickers still queue behind the dialog and menu', async () => {
    const output = join(root, 'uncapped')
    const { stdout } = await runMap(root, origin, output, '--stream', '--presets', 'desktop', '--picker-limit', 'Infinity', '--trigger-limit', '3')
    assert.match(stdout, /Pass 2 previews: 1 at a time, below-normal CPU priority/, 'a stream renders one preview at a time at low priority')
    const map = await read(output)
    assert.deepEqual(labels(map, '/'), ['Actions', 'Country', 'Invite'], 'the control budget reaches pickers only after the dialog and menu')
    assert.deepEqual(map.gaps.filter(gap => gap.reason === 'Control budget reached'), [{ route: '/', reason: 'Control budget reached', skipped: 4 }])
    assert.deepEqual(labels(map, '/team'), ['Filters', 'Office', 'Plan', 'Region', 'Role', 'Saved views', 'Seat', 'Shift', 'Sort', 'Tier'])
    assert.deepEqual(pickerGaps(map), [{ route: '/team', reason: 'Value pickers not captured', skipped: 1 }], 'Badge is past the 8 follow-up slots')
  })

  await t.test('override: zero skips every picker and Pass 2 takes its own concurrency', async () => {
    const output = join(root, 'none')
    const { stdout } = await runMap(root, origin, output, '--presets', 'desktop', '--picker-limit', '0', '--preview-concurrency', '3')
    assert.match(stdout, /Pass 2 previews: 3 at a time\n/)
    const map = await read(output)
    assert.deepEqual(labels(map, '/'), ['Actions', 'Invite'])
    assert.deepEqual(labels(map, '/team'), ['Filters', 'Saved views'])
    assert.deepEqual(pickerGaps(map).map(gap => gap.skipped).sort(), [5, 9])
  })
})
