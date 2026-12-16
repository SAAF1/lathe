import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { collectPagePositions, findBoxes } from '../../scripts/flow/capture-positions.mjs'
import { setSectionOrientation } from '../../scripts/flow/section-docs.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const serveScript = join(repoRoot, 'scripts/flow/serve.mjs')
const canvasCli = join(repoRoot, 'scripts/flow/canvas.mjs')
const summary = 'Let support reps swap the linked ticket from the reply view without losing the draft they are halfway through writing.'

async function startCanvasServer(appDir, canvasDir) {
  const port = 5500 + Math.floor(Math.random() * 400)
  const child = spawn(process.execPath, [serveScript, appDir, String(port), canvasDir], { stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => {
    let stderr = ''
    child.stdout.on('data', chunk => { if (String(chunk).includes(`listening on ${port}`)) resolve() })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('exit', code => reject(Error(`serve.mjs exited ${code}: ${stderr}`)))
  })
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => {
      if (child.exitCode !== null) { resolve(); return }
      child.once('exit', () => resolve())
      child.kill('SIGTERM')
    }),
  }
}

// Screen rectangles of the summary and everything it must stay clear of.
function readGeometry(page) {
  return page.evaluate(() => {
    const rect = node => { const r = node.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
    const sections = [...document.querySelectorAll('#map > .variant-section')].map(section => ({
      name: section.getAttribute('aria-label'),
      surface: rect(section.firstElementChild),
      title: rect(section.querySelector(':scope > .variant-section-surface > h2')),
      cards: [...section.querySelectorAll('[data-variant]')].filter(node => !node.hidden).map(rect),
      summaries: [...section.querySelectorAll('.variant-section-summary')].map(node => ({ text: node.textContent, box: rect(node) })),
    }))
    return { sections }
  })
}

const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
const drawn = box => box.right > box.left && box.bottom > box.top
const titleToCards = section => section.cards[0].top - section.title.bottom

function assertClear(geometry) {
  const [above, middle, below] = geometry.sections
  assert.deepEqual(geometry.sections.map(section => section.name), ['Reports', 'Swap a ticket', 'Archive'])
  assert.equal(above.summaries.length, 0, 'a section without a summary renders no summary node')
  assert.equal(below.summaries.length, 0, 'a section without a summary renders no summary node')
  assert.equal(middle.summaries.length, 1)
  const box = middle.summaries[0].box
  assert.equal(middle.summaries[0].text, summary)
  assert.ok(drawn(box), 'the summary is drawn')
  assert.ok(box.top >= middle.surface.top && box.bottom <= middle.surface.bottom, 'the summary sits inside its own section')
  assert.ok(box.top >= middle.title.bottom, 'the summary sits below the title')
  for (const card of middle.cards) assert.ok(box.bottom <= card.top, 'the summary ends above the first row of cards')
  for (const other of [above, below].filter(section => drawn(section.surface))) {
    assert.ok(!overlaps(box, other.surface), 'the summary stays clear of ' + other.name)
    assert.ok(!overlaps(box, other.title), 'the summary stays clear of the ' + other.name + ' title')
    for (const card of other.cards) assert.ok(!overlaps(box, card))
  }
  return box
}

test('Canvas shows a quiet section summary under the title without colliding with rows or cards', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inspector-section-summary-')))
  const appDir = join(root, 'app'), captureDir = join(root, 'capture'), canvasDir = join(root, 'canvas'), previewDir = join(root, 'preview')
  for (const dir of [appDir, captureDir, previewDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(appDir, 'index.html'), '<!doctype html><title>App</title><main><h1>Inbox</h1></main>\n')
  writeFileSync(join(previewDir, 'index.html'), '<!doctype html><title>Variant</title><main><h1>Ticket</h1></main>\n')
  writeFileSync(join(captureDir, 'map.json'), JSON.stringify({
    origin: 'http://127.0.0.1:4173', viewport: { width: 1280, height: 800 }, connections: [],
    frames: [{ id: 'frame-1', route: '/', label: 'Inbox', heading: 'Inbox', steps: [], checkpoint: [] }],
  }))
  execFileSync(process.execPath, [canvasCli, 'init', canvasDir, captureDir])
  // One section per row, so the summarized section has a row above and below it.
  const mapFile = join(canvasDir, 'map.json')
  writeFileSync(mapFile, JSON.stringify({ ...JSON.parse(readFileSync(mapFile, 'utf8')), variantGroupsPerRow: 1 }))
  for (const [id, label, section] of [['var-r', 'Weekly report', 'Reports'], ['var-a', 'Inline picker', 'Swap a ticket'],
    ['var-b', 'Search state', 'Swap a ticket'], ['var-z', 'Archived list', 'Archive']]) {
    execFileSync(process.execPath, [canvasCli, 'add', canvasDir, id, 'frame-1', label, previewDir, '/', '--section', section])
  }
  await setSectionOrientation(canvasDir, 'Swap a ticket', { problem: summary })

  const server = await startCanvasServer(appDir, canvasDir)
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER || undefined })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.goto(`${server.origin}/__inspector-flow/#context=1&frame=frame-1&page=%2F&view=canvas`)
    await page.locator('#map .variant-section-summary').waitFor({ state: 'attached' })
    // The summary arrives with review context, then layout measures it once more.
    await page.waitForTimeout(300)
    const unfiltered = await readGeometry(page)
    const box = assertClear(unfiltered)
    const [above, middle, below] = unfiltered.sections
    // Stacked rows keep every title clear of the section above it.
    assert.ok(above.surface.bottom <= middle.title.top)
    assert.ok(middle.surface.bottom <= below.title.top)
    // Sections without a summary keep identical title-to-card spacing; the
    // summarized one grows by exactly its summary plus the 12px gap.
    const scale = (middle.title.bottom - middle.title.top) / 43.2
    assert.ok(Math.abs(titleToCards(above) - titleToCards(below)) < 0.5)
    assert.ok(Math.abs(titleToCards(middle) - titleToCards(below) - (box.bottom - box.top) - 12 * scale) < 1)

    // Section focus keeps the same summary clear of the title and cards.
    await page.locator('#map').getByRole('button', { name: 'Focus Swap a ticket on canvas' }).evaluate(button => button.click())
    await page.locator('body[data-variant-focus]').waitFor()
    await page.waitForTimeout(300)
    const focused = await readGeometry(page)
    assertClear(focused)

    // Grid view shows the same plain-English summary.
    await page.getByRole('button', { name: 'Grid view', exact: true }).click()
    const orientation = page.getByRole('region', { name: 'Variants', exact: true }).locator('.variant-review-orientation')
    await orientation.waitFor()
    assert.equal((await orientation.textContent()).trim(), summary)
    assert.deepEqual(pageErrors, [])

    // A form with <input name="id"> shadows form.id with an HTMLInputElement; collectPagePositions must not crash.
    const formPage = await browser.newPage({ viewport: { width: 800, height: 600 } })
    await formPage.setContent('<form><input name="id" placeholder="Record ID"><button type="submit">Save</button></form>')
    const measured = await collectPagePositions(formPage)
    await formPage.close()
    assert.ok(measured && findBoxes(measured, { role: 'button', text: 'Save' }).length === 1)
    assert.ok(findBoxes(measured, { role: 'textbox', text: 'Record ID' }).length === 1)
  } finally {
    await browser.close()
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
