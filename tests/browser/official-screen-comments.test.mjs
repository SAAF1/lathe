import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const project = fileURLToPath(new URL('../../', import.meta.url))
const exec = promisify(execFile)
const canvasCli = (...args) => exec(process.execPath, [join(project, 'scripts/flow/canvas.mjs'), ...args], { cwd: project })
const shots = process.env.SLICE_SHOTS || ''
const step = label => ({ role: 'button', label, inMain: true })
const title = id => id[0].toUpperCase() + id.slice(1)
const screen = (id, extra = {}) => ({ id, route: '/', label: title(id), heading: title(id), steps: [step(id)], checkpoint: [], ...extra })
const edge = (from, to) => ({ from, to, action: to, observed: true })
const frames = [
  screen('home', { steps: [] }), screen('inbox'), screen('reports'),
  screen('m1'), screen('m2'), screen('m3'), screen('m4'), screen('r1'), screen('r2'),
  { id: 'about', route: '/about', label: 'About', heading: 'About', steps: [], checkpoint: [] },
].map((frame, index) => ({ ...frame, checkpointVersion: 2, image: 'frame-' + (index + 1) + '.png' }))
const connections = [edge('home', 'inbox'), edge('home', 'reports'), ...['m1', 'm2', 'm3', 'm4'].map(id => edge('inbox', id)),
  edge('reports', 'r1'), edge('reports', 'r2')]
const viewport = { width: 900, height: 600 }
const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const zoomTo = (page, value) => page.locator('#zoom-preset').evaluate((select, next) => {
  select.value = next
  select.dispatchEvent(new Event('change', { bubbles: true }))
}, value)
const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))

async function startServer(canvas) {
  const port = 5100 + Math.floor(Math.random() * 300)
  const child = spawn(process.execPath, [join(project, 'scripts/flow/serve.mjs'), canvas, String(port), canvas], { stdio: ['ignore', 'pipe', 'pipe'] })
  await new Promise((resolve, reject) => {
    let stderr = ''
    child.stdout.on('data', chunk => { if (String(chunk).includes('listening on ' + port)) resolve() })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('exit', code => reject(Error('serve.mjs exited ' + code + ': ' + stderr)))
  })
  return { origin: 'http://127.0.0.1:' + port, close: () => new Promise(done => {
    if (child.exitCode !== null) done()
    else { child.once('exit', done); child.kill('SIGTERM') }
  }) }
}

async function prepareCanvas(root, browser) {
  const canvas = join(root, 'canvas'), preview = join(root, 'preview')
  await mkdir(join(canvas, 'variants'), { recursive: true })
  await mkdir(preview)
  await writeFile(join(preview, 'index.html'), '<!doctype html><title>Idea</title><main><h1>Idea</h1></main>\n')
  await writeFile(join(canvas, 'index.html'), '<!doctype html><title>App</title><main><h1>Home</h1></main>\n')
  await writeFile(join(canvas, 'canvas-project.json'), '{"version":1}')
  await writeFile(join(canvas, 'map.json'), JSON.stringify({ origin: 'http://127.0.0.1:1', viewport, frames, connections }))
  const painter = await browser.newPage({ viewport })
  for (const [index, frame] of frames.entries()) {
    await painter.setContent(`<body style="margin:0;background:hsl(${index * 40} 60% 88%);font:40px sans-serif"><h1 style="margin:40px">${frame.label}</h1></body>`)
    await writeFile(join(canvas, frame.image), await painter.screenshot())
  }
  await painter.close()
  for (const index of [1, 2, 3, 4]) await canvasCli('add', canvas, 'idea-' + index, 'reports', 'Idea ' + index, preview, '/', '--section', 'Reports ideas')
  // A screen that refresh detached: its feedback stays readable and answerable.
  const at = '2026-12-01T00:00:00.000Z'
  await mkdir(join(canvas, 'screens', 'gone'), { recursive: true })
  await writeFile(join(canvas, 'screens', 'gone', 'marks.json'), JSON.stringify({
    version: 1, revision: 2, disposition: null,
    marks: [
      { id: uuid(1), callsign: 'Zephyr', spokenRef: 'Old settings · Zephyr', source: 'user', kind: 'reaction', shape: 'box', rect: [0.1, 0.1, 0.3, 0.2], createdAt: at },
      { id: uuid(2), callsign: 'Quartz', spokenRef: 'Old settings · Quartz', source: 'user', kind: 'reaction', shape: 'box', reaction: 'down', rect: [0.5, 0.5, 0.2, 0.2], createdAt: at },
    ],
    comments: [{ id: uuid(3), parentId: null, author: { name: 'Reviewer', role: 'human', initials: 'RV' }, body: 'Old feedback kept', markId: uuid(1), reactions: [], createdAt: at }],
    detached: { at, label: 'Old settings', route: '/settings' },
  }))
  // A damaged marks.json on a mapped screen.
  await mkdir(join(canvas, 'screens', 'about'), { recursive: true })
  await writeFile(join(canvas, 'screens', 'about', 'marks.json'), '{"version": 1, "marks": [')
  // A recorded journey on the canvas: Comment must ignore it.
  const journeyId = 'a'.repeat(64), frameHex = 'b'.repeat(64)
  const journey = join(canvas, 'recorded-tests', 'journeys', journeyId)
  await mkdir(journey, { recursive: true })
  await writeFile(join(canvas, 'recorded-tests', 'suite.json'), JSON.stringify({ version: 1, rows: [{ status: 'flow', journey: journeyId }] }))
  await writeFile(join(journey, 'journey.json'), JSON.stringify({
    version: 1, id: journeyId, status: 'passed', title: 'Checkout flow',
    source: { runner: 'playwright', target: 'local', file: 'checkout.spec.ts' }, viewport: { width: 400, height: 300 }, connections: [],
    frames: [
      { id: frameHex, label: 'Step 1', width: 400, height: 300, image: `frame-${frameHex}.png`, assertions: [] },
      { id: 'c'.repeat(64), label: 'Step 2', width: 400, height: 300, image: `frame-${frameHex}.png`, assertions: [] },
    ],
  }))
  await writeFile(join(journey, `frame-${frameHex}.png`), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8X8AAAAASUVORK5CYII=', 'base64'))
  return canvas
}

const readMarks = async (canvas, frameId) => {
  const file = join(canvas, 'screens', frameId, 'marks.json')
  return existsSync(file) ? JSON.parse(await readFile(file, 'utf8')) : null
}

test('C comments attach to official screens and variant cards, save only on reaction or Enter, and never drift', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-screen-comments-')))
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER || undefined })
  let server
  try {
    const canvas = await prepareCanvas(root, browser)
    server = await startServer(canvas)
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    page.setDefaultTimeout(10000)
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const posts = []
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/marks')) posts.push(request.postDataJSON())
    })
    const writes = () => posts.filter(body => !['focus', 'selectElement'].includes(body.action))
    await page.goto(server.origin + '/__inspector-flow/#context=1&frame=home&page=%2F&view=canvas')
    await page.locator('body[data-workspace-ready][data-expanded]').waitFor()
    await page.locator('#sketch-toolbar:not([hidden])').waitFor()
    await zoomTo(page, '0.25')
    await settle(page)
    const viewportBox = await page.locator('#viewport').boundingBox()
    const photo = async frameId => {
      const box = await page.locator(`.flow-frame[data-frame="${frameId}"] img`).boundingBox()
      assert.ok(box, frameId + ' is on screen')
      return box
    }
    // Pans (wheel) until the element sits in the free part of the view; returns its box.
    const revealAt = async selector => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await page.locator(selector).first().waitFor({ state: 'attached' })
        const box = await page.locator(selector).first().boundingBox()
        if (box && box.x > viewportBox.x + 40 && box.x + box.width < viewportBox.x + viewportBox.width - 340 &&
            box.y > viewportBox.y + 60 && box.y + box.height < viewportBox.y + viewportBox.height - 160) return box
        const dx = box ? viewportBox.x + 200 - box.x : 0, dy = box ? viewportBox.y + 160 - box.y : 0
        await page.mouse.move(viewportBox.x + 24, viewportBox.y + viewportBox.height / 2)
        // One wheel step pans the canvas by twice its delta here.
        await page.mouse.wheel(-dx / 2, -dy / 2)
        await page.waitForTimeout(150)
        await settle(page)
      }
      return page.locator(selector).first().boundingBox()
    }
    const reveal = frameId => revealAt(`.flow-frame[data-frame="${frameId}"] img`)

    // 1. Toolbar: Eye | Comment | Region | Shape | Text, no hotkey letters printed in buttons.
    const toolbar = page.locator('#sketch-toolbar')
    const comment = toolbar.getByRole('button', { name: 'Comment', exact: true })
    assert.equal(await comment.getAttribute('title'), 'Comment (C)')
    assert.equal((await comment.textContent()).trim(), '')
    const labels = await toolbar.locator(':scope > button, :scope > .sketch-tool-group > .sketch-tool-primary').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label')))
    assert.deepEqual(labels.slice(0, 3), ['Hide annotations', 'Comment', 'Draw frame'])
    if (shots) await toolbar.screenshot({ path: join(shots, 'toolbar.png') })
    await page.keyboard.press('c')
    assert.equal(await comment.getAttribute('aria-pressed'), 'true')
    await page.keyboard.press('c')
    assert.equal(await comment.getAttribute('aria-pressed'), 'false')
    await page.keyboard.press('c')
    await page.keyboard.press('Escape')
    assert.equal(await comment.getAttribute('aria-pressed'), 'false')

    // 2. Deferred save: a C click opens the box with no request; Escape and an empty click-away both discard it.
    const m1 = await reveal('m1')
    await page.keyboard.press('c')
    await page.mouse.click(m1.x + m1.width * 0.3, m1.y + m1.height * 0.4)
    const box = page.locator('.vr-comment-box')
    await box.waitFor()
    assert.equal(await box.locator('.vr-cb-callsign').evaluate(node => node.textContent.trim().length > 2), true)
    assert.equal(await box.getByRole('button', { name: /Thumbs up|Thumbs down|Love/ }).count(), 3)
    await box.getByRole('button', { name: 'Cancel comment' }).waitFor()
    assert.equal(await box.getByRole('textbox', { name: 'Add a comment' }).getAttribute('placeholder'), 'Add a comment…')
    assert.equal(await box.getByRole('textbox', { name: 'Add a comment' }).evaluate(node => node === document.activeElement), true)
    assert.equal(await box.getByRole('button', { name: 'Send comment' }).isVisible(), false)
    assert.equal(await box.locator('.variant-review-focus-dot').count(), 0, 'no blue dot beside the callsign')
    if (shots) {
      const open = await box.boundingBox()
      await page.screenshot({ path: join(shots, 'inline-box-open.png'),
        clip: { x: Math.max(0, open.x - 120), y: Math.max(0, open.y - 90), width: open.width + 240, height: open.height + 140 } })
    }
    await page.keyboard.press('Escape')
    await box.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.vr-pin-mark').count(), 0)
    await page.mouse.click(m1.x + m1.width * 0.5, m1.y + m1.height * 0.5)
    await box.waitFor()
    await page.mouse.click(viewportBox.x + 20, viewportBox.y + viewportBox.height - 30)
    await box.waitFor({ state: 'detached' })
    await page.keyboard.press('Escape')
    assert.deepEqual(writes(), [], 'cancelled comments make no server writes')
    assert.equal(await readMarks(canvas, 'm1'), null)

    // 3. One-click reaction on a draft saves the pin at once.
    await page.keyboard.press('c')
    await page.mouse.click(m1.x + m1.width * 0.3, m1.y + m1.height * 0.4)
    await box.getByRole('button', { name: 'Thumbs up' }).click()
    await page.locator('[data-screen-frame="m1"] .vr-pin-mark:not([data-draft])').waitFor()
    const pinned = (await readMarks(canvas, 'm1')).marks
    assert.equal(pinned.length, 1)
    assert.deepEqual([pinned[0].shape, pinned[0].intent, pinned[0].reaction], ['pin', 'comment', 'up'])
    assert.ok(pinned[0].rect[2] < 0.02 && pinned[0].rect[3] < 0.02)
    await page.keyboard.press('Escape')
    await page.mouse.click(viewportBox.x + 20, viewportBox.y + viewportBox.height - 30)

    // 4. A >220-character comment on a C box goes through the comment action, collapses to the tag,
    // and shows in Feedback under the screen's real title.
    const longText = 'Spacing between the inbox rows feels cramped on wide screens. '.repeat(6).trim()
    assert.ok(longText.length > 350)
    let m3 = await reveal('m3')
    await page.keyboard.press('c')
    await page.mouse.move(m3.x + m3.width * 0.2, m3.y + m3.height * 0.25)
    await page.mouse.down()
    await page.mouse.move(m3.x + m3.width * 0.6, m3.y + m3.height * 0.55, { steps: 4 })
    await page.mouse.up()
    await box.waitFor()
    assert.deepEqual(writes().filter(body => body.variantId === 'screen:m3'), [], 'a drawn box waits for Enter')
    const field = box.getByRole('textbox', { name: 'Add a comment' })
    await field.fill(longText)
    await box.getByRole('button', { name: 'Send comment' }).waitFor()
    await field.press('Enter')
    await box.waitFor({ state: 'detached' })
    await page.waitForFunction(() => document.querySelector('.vr-fb-group[data-variant-id="screen:m3"] .vr-fb-body')?.textContent.length > 350)
    const saved = await readMarks(canvas, 'm3')
    assert.equal(saved.marks.length, 1)
    assert.deepEqual([saved.marks[0].shape, saved.marks[0].intent, saved.marks[0].note], ['box', 'comment', undefined])
    assert.equal(saved.comments.length, 1)
    assert.equal(saved.comments[0].body, longText)
    assert.equal(saved.comments[0].markId, saved.marks[0].id)
    assert.equal(saved.comments[0].author.role, 'human')
    const commentPost = writes().find(body => body.action === 'comment' && body.variantId === 'screen:m3')
    assert.equal(commentPost.body, longText)
    assert.equal(Object.hasOwn(writes().find(body => body.action === 'add' && body.variantId === 'screen:m3'), 'note'), false)
    const tag = page.locator('[data-screen-frame="m3"] .variant-review-box[data-comment="true"] .variant-review-mark-tag')
    await tag.waitFor()
    assert.equal(await tag.textContent(), saved.marks[0].callsign)
    const rail = page.getByRole('complementary', { name: 'Feedback' })
    await rail.waitFor()
    assert.equal((await rail.locator('.vr-fb-group[data-variant-id="screen:m3"] .vr-fb-group-title').textContent()).trim(), 'M3',
      'the first mark on a screen shows its real title, not the frame ID')
    if (shots) await page.screenshot({ path: join(shots, 'collapsed-tag-and-rail.png') })

    // 5. 0 px drift: collapsing and expanding a lane above moves m3 and its mark together.
    const offsetOf = () => page.evaluate(() => {
      const card = document.querySelector('.flow-frame[data-frame="m3"] img').getBoundingClientRect()
      const mark = document.querySelector('[data-screen-frame="m3"] .variant-review-box').getBoundingClientRect()
      return { cardTop: card.top, dx: mark.left - card.left, dy: mark.top - card.top, w: mark.width / card.width }
    })
    const before = await offsetOf()
    await page.getByRole('button', { name: 'Collapse Reports ideas rows' }).evaluate(button => button.click())
    await settle(page)
    const collapsed = await offsetOf()
    assert.ok(Math.abs(collapsed.cardTop - before.cardTop) > 10, 'm3 moved when the lane collapsed')
    for (const key of ['dx', 'dy', 'w']) assert.ok(Math.abs(collapsed[key] - before[key]) < 0.5, `${key} drift ${collapsed[key]} vs ${before[key]}`)
    await page.getByRole('button', { name: 'Expand Reports ideas rows' }).evaluate(button => button.click())
    await settle(page)
    const expanded = await offsetOf()
    for (const key of ['dx', 'dy', 'w']) assert.ok(Math.abs(expanded[key] - before[key]) < 0.5, `${key} drift after expand`)

    // 6. C on a variant card (.linked-frame) stores under the variant ID.
    const idea = page.locator('[data-variant="idea-1"]')
    const ideaBox = await revealAt('[data-variant="idea-1"]')
    await page.keyboard.press('c')
    await page.mouse.click(ideaBox.x + ideaBox.width * 0.5, ideaBox.y + ideaBox.height * 0.6)
    await box.waitFor()
    await box.getByRole('textbox', { name: 'Add a comment' }).fill('Variant headline needs more contrast')
    await box.getByRole('textbox', { name: 'Add a comment' }).press('Enter')
    await idea.locator('.canvas-mark-host .vr-pin-mark').waitFor()
    await page.waitForFunction(() => document.querySelector('.vr-fb-group[data-variant-id="idea-1"]')?.textContent.includes('Variant headline'))
    assert.ok(writes().some(body => body.action === 'add' && body.variantId === 'idea-1' && body.shape === 'pin'))
    assert.ok(writes().some(body => body.action === 'comment' && body.variantId === 'idea-1'))

    // 7. Live official screen: marks float above #app-preview and a click syncs Feedback.
    let home = await reveal('home')
    if (!await page.locator('.flow-frame.active[data-frame="home"]').count()) {
      await page.locator('.flow-frame[data-frame="home"]').click({ position: { x: 40, y: 80 } })
    }
    await page.locator('.flow-frame.active[data-frame="home"]').waitFor({ state: 'attached' })
    await page.waitForFunction(() => getComputedStyle(document.querySelector('#app-preview')).visibility === 'visible')
    home = await photo('home')
    await page.keyboard.press('c')
    await page.mouse.click(home.x + home.width * 0.7, home.y + home.height * 0.3)
    await page.locator('#live-step-marks[data-live-variant="screen:home"] .vr-comment-box').waitFor()
    await page.locator('.vr-comment-box').getByRole('textbox', { name: 'Add a comment' }).fill('Hero copy is too long')
    await page.keyboard.press('Enter')
    const livePin = page.locator('#live-step-marks[data-live-variant="screen:home"] .vr-pin-mark')
    await livePin.waitFor({ state: 'visible' })
    assert.equal(await livePin.evaluate(node => node.contains(document.elementFromPoint(...(r => [r.x + r.width / 2, r.y + r.height / 2])(node.getBoundingClientRect())))), true,
      'the pin sits above the live app')
    await page.mouse.click(viewportBox.x + 20, viewportBox.y + viewportBox.height - 30)
    await livePin.click()
    await rail.locator('.vr-fb-msg[data-active="true"]', { hasText: 'Hero copy is too long' }).waitFor()
    await page.locator('#live-step-marks .vr-comment-box').waitFor()
    await page.keyboard.press('Escape')

    // 8. Recorded journeys ignore C; an unreadable marks.json refuses quietly; detached screens stay answerable.
    await zoomTo(page, 'fit')
    await settle(page)
    const before8 = writes().length
    const recorded = await page.locator('.flow-frame[data-recorded-frame] img').first().boundingBox()
    await page.keyboard.press('c')
    await page.mouse.click(recorded.x + recorded.width / 2, recorded.y + recorded.height / 2)
    await settle(page)
    assert.equal(await box.count(), 0, 'no comment box on a recorded journey')
    const about = await photo('about')
    await page.mouse.click(about.x + about.width / 2, about.y + about.height / 2)
    await settle(page)
    assert.equal(await box.count(), 0, 'no comment box on an unreadable screen')
    await rail.locator('.vr-fb-error', { hasText: 'could not be read' }).waitFor()
    await page.keyboard.press('Escape')
    assert.equal(writes().length, before8)
    await rail.locator('.vr-fb-group[data-variant-id="screen:about"] .vr-fb-note', { hasText: 'could not be read' }).waitFor()
    const gone = rail.locator('.vr-fb-group[data-variant-id="screen:gone"]')
    await gone.locator('.vr-fb-note', { hasText: 'No longer in this map' }).waitFor()
    assert.equal(await page.locator('[data-screen-frame="gone"]').count(), 0, 'a detached screen has no place for new marks')
    await gone.locator('.vr-fb-msg', { hasText: 'Old feedback kept' }).click()
    const reply = gone.getByRole('textbox', { name: 'Reply to Zephyr' })
    await reply.fill('Still relevant after the redesign')
    await reply.press('Enter')
    await gone.locator('.vr-fb-msg.is-child', { hasText: 'Still relevant' }).waitFor()
    await gone.locator('.vr-fb-msg', { hasText: 'Old feedback kept' }).hover()
    await gone.locator('.vr-fb-msg', { hasText: 'Old feedback kept' }).getByRole('button', { name: 'React' }).click()
    await gone.getByRole('group', { name: 'Choose reaction' }).getByRole('button', { name: 'Thumbs up' }).click()
    const quartz = gone.locator('.vr-fb-msg[data-mark-id="' + uuid(2) + '"]')
    await quartz.hover()
    await quartz.getByRole('button', { name: 'Delete mark' }).click()
    await quartz.waitFor({ state: 'detached' })
    const detached = await readMarks(canvas, 'gone')
    assert.deepEqual(detached.marks.map(mark => mark.callsign), ['Zephyr'])
    assert.deepEqual(detached.comments.find(item => item.id === uuid(3)).reactions, ['up'])
    const replied = detached.comments.find(item => item.body === 'Still relevant after the redesign')
    assert.deepEqual([replied.parentId, replied.markId], [uuid(3), uuid(1)])
    assert.equal(detached.detached.label, 'Old settings')

    // 9. Grid view: C and the same 2-row box on a variant card.
    await page.locator('#map').getByRole('button', { name: 'Focus Reports ideas on canvas' }).evaluate(button => button.click())
    await page.locator('body[data-variant-focus]').waitFor()
    await page.getByRole('button', { name: 'Grid view', exact: true }).click()
    const grid = page.getByRole('region', { name: 'Variants', exact: true })
    const dockComment = grid.locator('.vr-bottom-dock').getByRole('button', { name: 'Comment', exact: true })
    await dockComment.waitFor()
    await page.keyboard.press('c')
    assert.equal(await dockComment.getAttribute('aria-pressed'), 'true')
    const gridPreview = grid.locator('.variant-review-card[data-variant-id="idea-2"] .variant-review-preview')
    await gridPreview.scrollIntoViewIfNeeded()
    const gp = await gridPreview.boundingBox()
    await page.mouse.click(gp.x + gp.width * 0.4, gp.y + gp.height * 0.4)
    const gridBox = grid.locator('.vr-comment-box')
    await gridBox.waitFor()
    assert.equal(writes().filter(body => body.variantId === 'idea-2').length, 0)
    await gridBox.getByRole('textbox', { name: 'Add a comment' }).fill('Grid view comment')
    await gridBox.getByRole('button', { name: 'Send comment' }).click()
    await gridBox.waitFor({ state: 'detached' })
    await grid.locator('.variant-review-card[data-variant-id="idea-2"] .vr-pin-mark').waitFor()
    await rail.locator('.vr-fb-body', { hasText: 'Grid view comment' }).waitFor()
    assert.equal(await dockComment.getAttribute('aria-pressed'), 'false')
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await page.locator('body:not([data-variant-focus])').waitFor()

    // 10. The long comment survives a reload; clicking the tag reopens the box and Feedback.
    await page.reload()
    await page.locator('body[data-workspace-ready][data-expanded]').waitFor()
    await zoomTo(page, '0.25')
    m3 = await reveal('m3')
    const reloadedTag = page.locator('[data-screen-frame="m3"] .variant-review-mark-tag')
    await reloadedTag.waitFor()
    await reloadedTag.click()
    await page.locator('[data-screen-frame="m3"] .vr-comment-box').waitFor()
    await rail.locator('.vr-fb-group[data-variant-id="screen:m3"] .vr-fb-group-title', { hasText: 'M3' }).waitFor()
    assert.equal(await rail.locator('.vr-fb-group[data-variant-id="screen:m3"] .vr-fb-body').textContent(), longText)
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Comment draft recovery, Escape cleanup, reaction toggling, and Grid redraw safety', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-comments-p1-')))
  const browser = await chromium.launch({ executablePath: process.env.INSPECTOR_BROWSER || undefined })
  let server
  try {
    const canvas = await prepareCanvas(root, browser)
    server = await startServer(canvas)
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))

    await page.goto(server.origin + '/__inspector-flow/#context=1&frame=home&page=%2F&view=canvas')
    await page.locator('body[data-workspace-ready][data-expanded]').waitFor()
    await zoomTo(page, '0.25')
    const rail = page.locator('.vr-feedback-rail')
    const viewportBox = await page.locator('#viewport').boundingBox()
    const reveal = async frameId => {
      const sel = `.flow-frame[data-frame="${frameId}"] img`
      for (let attempt = 0; attempt < 5; attempt++) {
        await page.locator(sel).first().waitFor({ state: 'attached' })
        const b = await page.locator(sel).first().boundingBox()
        if (b && b.x > viewportBox.x + 40 && b.x + b.width < viewportBox.x + viewportBox.width - 340 &&
            b.y > viewportBox.y + 60 && b.y + b.height < viewportBox.y + viewportBox.height - 160) return b
        await page.mouse.move(viewportBox.x + 24, viewportBox.y + viewportBox.height / 2)
        await page.mouse.wheel(-(viewportBox.x + 200 - b.x) / 2, -(viewportBox.y + 160 - b.y) / 2)
        await page.waitForTimeout(150)
        await settle(page)
      }
      return page.locator(sel).first().boundingBox()
    }

    // P1 #4: Type text, click outside (text stays), then Escape clears both box AND draft pin.
    const m1 = await reveal('m1')
    await page.keyboard.press('c')
    await page.mouse.click(m1.x + m1.width * 0.4, m1.y + m1.height * 0.4)
    const box = page.locator('.vr-comment-box')
    await box.waitFor()
    await box.getByRole('textbox', { name: 'Add a comment' }).fill('Draft to cancel')
    await page.mouse.click(m1.x - 10, m1.y + 10)
    await settle(page)
    assert.equal(await box.count(), 1, 'clicking outside keeps typed draft')
    await page.keyboard.press('Escape')
    await settle(page)
    if (await box.count()) await page.keyboard.press('Escape')
    await box.waitFor({ state: 'detached' })
    assert.equal(await page.locator('.vr-pin-mark[data-draft]').count(), 0, 'Escape leaves no ghost draft pin')

    // P1 #5 + P2 focus: Reaction toggles on -> off -> on (3rd click works!) and keeps keyboard focus in input.
    await page.keyboard.press('c')
    await page.mouse.click(m1.x + m1.width * 0.5, m1.y + m1.height * 0.5)
    await box.waitFor()
    const upBtn = box.getByRole('button', { name: 'Thumbs up' })
    await upBtn.click()
    await page.locator('[data-screen-frame="m1"] .vr-pin-mark:not([data-draft])').waitFor()
    assert.equal(await upBtn.getAttribute('aria-pressed'), 'true')
    await upBtn.click()
    await page.waitForFunction(() => document.querySelector('.vr-comment-box button[aria-label="Thumbs up"]')?.getAttribute('aria-pressed') === 'false')
    await upBtn.click()
    await page.waitForFunction(() => document.querySelector('.vr-comment-box button[aria-label="Thumbs up"]')?.getAttribute('aria-pressed') === 'true')
    await page.keyboard.type('typed after react')
    assert.equal(await box.getByRole('textbox', { name: 'Add a comment' }).inputValue(), 'typed after react', 'focus returns to input after reaction')

    // P1 #3: Unsent text on a saved mark survives clicking away and reopening, AND survives a failed comment POST.
    await page.mouse.click(m1.x - 10, m1.y + 10)
    await box.waitFor({ state: 'detached' })
    await page.locator('[data-screen-frame="m1"] .vr-pin-mark').click()
    await box.waitFor()
    assert.equal(await box.getByRole('textbox', { name: 'Add a comment' }).inputValue(), 'typed after react', 'unsent text restored on reopen')
    let failCommentOnce = true
    await page.route('**/__inspector-flow/marks', async route => {
      if (route.request().method() === 'POST' && failCommentOnce && route.request().postData()?.includes('"action":"comment"')) {
        failCommentOnce = false
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Comment write failed' }) })
        return
      }
      await route.continue()
    })
    await box.getByRole('textbox', { name: 'Add a comment' }).press('Enter')
    await rail.locator('.vr-fb-error', { hasText: 'Comment write failed' }).waitFor()
    await page.mouse.click(m1.x - 10, m1.y + 10)
    await box.waitFor({ state: 'detached' })
    await page.locator('[data-screen-frame="m1"] .vr-pin-mark').click()
    await box.waitFor()
    assert.equal(await box.getByRole('textbox', { name: 'Add a comment' }).inputValue(), 'typed after react', 'failed comment text survives click-away and reopen')
    await box.getByRole('textbox', { name: 'Add a comment' }).fill('')
    await page.keyboard.press('Escape')

    // P1 #6: Unfinished Canvas comment shows an explicit error naming the screen when pressing C in Grid.
    const m2 = await reveal('m2')
    await page.keyboard.press('c')
    await page.mouse.click(m2.x + m2.width * 0.5, m2.y + m2.height * 0.5)
    await box.waitFor()
    await box.getByRole('textbox', { name: 'Add a comment' }).fill('Unfinished on M2')
    await page.locator('#map').getByRole('button', { name: 'Focus Reports ideas on canvas' }).evaluate(button => button.click())
    await page.locator('body[data-variant-focus]').waitFor()
    await page.getByRole('button', { name: 'Grid view', exact: true }).click()
    const grid = page.getByRole('region', { name: 'Variants', exact: true })
    const gridPreview = grid.locator('.variant-review-card[data-variant-id="idea-2"] .variant-review-preview')
    await gridPreview.waitFor()
    await gridPreview.scrollIntoViewIfNeeded()
    await page.keyboard.press('c')
    assert.equal(await grid.locator('.vr-bottom-dock').getByRole('button', { name: 'Comment', exact: true }).getAttribute('aria-pressed'), 'true')
    const gp = await gridPreview.boundingBox()
    await page.mouse.click(gp.x + gp.width * 0.5, gp.y + gp.height * 0.5)
    await rail.locator('.vr-fb-error', { hasText: 'M2' }).waitFor({ timeout: 5000 })

    // Clear the Canvas draft, then verify P1 #1 (Grid redraw keeps half-typed comment) & P1 #2 (failed save from Design tab keeps C working).
    await page.getByRole('button', { name: 'Clear filter' }).click()
    await page.locator('body:not([data-variant-focus])').waitFor()
    await page.keyboard.press('Escape')
    await settle(page)
    if (await box.count()) await page.keyboard.press('Escape')
    await box.waitFor({ state: 'detached' })

    await page.locator('#map').getByRole('button', { name: 'Focus Reports ideas on canvas' }).evaluate(button => button.click())
    await page.locator('body[data-variant-focus]').waitFor()
    await page.getByRole('button', { name: 'Grid view', exact: true }).click()
    await gridPreview.waitFor()
    await page.keyboard.press('c')
    const gp2 = await gridPreview.boundingBox()
    await page.mouse.click(gp2.x + gp2.width * 0.4, gp2.y + gp2.height * 0.4)
    const gridBox = grid.locator('.vr-comment-box')
    await gridBox.waitFor()
    const gridInput = gridBox.getByRole('textbox', { name: 'Add a comment' })
    await gridInput.fill('Keep across tab switch')
    const selectTab = tab => page.evaluate(name => {
      document.querySelector('#localhost-inspector-dock')?.firstElementChild
        ?.dispatchEvent(new CustomEvent('select-workspace-tab', { detail: { tab: name } }))
    }, tab)
    await selectTab('design')
    await selectTab('feedback')
    await settle(page)
    assert.equal(await grid.locator('.vr-comment-box').getByRole('textbox', { name: 'Add a comment' }).inputValue(), 'Keep across tab switch', 'Grid redraw does not wipe typed draft')

    // P1 #2: Switch to Design tab and fail the add POST; text stays and C stays functional.
    await selectTab('design')
    let failAddOnce = true
    await page.route('**/__inspector-flow/marks', async route => {
      if (route.request().method() === 'POST' && failAddOnce && route.request().postData()?.includes('"action":"add"')) {
        failAddOnce = false
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Add failed' }) })
        return
      }
      await route.continue()
    })
    await grid.locator('.vr-comment-box').getByRole('textbox', { name: 'Add a comment' }).press('Enter')
    await rail.locator('.vr-fb-error', { hasText: 'Add failed' }).waitFor()
    await grid.locator('.vr-comment-box').waitFor()
    assert.equal(await grid.locator('.vr-comment-box').getByRole('textbox', { name: 'Add a comment' }).inputValue(), 'Keep across tab switch', 'failed Grid save preserves text')
    await grid.locator('.vr-comment-box').getByRole('textbox', { name: 'Add a comment' }).press('Enter')
    await grid.locator('.vr-comment-box').waitFor({ state: 'detached' })
    await rail.locator('.vr-fb-body', { hasText: 'Keep across tab switch' }).waitFor()
    // C still works right after the recovered failure.
    await page.keyboard.press('c')
    await page.mouse.click(gp2.x + gp2.width * 0.6, gp2.y + gp2.height * 0.6)
    await grid.locator('.vr-comment-box').waitFor()
    await page.keyboard.press('Escape')
    assert.deepEqual(errors, [])
  } finally {
    await browser.close()
    await server?.close()
    await rm(root, { recursive: true, force: true })
  }
})
