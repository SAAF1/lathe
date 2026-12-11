import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { setSectionOrientation } from '../../scripts/flow/section-docs.mjs'
import { addVariantComment } from '../../scripts/flow/variant-feedback.mjs'
import { addVariantMark } from '../../scripts/flow/variant-marks.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const serveScript = join(repoRoot, 'scripts/flow/serve.mjs')
const canvasCli = join(repoRoot, 'scripts/flow/canvas.mjs')

async function startCanvasServer(appDir, canvasDir) {
  const port = 5500 + Math.floor(Math.random() * 400)
  const child = spawn(process.execPath, [serveScript, appDir, String(port), canvasDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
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

test('Variant Review V4 supports Figma hotkeys, auto-saved Box/Arrow marks, native emoji chips, Loom threads, and focus trail', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'inspector-browser-v4-')))
  const appDir = join(root, 'app')
  const captureDir = join(root, 'capture')
  const canvasDir = join(root, 'canvas')
  const previewDir = join(root, 'preview')
  mkdirSync(appDir, { recursive: true })
  mkdirSync(captureDir, { recursive: true })
  mkdirSync(previewDir, { recursive: true })
  writeFileSync(join(appDir, 'index.html'), '<!doctype html><title>App</title><main><h1>Inbox</h1></main>\n')
  writeFileSync(join(previewDir, 'index.html'), '<!doctype html><title>Var A</title><main><h1>Ticket details</h1></main>\n')
  writeFileSync(join(captureDir, 'map.json'), JSON.stringify({
    origin: 'http://127.0.0.1:4173',
    viewport: { width: 1280, height: 800 },
    connections: [],
    frames: [{ id: 'frame-1', route: '/', label: 'Inbox', heading: 'Inbox', steps: [], checkpoint: [] }],
  }))
  execFileSync(process.execPath, [canvasCli, 'init', canvasDir, captureDir])
  execFileSync(process.execPath, [
    canvasCli, 'add', canvasDir, 'var-a', 'frame-1', 'Ticket details', previewDir, '/',
    '--section', 'Swap a Linear ticket', '--note', 'Inline picker',
  ])
  execFileSync(process.execPath, [
    canvasCli, 'add', canvasDir, 'var-b', 'frame-1', 'Choose a replacement', previewDir, '/',
    '--section', 'Swap a Linear ticket', '--note', 'Search state',
  ])
  execFileSync(process.execPath, [
    canvasCli, 'add', canvasDir, 'var-c', 'frame-1', 'Summary draft', previewDir, '/',
    '--section', 'Reports', '--note', 'Second section',
  ])
  await setSectionOrientation(canvasDir, 'Swap a Linear ticket', {
    problem: 'Let support reps swap a Linear ticket without losing their draft.',
  })
  const agentMark = await addVariantMark(canvasDir, 'var-a', {
    source: 'agent', kind: 'changed', rect: [0.1, 0.2, 0.4, 0.25], label: 'Blocking row',
  })
  const rootComment = await addVariantComment(canvasDir, 'var-a', {
    body: 'I kept the ticket picker inline so reps can still read their unsent reply while searching. Worth keeping?',
    author: { name: 'Agent', role: 'agent' },
    markId: agentMark.mark.id,
  })
  await addVariantComment(canvasDir, 'var-a', {
    body: 'Yeah keep it inline — definitely better than a modal.',
    author: { name: 'Reviewer', role: 'human' },
    parentId: rootComment.comment.id,
  })
  await addVariantComment(canvasDir, 'var-b', {
    body: 'Search state focuses the input immediately so keyboard users can filter by ticket ID.',
    author: { name: 'Agent', role: 'agent' },
  })

  const server = await startCanvasServer(appDir, canvasDir)
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER || undefined })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 880 } })
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(error.message))
    await page.goto(`${server.origin}/__inspector-flow/#context=1&frame=frame-1&page=%2F&view=canvas&variant=var-a`)
    const surface = page.getByRole('button', { name: 'Select Ticket details frame', exact: true })
    const focused = page.waitForResponse(response => response.url().endsWith('/marks') &&
      response.request().postDataJSON()?.action === 'focus')
    await surface.click()
    const firstFocus = (await (await focused).json()).value
    assert.equal(firstFocus.variantId, 'var-a')
    await surface.click()
    assert.equal(await page.getByRole('complementary', { name: 'Feedback' }).isVisible(), false)
    await page.locator('#inspector-toggle').click()

    // T3 Attention Queue replaces static All variants; clicking Swap a Linear ticket defaults to Filtered Canvas!
    const queue = page.getByRole('navigation', { name: 'Variant sections' })
    assert.equal(await queue.getByRole('button', { name: 'All variants' }).count(), 0)
    await queue.getByRole('button', { name: 'Swap a Linear ticket', exact: true }).click()

    await page.locator('body[data-variant-focus]').waitFor()
    const filterBar = page.locator('.variant-focus-bar')
    await filterBar.waitFor()
    assert.match(await filterBar.textContent(), /Swap a Linear ticket/)
    // Icon-only Canvas | Grid toggle starts on Canvas (zero text labels inside toggle).
    const canvasBtn = page.getByRole('button', { name: 'Canvas view', exact: true })
    const gridBtn = page.getByRole('button', { name: 'Grid view', exact: true })
    assert.equal(await canvasBtn.getAttribute('aria-pressed'), 'true')
    assert.equal(await gridBtn.getAttribute('aria-pressed'), 'false')
    assert.equal((await canvasBtn.textContent()).trim(), '')
    assert.equal((await gridBtn.textContent()).trim(), '')
    // Unified bottom dock (#sketch-toolbar) stays visible in Filtered Canvas with the Eye toggle.
    const canvasDock = page.locator('#sketch-toolbar')
    await canvasDock.waitFor()
    await canvasDock.getByRole('button', { name: 'Hide annotations' }).waitFor()

    // Placement-unified drawing on Filtered Canvas:
    // 1. Existing agent mark renders right on the Canvas variant frame.
    // Drawing R inside the frame even while annotations are hidden (👁 off) turns them back on and pins a screen mark (not a free sketch!).
    const canvasFrameA = page.locator('#map [data-variant="var-a"]')
    await canvasFrameA.locator('.canvas-mark-host .variant-review-box[data-kind="changed"]').waitFor()
    const frameRect = await canvasFrameA.boundingBox()
    await canvasDock.getByRole('button', { name: 'Hide annotations' }).click()
    await page.keyboard.press('r')
    await page.mouse.move(frameRect.x + frameRect.width * 0.6, frameRect.y + frameRect.height * 0.6)
    await page.mouse.down()
    await page.mouse.move(frameRect.x + frameRect.width * 0.85, frameRect.y + frameRect.height * 0.85)
    await page.mouse.up()
    await canvasFrameA.locator('.canvas-mark-host .variant-review-box[data-kind="reaction"]').waitFor()
    // Drawing R starting INSIDE an existing box clears the reaction strip and creates a second overlapping box instead of selecting the first.
    await page.keyboard.press('r')
    await canvasFrameA.locator('.vr-reaction-strip').waitFor({ state: 'hidden' })
    await page.mouse.move(frameRect.x + frameRect.width * 0.65, frameRect.y + frameRect.height * 0.65)
    await page.mouse.down()
    await page.mouse.move(frameRect.x + frameRect.width * 0.8, frameRect.y + frameRect.height * 0.8)
    await page.mouse.up()
    await page.waitForFunction(() => document.querySelectorAll('#map [data-variant="var-a"] .variant-review-box[data-kind="reaction"]').length === 2)
    // 2. Dragging R on open canvas space creates a free canvas sketch tagged to the filter + listed under "On the canvas" in Feedback.
    await page.keyboard.press('r')
    await page.mouse.move(Math.max(300, frameRect.x - 12), Math.max(120, frameRect.y + frameRect.height + 30))
    await page.mouse.down()
    await page.mouse.move(Math.max(360, frameRect.x + 80), Math.max(180, frameRect.y + frameRect.height + 90))
    await page.mouse.up()
    await page.locator('#canvas-sketch .sketch-rectangle').waitFor()
    await page.locator('#sketch-save').waitFor({ state: 'hidden' })
    const savedRectBox = await page.locator('#canvas-sketch .sketch-rectangle').boundingBox()
    // Escape deselects the canvas sketch -> right panel switches back from Design to Feedback showing "On the canvas".
    await page.keyboard.press('Escape')
    await page.locator('.vr-fb-canvas-group').waitFor()
    // Clicking the sketch's callsign chip in Feedback selects the canvas sketch (not a bogus __canvas__ screen mark).
    await page.locator('.vr-fb-canvas-group .vr-fb-handle').first().click()
    await page.locator('#canvas-sketch .sketch-rectangle[data-selected]').waitFor()
    await page.keyboard.press('Escape')
    // Cross-section sketch isolation: draw and delete a frame in Reports overlapping Swap a Linear ticket's rectangle -> reload -> rectangle survives!
    await queue.getByRole('button', { name: 'Reports', exact: true }).click()
    await page.locator('#canvas-sketch .sketch-rectangle').waitFor({ state: 'hidden' })
    await page.keyboard.press('f')
    await page.mouse.move(Math.max(290, savedRectBox.x - 30), Math.max(80, savedRectBox.y - 30))
    await page.mouse.down()
    await page.mouse.move(savedRectBox.x + savedRectBox.width + 40, savedRectBox.y + savedRectBox.height + 40)
    await page.mouse.up()
    await page.locator('#canvas-sketch .sketch-frame').waitFor()
    await page.locator('#sketch-save').waitFor({ state: 'hidden' })
    await page.keyboard.press('Backspace')
    await page.locator('#canvas-sketch .sketch-frame').waitFor({ state: 'hidden' })
    await page.locator('#sketch-save').waitFor({ state: 'hidden' })
    await page.reload()
    await page.locator('#workspace-sidebar').waitFor()
    await queue.getByRole('button', { name: 'Swap a Linear ticket', exact: true }).click()
    await page.locator('body[data-variant-focus]').waitFor()
    await page.locator('#canvas-sketch .sketch-rectangle').waitFor()
    // Clean up both canvas-drawn reaction marks so Grid assertions below start clean.
    for (const remaining of [1, 0]) {
      await canvasFrameA.locator('.canvas-mark-host .variant-review-box[data-kind="reaction"]').last().click()
      await canvasFrameA.locator('.vr-reaction-strip').getByRole('button', { name: 'Delete mark' }).click()
      await page.waitForFunction(n => document.querySelectorAll('#map [data-variant="var-a"] .variant-review-box[data-kind="reaction"]').length === n, remaining)
    }

    // Loom Feedback rail is docked on Filtered Canvas with threaded reply & inline blue callsign.
    const rail = page.getByRole('complementary', { name: 'Feedback' })
    await rail.waitFor()
    assert.match(await rail.textContent(), /Worth keeping\?/)
    assert.match(await rail.textContent(), /Yeah keep it inline/)
    assert.equal(await rail.locator('.vr-fb-msg.is-child').count(), 1)
    assert.equal(await rail.locator('.vr-fb-handle', { hasText: agentMark.mark.callsign }).count(), 1)

    // Flip icon-only toggle to Grid view -> keeps Filter Pill, scoped Layers, and docked Feedback rail.
    await gridBtn.click()
    const grid = page.getByRole('region', { name: 'Variants', exact: true })
    await grid.locator('.variant-review-orientation').waitFor()
    assert.equal(await gridBtn.getAttribute('aria-pressed'), 'true')
    assert.equal(await filterBar.isVisible(), true)
    const orientText = await grid.locator('.variant-review-orientation').textContent()
    assert.match(orientText, /Let support reps swap a Linear ticket/)
    assert.doesNotMatch(orientText, /views|open decision/i)

    // Removed V3 controls & old ↗ teleport button must not be present.
    assert.equal(await grid.getByRole('button', { name: 'Needs review' }).count(), 0)
    assert.equal(await grid.getByRole('button', { name: 'Highlights' }).count(), 0)
    assert.equal(await grid.getByRole('button', { name: 'Notes' }).count(), 0)
    assert.equal(await grid.getByRole('button', { name: /Show .* on canvas/ }).count(), 0)

    // Page-level comment badge renders at top-right of var-b (and not var-a whose comment is mark-pinned).
    const pageBadge = grid.locator('.variant-review-card[data-variant-id="var-b"] .vr-page-comment-badge')
    await pageBadge.waitFor()
    assert.equal(await grid.locator('.variant-review-card[data-variant-id="var-a"] .vr-page-comment-badge').count(), 0)

    // Bottom-center dock Eye hides/shows visual overlays (both drawn marks AND page comment badges) without hiding Feedback.
    const bottomDock = grid.locator('.vr-bottom-dock')
    await bottomDock.waitFor()
    await bottomDock.getByRole('button', { name: 'Hide annotations' }).click()
    await grid.locator('.variant-review-box[data-kind="changed"]').waitFor({ state: 'hidden' })
    await pageBadge.waitFor({ state: 'hidden' })
    assert.equal(await rail.isVisible(), true)
    await bottomDock.getByRole('button', { name: 'Show annotations' }).click()
    await grid.locator('.variant-review-box[data-kind="changed"]').waitFor()
    await pageBadge.waitFor()

    // Feedback lives as a native tab right after Edits inside #localhost-inspector-dock, and shares Hide UI + floating popover.
    const dock = page.locator('#localhost-inspector-dock')
    assert.equal(await grid.getByRole('button', { name: 'Hide feedback' }).count(), 0)
    await page.getByRole('button', { name: 'Collapse Inspector' }).click()
    await rail.waitFor({ state: 'hidden' })
    await pageBadge.click()
    await rail.waitFor()
    assert.equal(await dock.getAttribute('data-inspector-floating'), '')
    await grid.locator('.variant-review-orientation').click()
    await rail.waitFor({ state: 'hidden' })
    await grid.locator('.variant-review-box[data-kind="changed"]').click()
    await rail.waitFor()
    assert.equal(await dock.getAttribute('data-inspector-floating'), '')
    await grid.locator('.variant-review-orientation').click()
    await rail.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: 'Open Inspector' }).click()
    await rail.waitFor()
    assert.equal(await dock.getAttribute('data-inspector-floating'), null)
    assert.equal(await dock.getAttribute('data-inspector-open'), '')

    // Hovering a screen-level comment highlights its variant card cleanly.
    const unpinnedMsg = rail.locator('.vr-fb-msg:not([data-mark-id])').first()
    if (await unpinnedMsg.count()) {
      await unpinnedMsg.hover()
      await page.waitForFunction(() => Boolean(document.querySelector('.variant-review-card[data-hover-card]')))
    }

    // Column density slider inside the shared top-right pill switches 1 -> 3 columns cleanly.
    const slider = page.getByRole('slider', { name: 'Grid columns' })
    assert.equal(await slider.inputValue(), '1')
    await page.getByRole('button', { name: '3 columns' }).click()
    assert.equal(await slider.inputValue(), '3')
    await page.getByRole('button', { name: '1 column' }).click()
    assert.equal(await slider.inputValue(), '1')

    // Click-to-focus logs a focus event into review-marks.jsonl.
    await grid.locator('.variant-review-card[data-variant-id="var-b"]').click()
    await page.waitForFunction(() => document.querySelector('.variant-review-card[data-variant-id="var-b"]')?.hasAttribute('data-focused'))
    const title = rail.locator('.vr-fb-group[data-focused] .vr-fb-group-title')
    assert.equal(await title.evaluate(node => getComputedStyle(node).color), await rail.evaluate(node => getComputedStyle(node).color))

    // Press R (Figma hotkey) to draw a Box -> instant auto-save, auto-exit draw mode, callsign at front of strip.
    const preview = grid.locator('.variant-review-card[data-variant-id="var-a"] .variant-review-preview')
    await preview.scrollIntoViewIfNeeded()
    await page.keyboard.press('r')
    assert.equal(await grid.getByRole('button', { name: 'Draw box' }).getAttribute('aria-pressed'), 'true')
    const bounds = await preview.boundingBox()
    await page.mouse.move(bounds.x + bounds.width * 0.55, bounds.y + bounds.height * 0.55)
    await page.mouse.down()
    await page.mouse.move(bounds.x + bounds.width * 0.85, bounds.y + bounds.height * 0.8)
    await page.mouse.up()

    const savedBox = grid.locator('.variant-review-box[data-kind="reaction"]')
    await savedBox.waitFor()
    assert.equal(await grid.getByRole('button', { name: 'Draw box' }).getAttribute('aria-pressed'), 'false')

    // Minimal native ReactionStrip opens immediately with callsign at the front.
    const strip = grid.locator('.vr-reaction-strip')
    await strip.waitFor()
    const callsign = (await strip.locator('.vr-strip-callsign').textContent()).trim()
    assert.ok(callsign.length >= 3)
    assert.equal(await strip.locator('input').count(), 0)
    await strip.getByRole('button', { name: 'Thumbs down' }).click()
    await page.waitForFunction(() => document.querySelector('.vr-reaction-strip button[aria-label="Thumbs down"]')?.getAttribute('aria-pressed') === 'true')

    // Feedback rail shows native emoji chip.
    const downChip = rail.locator('.vr-fb-chip[aria-label="Thumbs down"]')
    await downChip.waitFor()
    assert.equal((await downChip.textContent()).trim(), '👎')

    // Shift+L draws an Arrow mark, auto-saves, and auto-exits draw mode.
    await page.keyboard.press('Shift+L')
    assert.equal(await grid.getByRole('button', { name: 'Draw arrow' }).getAttribute('aria-pressed'), 'true')
    await page.mouse.move(bounds.x + bounds.width * 0.15, bounds.y + bounds.height * 0.7)
    await page.mouse.down()
    await page.mouse.move(bounds.x + bounds.width * 0.45, bounds.y + bounds.height * 0.65)
    await page.mouse.up()
    await grid.locator('.vr-vector-mark').waitFor()
    assert.equal(await grid.getByRole('button', { name: 'Draw arrow' }).getAttribute('aria-pressed'), 'false')

    // Press T (Text tool), click preview, type note + Enter -> saves text mark, exits draw mode, appears in Feedback.
    await page.keyboard.press('t')
    assert.equal(await bottomDock.getByRole('button', { name: 'Add text' }).getAttribute('aria-pressed'), 'true')
    await page.mouse.click(bounds.x + bounds.width * 0.25, bounds.y + bounds.height * 0.45)
    const textInput = grid.locator('.vr-text-input')
    await textInput.waitFor()
    await textInput.fill('Align label with input')
    await textInput.press('Enter')
    await grid.locator('.vr-text-mark', { hasText: 'Align label with input' }).waitFor()
    assert.equal(await bottomDock.getByRole('button', { name: 'Add text' }).getAttribute('aria-pressed'), 'false')
    assert.match(await rail.textContent(), /Align label with input/)

    // Clicking existing box reopens strip and delete removes it.
    await savedBox.click()
    await strip.getByRole('button', { name: 'Delete mark' }).click()
    await page.waitForFunction(() => document.querySelectorAll('.variant-review-box[data-kind="reaction"]').length === 0)

    // Settle Swap a Linear ticket from the Attention Queue -> moves under collapsed Settled disclosure.
    await queue.locator('.vq-row').first().hover()
    await queue.getByRole('button', { name: 'Settle Swap a Linear ticket' }).click()
    const settledToggle = queue.getByRole('button', { name: /Settled/ })
    await settledToggle.waitFor()
    await settledToggle.click()
    await queue.getByRole('button', { name: 'Swap a Linear ticket', exact: true }).waitFor()

    // Clear filter (×) returns cleanly to the unfiltered whole-app canvas.
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await page.waitForFunction(() => !document.body.hasAttribute('data-variant-focus'))
    await grid.waitFor({ state: 'hidden' })

    const trail = await (await fetch(`${server.origin}/__inspector-flow/marks-trail`)).json()
    const focusIndex = trail.value.events.findIndex(event => event.eventId === firstFocus.eventId)
    assert.equal(trail.value.events[focusIndex + 1].action, 'add')
    const frameEvents = trail.value.events.filter(e => e.kind === 'frame' && e.action.startsWith('sketch_'))
    assert.deepEqual(frameEvents.map(e => e.action), ['sketch_add', 'sketch_delete'])
    assert.equal(frameEvents[0].sketchId, frameEvents[1].sketchId)
    assert.ok(trail.value.events.some(e => e.action === 'focus' && e.variantId === 'var-b'))
    assert.ok(trail.value.events.some(e => e.action === 'add' && e.shape === 'box' && e.callsign === callsign))
    assert.ok(trail.value.events.some(e => e.action === 'update' && e.reaction === 'down'))
    assert.ok(trail.value.events.some(e => e.action === 'add' && e.shape === 'arrow'))
    assert.ok(trail.value.events.some(e => e.action === 'add' && e.shape === 'text' && e.note === 'Align label with input'))
    assert.ok(trail.value.events.some(e => e.action === 'delete' && e.callsign === callsign))
    assert.ok(trail.value.events.some(e => e.action === 'settle' && e.section === 'Swap a Linear ticket'))
    assert.deepEqual(pageErrors, [], 'no uncaught page errors during canvas/grid review')
  } finally {
    await browser.close()
    await server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
