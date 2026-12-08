import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  checkVariantContexts,
  FRESHNESS_EDITED,
  getVariantContext,
  listVariantContexts,
  setVariantContext,
  validateContextInput,
} from '../scripts/flow/context-docs.mjs'
import { variantJournal } from '../scripts/flow/variant-journal.mjs'
import { proposalContext } from '../scripts/proposal-context.mjs'
import { acceptProposal, createProposal, publishProposal, refreshProposal } from '../scripts/proposal.mjs'

const execFileAsync = promisify(execFile)
const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const canvasCli = join(repoRoot, 'scripts/flow/canvas.mjs')

const validDoc = `---
question: "How do we keep three filters scannable without pushing the table down?"
decision_needed: "Confirm inline pills beat a collapsible drawer before wiring filters."
---

## Why
- Keeps the three daily filters visible at 1280px without opening a drawer.
- Preserves existing table row height so exception evidence stays above the fold.

## Ruled out
- Collapsible filter drawer: hides active filters and adds two clicks per pass.

## Revisit if
- Active filter count grows past three and wraps onto a second row.

## Callouts
- Filter bar above table: inline pills replace the dropdown trigger.
`

const minimalDoc = `---
question: "Does a single-line summary header reduce clutter?"
decision_needed: "none pending"
---

## Why
- Collapses two stacked metric rows into one scannable bar.
`

function runCanvas(...args) {
  return execFileSync(process.execPath, [canvasCli, ...args], { encoding: 'utf8' })
}

function createCanvasFixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inspector-test-context-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const capture = join(root, 'capture')
  const preview = join(root, 'preview')
  const canvas = join(root, 'canvas')
  mkdirSync(capture)
  mkdirSync(preview)
  writeFileSync(join(capture, 'map.json'), JSON.stringify({
    origin: 'http://127.0.0.1:4173',
    viewport: { width: 1280, height: 800 },
    frames: [{ id: 'frame-1', route: '/tasks', title: 'Tasks' }],
  }))
  writeFileSync(join(preview, 'index.html'), '<!doctype html><title>Preview</title><h1>Tasks</h1>\n')
  runCanvas('init', canvas, capture)
  return { root, canvas, preview }
}

test('validateContextInput accepts minimal docs and rejects schema and cap violations with exact counts', () => {
  const ok = validateContextInput(minimalDoc)
  assert.equal(ok.decisionNeeded, 'none pending')
  assert.deepEqual(ok.sections['Ruled out'], [])
  assert.deepEqual(ok.sections['Revisit if'], [])
  assert.deepEqual(ok.sections.Callouts, [])

  const overWords = `---\nquestion: "Short question"\ndecision_needed: "none pending"\n---\n\n## Why\n- ${'word '.repeat(205).trim()}\n`
  assert.throws(() => validateContextInput(overWords), /205\/200 words/)

  const missingDecision = `---\nquestion: "Short question"\n---\n\n## Why\n- One reason.\n`
  assert.throws(() => validateContextInput(missingDecision), /decision_needed.*required/)

  const missingWhy = `---\nquestion: "Short question"\ndecision_needed: "none pending"\n---\n\n## Ruled out\n- Drawer.\n`
  assert.throws(() => validateContextInput(missingWhy), /## Why.*at least 1 bullet/)

  const tooManyWhy = `---\nquestion: "Q"\ndecision_needed: "none pending"\n---\n\n## Why\n- A\n- B\n- C\n- D\n- E\n`
  assert.throws(() => validateContextInput(tooManyWhy), /## Why.*5\/4 bullets/)

  const longBullet = `---\nquestion: "Q"\ndecision_needed: "none pending"\n---\n\n## Why\n- ${'x'.repeat(221)}\n`
  assert.throws(() => validateContextInput(longBullet), /221\/220 chars/)

  const unknownKey = `---\nquestion: "Q"\ndecision_needed: "none pending"\nextra: "nope"\n---\n\n## Why\n- Valid.\n`
  assert.throws(() => validateContextInput(unknownKey), /Unknown frontmatter key "extra"/)

  const unknownHeading = `---\nquestion: "Q"\ndecision_needed: "none pending"\n---\n\n## Why\n- Valid.\n\n## Notes\n- Extra.\n`
  assert.throws(() => validateContextInput(unknownHeading), /Unknown section "## Notes"/)
})

test('invalid context on canvas add fails atomically without leaving a partial variant', t => {
  const { root, canvas, preview } = createCanvasFixture(t)
  const badFile = join(root, 'bad-context.md')
  writeFileSync(badFile, '---\nquestion: "Only a question"\n---\n\n## Why\n- Missing decision.\n')
  assert.throws(
    () => runCanvas('add', canvas, 'bad-var', 'frame-1', 'Bad', preview, '/tasks', '--note', 'Test', '--context', badFile),
    /decision_needed/,
  )
  assert.equal(existsSync(join(canvas, 'variants', 'bad-var')), false)
})

test('system-owned fields cannot be forged and concurrent publishes preserve all variants in Tier 0 list', async t => {
  const { root, canvas, preview } = createCanvasFixture(t)
  const forgedFile = join(root, 'forged.md')
  writeFileSync(forgedFile, `---
id: fake-id
kind: frame
anchor: frame-999
doc_revision: 42
created: 1999-01-01T00:00:00.000Z
question: "How should filters sit above the claims table?"
decision_needed: "Approve inline pills vs drawer."
---

## Why
- Keeps daily filters visible.
`)
  const secondFile = join(root, 'second.md')
  writeFileSync(secondFile, minimalDoc)

  await Promise.all([
    execFileAsync(process.execPath, [
      canvasCli, 'add', canvas, 'var-a', 'frame-1', 'Inline pills', preview, '/tasks',
      '--section', 'Filters', '--note', 'Inline pill bar', '--context', forgedFile,
    ]),
    execFileAsync(process.execPath, [
      canvasCli, 'add', canvas, 'var-b', 'frame-1', 'Compact header', preview, '/tasks',
      '--section', 'Filters', '--note', 'Single-line summary', '--context', secondFile, '--derived-from', 'var-a',
    ]),
    execFileAsync(process.execPath, [
      canvasCli, 'add', canvas, 'var-undoc', 'frame-1', 'Undocumented draft', preview, '/tasks',
      '--section', 'Filters', '--note', 'Quick visual sketch',
    ]),
  ])

  const detailA = await getVariantContext(canvas, 'var-a')
  assert.equal(detailA.hasContext, true)
  assert.equal(detailA.doc.id, 'var-a')
  assert.equal(detailA.doc.anchor, 'frame-1')
  assert.equal(detailA.doc.docRevision, 0)
  assert.notEqual(detailA.doc.created, '1999-01-01T00:00:00.000Z')
  assert.match(detailA.reviewUrl, /variant=var-a/)

  const list = await listVariantContexts(canvas)
  assert.equal(list.total, 3)
  assert.equal(list.truncated, false)
  const byId = new Map(list.items.map(item => [item.id, item]))
  assert.equal(byId.get('var-a').hasContext, true)
  assert.equal(byId.get('var-a').decisionNeeded, 'Approve inline pills vs drawer.')
  assert.equal(byId.get('var-b').derivedFrom, 'var-a')
  assert.equal(byId.get('var-undoc').hasContext, false)
  assert.equal(byId.get('var-undoc').note, 'Quick visual sketch')

  const limited = await listVariantContexts(canvas, { limit: 2 })
  assert.equal(limited.total, 3)
  assert.equal(limited.returned, 2)
  assert.equal(limited.truncated, true)

  await assert.rejects(getVariantContext(canvas, 'flow-1~step-a'), /Unknown saved variant/)
})

test('live freshness reports Inspector edits since the note without mutating context.md', async t => {
  const { root, canvas, preview } = createCanvasFixture(t)
  const ctxFile = join(root, 'context.md')
  writeFileSync(ctxFile, validDoc)
  runCanvas('add', canvas, 'var-edit', 'frame-1', 'Inline pills', preview, '/tasks', '--note', 'Inline pill bar', '--context', ctxFile)

  const contextPath = join(canvas, 'variants', 'var-edit', 'context.md')
  const beforeDisk = readFileSync(contextPath, 'utf8')
  const journal = variantJournal(join(canvas, 'variants', 'var-edit'), 'var-edit')
  await journal.handle({
    type: 'save',
    expectedRevision: 0,
    record: {
      id: randomUUID(),
      route: '/tasks',
      target: { tag: 'div', id: 'filters', slot: null, key: 'filters' },
      property: 'gap',
      before: '8px',
      requested: '12px',
      observed: '12px',
      restore: 'unique',
    },
  })

  const afterEdit = await getVariantContext(canvas, 'var-edit')
  assert.equal(afterEdit.currentRevision, 1)
  assert.equal(afterEdit.doc.docRevision, 0)
  assert.equal(afterEdit.editsSinceNote, true)
  assert.equal(afterEdit.freshnessNote, FRESHNESS_EDITED)
  assert.equal(readFileSync(contextPath, 'utf8'), beforeDisk)

  const report = await checkVariantContexts(canvas)
  assert.equal(report.ok, true)
  assert.equal(report.documented, 1)
  assert.equal(report.editedSinceNote, 1)

  const updated = await setVariantContext(canvas, 'var-edit', minimalDoc)
  assert.equal(updated.doc.docRevision, 1)
  assert.equal(updated.editsSinceNote, false)
  assert.equal(updated.freshnessNote, null)
  assert.equal(updated.doc.created, afterEdit.doc.created)
})

test('proposal refresh records prior variantId and accept leaves zero context files in app Git diff', async t => {
  const { root, canvas } = createCanvasFixture(t)
  const app = join(root, 'app-repo')
  mkdirSync(app)
  const git = (...args) => execFileSync('git', args, { cwd: app, encoding: 'utf8' })
  git('init', '--quiet')
  writeFileSync(join(app, 'index.js'), 'export const view = "before"\n')
  git('add', '.')

  const p1 = join(root, 'proposal-1')
  const map = JSON.parse(readFileSync(join(canvas, 'map.json'), 'utf8'))
  const target = {
    directory: canvas,
    origin: map.origin,
    context: proposalContext(map, 'http://127.0.0.1:4173/tasks'),
    id: 'variant-v1',
  }
  const created = createProposal(app, p1, target)
  writeFileSync(join(created.appRoot, 'index.js'), 'export const view = "after"\n')
  writeFileSync(join(p1, 'context.md'), '---\nquestion: "Missing decision"\n---\n\n## Why\n- Should fail fast.\n')

  // Validation rejects invalid proposal context.md before attempting a Vite build.
  await assert.rejects(
    publishProposal(p1, 'Inline pills', 'Filters', 'Short note'),
    /decision_needed/,
  )

  writeFileSync(join(p1, 'context.md'), validDoc)
  const p2 = join(root, 'proposal-2')
  const refreshed = await refreshProposal(p1, p2)
  assert.equal(refreshed.refreshedFrom.variantId, 'variant-v1')
  assert.notEqual(refreshed.canvasTarget.id, 'variant-v1')

  // Accepting the proposal applies only app/ changes; context.md never touches the Git app.
  await acceptProposal(p1)
  assert.equal(readFileSync(join(app, 'index.js'), 'utf8'), 'export const view = "after"\n')
  assert.equal(existsSync(join(app, 'context.md')), false)
  assert.equal(git('ls-files', '--others', '--exclude-standard').trim(), '')
})

test('canvas archive export/import preserves context.md and rejects credentials inside context.md', async t => {
  const { root, canvas, preview } = createCanvasFixture(t)
  const ctxFile = join(root, 'context.md')
  writeFileSync(ctxFile, validDoc)
  runCanvas('add', canvas, 'var-port', 'frame-1', 'Portable', preview, '/tasks', '--note', 'Portable note', '--context', ctxFile)

  const archive = join(root, 'bundle.zip')
  const imported = join(root, 'imported-canvas')
  runCanvas('export', canvas, archive, preview)
  runCanvas('import', archive, imported)

  const restored = await getVariantContext(imported, 'var-port')
  assert.equal(restored.hasContext, true)
  assert.equal(restored.doc.question, 'How do we keep three filters scannable without pushing the table down?')
  assert.equal(restored.doc.decisionNeeded, 'Confirm inline pills beat a collapsible drawer before wiring filters.')

  // A fake credential pattern inside context.md must fail export.
  const fakeToken = ['sk', 'live', '1234567890abcdefghij1234'].join('_')
  const secretDoc = `---\nquestion: "Leak check"\ndecision_needed: "none pending"\n---\n\n## Why\n- Token ${fakeToken}.\n`
  await setVariantContext(canvas, 'var-port', secretDoc)
  const blockedArchive = join(root, 'blocked.zip')
  assert.throws(() => runCanvas('export', canvas, blockedArchive, preview), /Possible credential/)
})

test('canvas context CLI supports list, get, set via stdin, and check failure on corrupt file', t => {
  const { canvas, preview } = createCanvasFixture(t)
  runCanvas('add', canvas, 'var-cli', 'frame-1', 'CLI test', preview, '/tasks', '--note', 'CLI note')

  const setOut = JSON.parse(execFileSync(
    process.execPath,
    [canvasCli, 'context', 'set', canvas, 'var-cli', '--file', '-'],
    { input: minimalDoc, encoding: 'utf8' },
  ))
  assert.equal(setOut.hasContext, true)
  assert.equal(setOut.doc.decisionNeeded, 'none pending')

  const listOut = JSON.parse(runCanvas('context', 'list', canvas, '--limit', '1'))
  assert.equal(listOut.total, 1)
  assert.equal(listOut.items[0].id, 'var-cli')
  assert.equal(listOut.items[0].label, 'CLI test')
  assert.equal(listOut.items[0].note, 'CLI note')

  const getOut = JSON.parse(runCanvas('context', 'get', canvas, 'var-cli'))
  assert.equal(getOut.doc.question, 'Does a single-line summary header reduce clutter?')

  const checkOk = JSON.parse(runCanvas('context', 'check', canvas))
  assert.equal(checkOk.ok, true)
  assert.equal(checkOk.documented, 1)

  writeFileSync(join(canvas, 'variants', 'var-cli', 'context.md'), 'not frontmatter\n')
  assert.throws(() => runCanvas('context', 'check', canvas))
})
