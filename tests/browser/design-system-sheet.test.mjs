import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildComponentMatrixSpec } from '../../scripts/flow/component-matrix.mjs'
import { createComponentPreviews } from '../../scripts/flow/design-system-previews.mjs'
import { createReviewApi } from '../../scripts/flow/review-api.mjs'
import { createHarness } from './harness.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const project = fileURLToPath(new URL('../../', import.meta.url))

async function tempDir(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'inspector-sheet-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const save = async (path, content) => {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  return { dir, save }
}

async function designSystemFixture(t) {
  const { dir, save } = await tempDir(t)
  await save('app/package.json', '{"dependencies":{"tailwindcss":"^4.0.0"}}')
  await save('app/tokens.css', `@import "tailwindcss";
    @theme { --color-brand: #2456d6; --color-muted: #f1f5f9; --color-primary: #111827; --color-border: #e5e7eb; --color-chart-1: #f97316;
      --color-zinc-50: #fafafa; --color-zinc-900: #18181b; --spacing-4: 16px; --text-body: 14px; --font-sans: Inter, sans-serif; }`)
  await save('app/src/components/ui/button.tsx', 'export const Button = props => <span {...props} />')
  await save('app/pages/Home.tsx', `import { Button } from '../src/components/ui/button'
    import { Button as MuiButton, Tooltip } from '@mui/material'
    import { LegacyButton } from 'legacy'
    export const Home = () => <><Button variant="outline" /><Button /><MuiButton variant="contained" /><Tooltip /><LegacyButton /><div onClick={() => {}} /></>`)
  await save('app/pages/Settings.tsx', `import { Button } from '../src/components/ui/button'
    import { Button as MuiButton } from '@mui/material'
    export const Settings = () => <><Button /><MuiButton /><button /></>`)
  await save('canvas/canvas-project.json', '{"version":1}')
  return createReviewApi(join(dir, 'canvas'), async () => [], join(dir, 'app'))
}

async function openSheet(api) {
  const h = await createHarness({ canvas: true, dock: true, designSystemApi: api })
  await h.page.setViewportSize({ width: 1500, height: 960 })
  await h.open()
  const sidebar = h.page.locator('#workspace-sidebar')
  await sidebar.getByRole('button', { name: 'Variables', exact: true }).click()
  const sheet = h.page.locator('#design-system-sheet')
  await sheet.locator('.ds-board').first().waitFor()
  return { h, sidebar, sheet, board: name => sheet.locator('.ds-board[data-source="' + name + '"]') }
}

// Canvas mode turns a focus scroll into a camera move, which closes open menus; reveal a board before using it.
async function reveal(locator) {
  await locator.scrollIntoViewIfNeeded()
  await locator.page().evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
}

const boardTops = sheet => sheet.locator('.ds-board').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()))

test('Design System Sheet groups live sources, filters to lookalikes, and arranges the same boards in Grid mode', async t => {
  const api = await designSystemFixture(t)
  const { h, sidebar, sheet, board } = await openSheet(api)
  try {
    // The sidebar starts at the source list, without the Variables dropdown, counts line or collapse control.
    const sources = sidebar.getByRole('list', { name: 'Design system sources' })
    assert.deepEqual(await sources.locator('.ds-source-label').allTextContents(),
      ['All', 'src/components/ui', '@mui/material', 'tokens.css', 'Third-party', 'Possible hand-built'])
    assert.equal(await sidebar.locator('.li-var-category').isVisible(), false)
    assert.equal(await sidebar.getByRole('button', { name: 'Collapse layers' }).count(), 0)
    assert.equal(await sidebar.getByText(/Official|Detached|Unofficial/).filter({ visible: true }).count(), 0)

    // Each component appears once as a frame: name, usage counts, verdict and provenance, nested in category sub-sections.
    const ui = board('src/components/ui')
    assert.equal(await ui.locator('.ds-card').count(), 1)
    assert.match(await ui.locator('.ds-card-meta').textContent(), /^3 uses · 2 files$/)
    assert.deepEqual(await ui.locator('.ds-provenance').allTextContents(), ['No preview'])
    assert.deepEqual(await ui.locator('.ds-sub').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))), ['Actions'])
    assert.deepEqual(await board('@mui/material').locator('.ds-card-title').allTextContents(), ['Button', 'Tooltip'])
    assert.deepEqual(await board('@mui/material').locator('.ds-sub-title').evaluateAll(nodes => nodes.map(node => node.firstChild.textContent)),
      ['Actions', 'Overlays & Containers'])
    const tokens = board('tokens.css')
    assert.deepEqual(await tokens.locator('.ds-sub').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))), ['Colors', 'Typography', 'Spacing'])
    assert.equal(await tokens.locator('.ds-semantic-pill, .ds-ramp-step, .ds-chart-swatch').count(), 7)
    assert.equal(await tokens.locator('.ds-family-sample, .ds-type-sample').count(), 2)
    assert.equal(await tokens.locator('.ds-space-bar').evaluate(node => node.style.width), '16px')
    assert.deepEqual(await board('Possible hand-built').locator('.ds-card-title').allTextContents(), ['<button>', 'div (clickable)'])
    assert.equal(await sheet.getByText(/more$/).count(), 0, 'No collapsed summary bars')

    // One compact Filter button; a name search adds a dismissible chip and shows lookalikes side by side.
    const filter = sheet.getByRole('button', { name: 'Filter', exact: true })
    await filter.click()
    const popover = sheet.getByRole('dialog', { name: 'Filter design system' })
    await popover.getByRole('searchbox', { name: 'Search by name' }).fill('Button')
    await popover.getByRole('searchbox', { name: 'Search by name' }).press('Enter')
    await popover.waitFor({ state: 'detached' })
    assert.deepEqual(await sheet.locator('.ds-board').evaluateAll(nodes => nodes.map(node => node.dataset.source)),
      ['src/components/ui', '@mui/material', 'Third-party', 'Possible hand-built'])
    assert.deepEqual(await sheet.locator('.ds-card-title').allTextContents(), ['Button', 'Button', 'LegacyButton', '<button>'])
    assert.equal(await board('Third-party').locator('.ds-source').textContent(), 'legacy', 'Roll-up cards keep their exact package')
    const tops = await boardTops(sheet)
    assert.ok(tops.every(box => Math.abs(box.top - tops[0].top) < 1), 'Matching boards sit side by side')
    assert.equal(await sheet.locator('table, .ds-comparison').count(), 0)
    assert.match(await board('@mui/material').locator('.ds-board-meta').textContent(), /^1 of 2 components$/)
    assert.equal(await sources.getByRole('button', { name: /^All/ }).locator('.ds-source-meta').textContent(), '4')
    await filter.click()
    await popover.getByRole('checkbox', { name: 'Colors' }).check()
    await popover.press('Escape')
    assert.equal(await sheet.locator('.ds-board').count(), 0)
    assert.deepEqual(await sources.locator('.ds-source-label').allTextContents(), ['All'], 'Sources without matches leave the list')
    await sheet.getByRole('button', { name: 'Remove filter Button' }).click()
    assert.deepEqual(await sources.locator('.ds-source-label').allTextContents(), ['All', 'tokens.css'])
    assert.equal(await sources.getByRole('button', { name: /^All/ }).locator('.ds-source-meta').textContent(), '7')
    await sheet.getByRole('button', { name: 'Remove filter Colors' }).click()
    await filter.click()
    await popover.getByRole('searchbox', { name: 'Search by name' }).fill('Button')
    await popover.getByRole('searchbox', { name: 'Search by name' }).press('Enter')
    assert.equal(await sheet.locator('.ds-board').count(), 4)

    // Uses opens the left-hand Uses list and the matching card with its recorded locations.
    await ui.getByRole('button', { name: 'Show uses of Button' }).click()
    assert.deepEqual(await sidebar.getByRole('list', { name: 'Uses of Button' }).locator('li').allTextContents(),
      ['pages/Home.tsx:4', 'pages/Settings.tsx:3'])
    assert.equal(await sheet.locator('.ds-card-title').count(), 1)
    assert.equal(await sheet.getByRole('region', { name: 'Uses of Button' }).locator('.ds-location').count(), 2)
    await sidebar.getByRole('button', { name: 'Back', exact: true }).click()
    await sheet.getByRole('button', { name: 'Remove filter Button' }).click()

    // Grid view with one column stacks the very same boards and cards; Canvas view puts them back side by side.
    const boardCount = await sheet.locator('.ds-board').count()
    const cardCount = await sheet.locator('.ds-card').count()
    await sheet.getByRole('button', { name: 'Grid view' }).click()
    await sheet.getByRole('button', { name: '1 column' }).click()
    const stacked = await boardTops(sheet)
    assert.equal(stacked.length, boardCount)
    assert.equal(await sheet.locator('.ds-card').count(), cardCount)
    assert.ok(stacked.every((box, index) => Math.abs(box.left - stacked[0].left) < 1 && (!index || box.top > stacked[index - 1].bottom)))
    assert.equal(await sheet.locator('table').count(), 0)
    await sheet.getByRole('slider', { name: 'Grid columns' }).evaluate(input => {
      input.value = '2'
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const paired = await boardTops(sheet)
    assert.ok(Math.abs(paired[0].top - paired[1].top) < 1 && paired[1].left > paired[0].right, 'Two columns sit side by side')
    await sheet.getByRole('button', { name: 'Canvas view' }).click()
    const spread = await boardTops(sheet)
    assert.ok(spread.some((box, index) => index && Math.abs(box.top - spread[index - 1].top) < 1), 'Canvas mode places boards side by side')

    await sidebar.getByRole('button', { name: 'File', exact: true }).click()
    assert.equal(await sheet.isVisible(), false)
  } finally { await h.close() }
})

test('Canvas view pans and zooms like the workspace, Grid view scrolls, and Colors map base colors to semantic tokens', async t => {
  const api = await designSystemFixture(t)
  const { h, sheet, board } = await openSheet(api)
  try {
    // The sheet uses the workspace's own [Canvas | Grid] pill: same buttons, same icons.
    const icons = pill => pill.locator('.vr-lens-btn').evaluateAll(nodes => nodes.map(node => [node.getAttribute('aria-label'), node.innerHTML]))
    const workspacePill = h.page.locator('#viewport > .vr-lens-pill')
    assert.deepEqual(await icons(sheet.locator('.vr-lens-pill')), await icons(workspacePill))
    assert.equal(await sheet.getByRole('button', { name: 'Canvas view' }).getAttribute('aria-pressed'), 'true')
    assert.equal(await sheet.getByRole('slider', { name: 'Grid columns' }).isVisible(), false)

    // Colors: base ramps as strips, a Base color → Semantic tokens card, and the chart palette, left to right.
    const colors = board('tokens.css').locator('.ds-sub[aria-label="Colors"]')
    assert.deepEqual(await colors.locator('.ds-color-card-title').allTextContents(), ['Base ramps', 'Light', 'Chart palette'])
    assert.deepEqual(await colors.locator('.ds-ramp-name').allTextContents(), ['zinc'])
    assert.deepEqual(await colors.locator('.ds-ramp-label').allTextContents(), ['50', '900'])
    const light = colors.locator('.ds-semantic-card')
    assert.deepEqual(await light.locator('.ds-color-head span').allTextContents(), ['Base color', 'Semantic tokens'])
    assert.deepEqual(await light.locator('.ds-color-row').evaluateAll(rows => rows.map(row =>
      [row.querySelector('.ds-base-name').textContent, [...row.querySelectorAll('.ds-semantic-pill')].map(pill => pill.textContent)])),
    [['#e5e7eb', ['border']], ['#2456d6', ['brand']], ['#f1f5f9', ['muted']], ['#111827', ['primary']]])
    assert.deepEqual(await colors.locator('.ds-chart-name').allTextContents(), ['chart-1'])
    const [ramps, semantic] = await colors.locator('.ds-color-card').evaluateAll(cards => cards.map(card => card.getBoundingClientRect()))
    assert.ok(Math.abs(ramps.top - semantic.top) < 1 && semantic.left > ramps.right, 'Foundation cards flow left to right')
    assert.equal(await colors.getByText(/→|×\d/).count(), 0, 'No fork arrows or count badges')

    // Canvas view: wheel pans, Control-wheel zooms at the pointer, the shared Inspector zoom readout follows, zooms down to 1%, and Fit resets.
    const plane = sheet.locator('.ds-boards')
    const zoom = h.page.getByRole('combobox', { name: 'Canvas zoom' })
    assert.equal(await zoom.isVisible(), true)
    assert.equal(await zoom.locator('option:checked').textContent(), '100%')
    const stage = await sheet.locator('.ds-stage').boundingBox()
    await h.page.mouse.move(stage.x + 300, stage.y + 300)
    await h.page.mouse.wheel(0, 120)
    assert.match(await plane.evaluate(node => node.style.transform), /^translate\(0px, -\d+px\) scale\(1\)$/, 'Scrolling pans down')
    await h.page.keyboard.down('Control')
    await h.page.mouse.wheel(0, 20)
    await h.page.keyboard.up('Control')
    assert.match(await zoom.locator('option:checked').textContent(), /^\d+%$/)
    assert.notEqual(await zoom.locator('option:checked').textContent(), '100%')
    assert.equal(await h.page.evaluate(() => window.visualViewport.scale), 1, 'The page itself does not zoom')
    await zoom.selectOption('0.01')
    assert.equal(await zoom.locator('option:checked').textContent(), '1%')
    assert.match(await plane.evaluate(node => node.style.transform), /scale\(0\.01\)$/)
    await zoom.selectOption('1')
    assert.equal(await zoom.locator('option:checked').textContent(), '100%')

    // Dragging a card pans without selecting it; a plain click still opens its feedback.
    const card = board('@mui/material').locator('.ds-card').first()
    const box = await card.boundingBox()
    await h.page.mouse.move(box.x + 60, box.y + box.height - 8)
    await h.page.mouse.down()
    await h.page.mouse.move(box.x + 160, box.y + box.height + 40, { steps: 4 })
    await h.page.mouse.up()
    const moved = await card.boundingBox()
    assert.ok(Math.abs(moved.x - box.x - 100) < 2 && Math.abs(moved.y - box.y - 48) < 2)
    assert.equal(await card.getAttribute('data-selected'), null)
    // Keyboard focus on a control panned above the stage brings it back into view.
    await h.page.mouse.move(stage.x + 300, stage.y + 300)
    await h.page.mouse.wheel(0, 600)
    const title = board('src/components/ui').getByRole('button', { name: 'Open feedback for section src/components/ui' })
    assert.ok((await title.boundingBox()).y < stage.y, 'The first board is above the stage')
    await title.focus()
    const shown = await title.boundingBox()
    assert.ok(shown.y >= stage.y && shown.y + shown.height <= stage.y + stage.height)
    await zoom.selectOption('fit')
    const fitted = await plane.boundingBox()
    assert.ok(fitted.y >= stage.y && fitted.y + fitted.height <= stage.y + stage.height + 1, 'Fit shows every board')

    // Grid view scrolls the boards inside the stage, under a fixed toolbar.
    await h.page.setViewportSize({ width: 1500, height: 520 })
    await sheet.getByRole('button', { name: 'Grid view' }).click()
    await sheet.getByRole('button', { name: '1 column' }).click()
    assert.equal(await zoom.isVisible(), false)
    const scroller = sheet.locator('.ds-stage')
    assert.ok(await scroller.evaluate(node => node.scrollHeight > node.clientHeight + 200))
    const filterTop = (await sheet.getByRole('button', { name: 'Filter', exact: true }).boundingBox()).y
    await h.page.mouse.move(stage.x + 300, stage.y + 200)
    await h.page.mouse.wheel(0, 400)
    await h.page.waitForFunction(() => document.querySelector('#design-system-sheet').shadowRoot.querySelector('.ds-stage').scrollTop > 0)
    await scroller.evaluate(node => { node.scrollTop = node.scrollHeight })
    const last = await sheet.locator('.ds-board').last().boundingBox()
    assert.ok(last.y + last.height <= 520, 'The last board scrolls fully into view')
    assert.equal((await sheet.getByRole('button', { name: 'Filter', exact: true }).boundingBox()).y, filterTop)

    // Hiding the UI keeps the Design System Sheet open, leaves the unhide button clear of Filter, and lets you restore the UI.
    await h.page.getByRole('button', { name: 'Collapse Inspector' }).click()
    assert.equal(await sheet.isVisible(), true)
    assert.equal(await h.page.evaluate(() => document.body.hasAttribute('data-design-system-sheet')), true)
    const reopen = h.page.locator('#inspector-toggle')
    assert.equal(await reopen.isVisible(), true)
    const reopenBox = await reopen.boundingBox()
    const filterBox = await sheet.getByRole('button', { name: 'Filter', exact: true }).boundingBox()
    assert.ok(filterBox.x >= reopenBox.x + reopenBox.width, 'Filter clears the unhide button')
    await reopen.click()
    assert.equal(await sheet.isVisible(), true)
  } finally { await h.close() }
})

test('section and card verdicts and Feedback notes persist through the design-system API across reloads', async t => {
  const api = await designSystemFixture(t)
  let { h, sheet, board } = await openSheet(api)
  try {
    await sheet.getByRole('button', { name: 'Grid view' }).click()
    await reveal(board('Third-party'))
    await board('Third-party').getByRole('button', { name: 'Section verdict for Third-party: Set section verdict' }).click()
    await sheet.getByRole('menuitemradio', { name: 'Phase out whole section' }).click()
    await board('Third-party').getByRole('button', { name: 'Section verdict for Third-party: Phase out · whole section' }).waitFor()
    assert.equal(await board('Third-party').getByRole('button', { name: 'Verdict for LegacyButton: Phase out' }).getAttribute('data-inherited'), '')

    const mui = board('@mui/material')
    await reveal(mui)
    await mui.getByRole('button', { name: 'Verdict for Button: Set verdict' }).click()
    await sheet.getByRole('menuitemradio', { name: 'Phase out', exact: true }).click()
    // The replacement is chosen in the Feedback tab beside the verdict; the canvas frame keeps its size.
    await mui.getByRole('button', { name: 'Open feedback for Button' }).click()
    assert.equal(await h.host.locator('#feedback-tab').getAttribute('aria-selected'), 'true')
    await h.page.getByRole('button', { name: 'Replacement for Button: none' }).click()
    await h.page.getByRole('menuitemradio', { name: 'src/components/ui Button' }).click()
    await h.page.getByRole('button', { name: 'Replacement for Button: src/components/ui Button' }).waitFor()
    assert.equal(await mui.locator('.ds-replace').count(), 0)
    const note = h.page.getByRole('textbox', { name: 'Feedback for Button · @mui/material' })
    await note.fill('Raw MUI Button should move to the shared Button.')
    await h.page.getByRole('button', { name: 'Send', exact: true }).click()
    const thread = h.page.getByRole('log', { name: 'Feedback on Button · @mui/material' })
    await thread.getByText('Raw MUI Button should move to the shared Button.').waitFor()
    assert.equal(await note.inputValue(), '')
    assert.equal(await h.page.locator('.vr-feedback-rail').isVisible(), false)

    await h.close()
    ;({ h, sheet, board } = await openSheet(api))
    await board('Third-party').getByRole('button', { name: 'Section verdict for Third-party: Phase out · whole section' }).waitFor()
    await board('@mui/material').getByRole('button', { name: 'Verdict for Button: Phase out' }).waitFor()
    await board('@mui/material').getByRole('button', { name: 'Open feedback for Button' }).click()
    await h.page.getByRole('button', { name: 'Replacement for Button: src/components/ui Button' }).waitFor()
    await h.page.getByRole('log', { name: 'Feedback on Button · @mui/material' })
      .getByText('Raw MUI Button should move to the shared Button.').waitFor()
  } finally { await h.close() }
})

// A loopback Storybook with stories for Button and Card; each story page names its own ID.
async function mockStorybook(t) {
  const entries = Object.fromEntries([['ui-button--primary', 'UI/Button', 'Primary', 'button'], ['ui-card--default', 'UI/Card', 'Default', 'card']]
    .map(([id, title, name, stem]) => [id, { type: 'story', id, title, name, importPath: './src/components/ui/' + stem + '.stories.tsx' }]))
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    if (url.pathname === '/index.json') return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ v: 5, entries }))
    if (url.pathname === '/iframe.html') {
      return response.writeHead(200, { 'content-type': 'text/html' })
        .end('<!doctype html><button id="story"></button><script>story.textContent = new URLSearchParams(location.search).get("id")</script>')
    }
    response.writeHead(404).end()
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  return 'http://127.0.0.1:' + server.address().port
}

test('Typography is a specimen sheet, same-file sub-parts form one family card, and Storybook previews stay loaded', async t => {
  const { dir, save } = await tempDir(t)
  await save('app/package.json', '{"dependencies":{"tailwindcss":"^4.0.0"}}')
  await save('app/theme.css', `@import "tailwindcss";
    @theme { --font-inter: 'Inter Variable', sans-serif; --font-mono: ui-monospace, monospace;
      --text-2xs: 0.625rem; --text-2xs--line-height: calc(1 / 0.625);
      --text-display: 3rem; --text-display--line-height: 1; --text-display--font-weight: 700;
      --text-page-title-font-family: 'Inter Variable', sans-serif; --text-page-title-font-size: 1.5rem;
      --text-page-title-font-weight: 600; --text-page-title-line-height: 2rem; --text-page-title-letter-spacing: -0.02em;
      --text-body-font-family: 'Inter Variable', sans-serif; --text-body-font-size: 0.875rem;
      --text-body-font-weight: 400; --text-body-line-height: 1.25rem; --text-body-letter-spacing: 0em;
      --space-4: 1rem; --space-1: 0.25rem; --space-2: 0.5rem; }`)
  const files = { card: ['Card', 'CardHeader', 'CardTitle', 'CardDescription', 'CardContent'],
    select: ['Select', 'SelectTrigger', 'SelectValue', 'SelectContent', 'SelectItem'],
    form: ['Form', 'FormField', 'FormItem', 'FormLabel', 'FormControl', 'FormMessage'], button: ['Button'] }
  for (const [file, names] of Object.entries(files)) {
    await save('app/src/components/ui/' + file + '.tsx', names.map(name => `export const ${name} = p => <div {...p} />`).join('\n'))
  }
  await save('app/pages/Home.tsx', [
    ...Object.entries(files).map(([file, names]) => `import { ${names.join(', ')} } from '../src/components/ui/${file}'`),
    `export const Home = () => <>${Object.values(files).flat().map(name => '<' + name + (name === 'SelectTrigger' ? ' size="sm"' : '') + ' />').join('')}</>`,
  ].join('\n'))
  await save('canvas/canvas-project.json', '{"version":1}')
  const storybook = await mockStorybook(t)
  const api = createReviewApi(join(dir, 'canvas'), async () => [], join(dir, 'app'),
    { attachPreviews: createComponentPreviews({ storybookUrl: storybook }) })
  const { h, sidebar, sheet, board } = await openSheet(api)
  try {
    // Font families and text styles are separate full-width panels; styles run largest to smallest.
    const theme = board('theme.css')
    const families = theme.locator('.ds-family')
    assert.deepEqual(await families.locator('.ds-family-name').allTextContents(), ['Inter Variable', 'ui-monospace'])
    assert.equal(await families.first().locator('.ds-family-sample').textContent(), 'Aa Bb Cc 0123456789')
    assert.equal(await families.first().locator('.ds-family-meta').textContent(), 'font-inter · Weights 400 · 600')
    assert.match(await families.first().locator('.ds-family-sample').evaluate(node => getComputedStyle(node).fontFamily), /Inter Variable/)
    const rows = theme.locator('.ds-type-row')
    assert.deepEqual(await rows.locator('.ds-type-name').allTextContents(), ['Display', 'Page Title', 'Body', '2XS'])
    assert.deepEqual(await rows.locator('.ds-type-meta').allTextContents(),
      ['48px / 48px · 700', '24px / 32px · 600 · -0.02em', '14px / 20px · 400', '10px / 16px'])
    const title = rows.nth(1).locator('.ds-type-sample')
    assert.equal(await title.textContent(), 'The quick brown fox jumps over the lazy dog.')
    assert.deepEqual(await title.evaluate(node => { const style = getComputedStyle(node); return [style.fontSize, style.fontWeight, style.lineHeight, style.letterSpacing] }),
      ['24px', '600', '32px', '-0.48px'])
    const panelWidth = locator => locator.evaluate(node => node.getBoundingClientRect().width)
    assert.equal(await panelWidth(theme.locator('.ds-text-styles')), await panelWidth(theme.locator('.ds-families')))
    assert.ok(await panelWidth(theme.locator('.ds-text-styles')) >= 700, 'Text styles span the board')
    const steps = theme.locator('.ds-space')
    assert.deepEqual(await steps.evaluateAll(nodes => nodes.map(node => [node.querySelector('.ds-space-value').textContent,
      node.querySelector('.ds-space-name').textContent, node.querySelector('.ds-space-bar').getBoundingClientRect().width])),
    [['4px', 'space-1', 4], ['8px', 'space-2', 8], ['16px', 'space-4', 16]])

    // card.tsx, select.tsx and form.tsx each become one family card; Button stays a plain card.
    const ui = board('src/components/ui')
    assert.deepEqual((await ui.locator('.ds-card-title').allTextContents()).sort(), ['Button', 'Card', 'Form', 'Select'])
    const card = ui.locator('[data-family="src/components/ui/card.tsx"]')
    assert.equal(await card.locator('.ds-card-meta').textContent(), '5 uses · 1 file · 5 parts')
    const parts = await card.getByRole('group', { name: 'Card parts' }).locator('.ds-part-name').allTextContents()
    assert.equal(parts[0], 'Card')
    assert.deepEqual(parts.slice(1).sort(), ['CardContent', 'CardDescription', 'CardHeader', 'CardTitle'])
    assert.equal(await ui.locator('[data-family="src/components/ui/form.tsx"] .ds-part').count(), 6)
    // Select has no story: a clean No preview frame with clickable part pills and their use counts.
    const select = ui.locator('[data-family="src/components/ui/select.tsx"]')
    assert.equal(await select.locator('.ds-preview').count(), 0)
    assert.equal(await select.locator('.ds-provenance').textContent(), 'No preview')
    assert.equal(await select.getByRole('button', { name: 'Show uses of SelectTrigger' }).locator('.ds-part-count').textContent(), '1')

    // Button and the Card family show lazy Storybook story frames; Grid view brings them into view to load.
    await sheet.getByRole('button', { name: 'Grid view' }).click()
    const buttonFrame = ui.locator('.ds-card:not([data-family]) .ds-preview-iframe')
    assert.equal(await buttonFrame.getAttribute('src'), storybook + '/iframe.html?id=ui-button--primary&viewMode=story')
    assert.equal(await buttonFrame.getAttribute('loading'), 'lazy')
    assert.equal(await buttonFrame.contentFrame().locator('#story').textContent(), 'ui-button--primary')
    await card.scrollIntoViewIfNeeded()
    assert.equal(await card.locator('.ds-preview-iframe').contentFrame().locator('#story').textContent(), 'ui-card--default')
    assert.equal(await card.locator('.ds-provenance').textContent(), 'Storybook')
    assert.equal(await card.locator('.ds-preview-caption').textContent(), 'Default')

    // Selecting another card rebuilds the boards without reloading the live preview.
    const frame = await (await buttonFrame.elementHandle()).contentFrame()
    await frame.evaluate(() => { window.__kept = true })
    await select.getByRole('button', { name: 'Open feedback for Select' }).click()
    await select.and(sheet.locator('[data-selected]')).waitFor()
    assert.equal(await frame.evaluate(() => window.__kept), true)

    // A sub-part keeps its own ID: it opens its own Uses list and verdict.
    await card.getByRole('button', { name: 'Show uses of CardTitle' }).click()
    assert.deepEqual(await sidebar.getByRole('list', { name: 'Uses of CardTitle' }).locator('li').allTextContents(), ['pages/Home.tsx:5'])
    // Searching or drilling into a part keeps the Card family identity; the part's own verdict is in Feedback.
    assert.equal(await ui.locator('.ds-card-title').allTextContents().then(titles => titles.join()), 'Card')
    await h.page.getByRole('button', { name: 'Verdict for CardTitle: Set verdict' }).click()
    await h.page.getByRole('menuitemradio', { name: 'Use', exact: true }).click()
    await sidebar.getByRole('button', { name: 'Back', exact: true }).click()
    await card.locator('.ds-part[data-bucket="use"]', { hasText: 'CardTitle' }).waitFor()
    assert.equal(await card.getByRole('button', { name: 'Verdict for Card: Set verdict' }).count(), 1, 'The family verdict stays with Card')
    assert.ok(await buttonFrame.isVisible(), 'Previews survive the verdict response')
  } finally { await h.close() }
})

const shadcn = join(project, 'designs/shadcn-admin')
test('--source mode serves live Vite specimens of the real components inside the sheet',
  { skip: !existsSync(join(shadcn, 'node_modules/vite')) && 'designs/shadcn-admin dependencies are not installed' }, async t => {
    const { dir, save } = await tempDir(t)
    await save('canvas/canvas-project.json', '{"version":1}')
    await save('canvas/map.json', '{"frames":[],"connections":[]}')
    await mkdir(join(dir, 'canvas/variants'))
    const { createServer: netServer } = await import('node:net')
    const socket = netServer().listen(0, '127.0.0.1')
    await once(socket, 'listening')
    const port = socket.address().port
    await new Promise(resolve => socket.close(resolve))
    const child = spawn(process.execPath, [join(project, 'scripts/flow/serve.mjs'), '--source', shadcn, String(port), join(dir, 'canvas')],
      { stdio: ['ignore', 'pipe', 'pipe'] })
    const exited = once(child, 'exit')
    t.after(async () => { if (child.exitCode === null) child.kill(); await exited })
    let output = ''
    await new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => { output += chunk; if (output.includes('listening on')) resolve() })
      exited.then(([code]) => reject(Error('serve.mjs exited: ' + code)))
    })
    const vite = 'http://127.0.0.1:' + port
    const served = (await (await fetch(vite + '/__inspector-flow/api/design-system')).json()).value
    const item = name => served.sections.find(section => section.sourceGroup === 'src/components/ui').items.find(row => row.name === name)
    assert.equal(served.previewSources.vite, true)
    assert.equal(item('Button').preview.frames[0].url, '/__inspector-components/specimen?source=src%2Fcomponents%2Fui%2Fbutton.tsx&name=Button')

    // The sheet in the workspace harness frames those same Vite pages; only the origin differs.
    const spec = await buildComponentMatrixSpec(shadcn)
    const attach = createComponentPreviews({ specimenSpec: () => spec })
    const api = createReviewApi(join(dir, 'canvas'), async () => [], shadcn, { attachPreviews: async sheet => {
      await attach(sheet)
      for (const row of sheet.sections.flatMap(section => section.items)) {
        for (const frame of [...(row.preview?.frames ?? []), row.preview?.family].filter(Boolean)) frame.url = vite + frame.url
      }
      return sheet
    } })
    const { h, sheet, board } = await openSheet(api)
    try {
      await sheet.getByRole('button', { name: 'Grid view' }).click()
      const ui = board('src/components/ui')
      const button = ui.locator('.ds-card:not([data-family])', { has: h.page.getByRole('button', { name: 'Open feedback for Button', exact: true }) })
      const specimen = button.locator('.ds-preview-iframe').contentFrame()
      await specimen.locator('[data-li-specimen-case="variant=destructive"] button').waitFor({ timeout: 30000 })
      const fill = label => specimen.locator(`[data-li-specimen-case="${label}"] button`).evaluate(node => getComputedStyle(node).backgroundColor)
      const [solid, danger, outline] = [await fill('default'), await fill('variant=destructive'), await fill('variant=outline')]
      assert.notEqual(solid, 'rgba(0, 0, 0, 0)', 'The app CSS styles the default Button')
      assert.equal(new Set([solid, danger, outline]).size, 3, 'Each variant renders with its own real styling')
      assert.equal(await specimen.locator('[data-li-specimen-case="variant=destructive · disabled"] button').evaluate(node => node.disabled), true)
      assert.equal(await specimen.locator('[data-li-specimen-strip="size"] [data-li-specimen-case]').count(), 3)
      // The frame measures itself: taller than the old 360px clamp, exactly its content, no inner scrollbar.
      const frame = button.locator('.ds-preview-iframe')
      await button.locator('.ds-preview-iframe[data-measured]').waitFor()
      const content = await specimen.locator('main').evaluate(node => [Math.ceil(node.getBoundingClientRect().height), innerHeight, document.documentElement.scrollHeight])
      assert.ok(content[0] > 360, 'The Button grid is not clamped')
      assert.equal(content[1], content[0], 'The frame is exactly as tall as its content')
      assert.ok(content[2] <= content[1], 'No inner scrollbar')
      assert.equal(await frame.evaluate(node => node.style.height), content[0] + 'px')

      // Card composes its standard shape as one real Card instead of overlapping standalone parts.
      const card = ui.locator('[data-family="src/components/ui/card.tsx"]')
      await card.scrollIntoViewIfNeeded()
      const parts = card.locator('.ds-preview-iframe').contentFrame()
      const composed = parts.locator('[data-li-specimen-composed="Card"]')
      await composed.waitFor({ timeout: 30000 })
      assert.equal(await composed.locator('[data-slot="card-title"]').textContent(), 'Card title')
      const [header, content2] = await Promise.all(['card-header', 'card-content'].map(slot => composed.locator('[data-slot="' + slot + '"]').boundingBox()))
      assert.ok(header.y + header.height <= content2.y + 1, 'Card header and content do not overlap')
      assert.equal(await card.locator('.ds-provenance').textContent(), 'Vite live')

      // Select composes its trigger variants (default + sm) and states (disabled + invalid); a separator never receives name text.
      const select = ui.locator('[data-family="src/components/ui/select.tsx"]')
      await select.scrollIntoViewIfNeeded()
      const selectSpecimen = select.locator('.ds-preview-iframe').contentFrame()
      await selectSpecimen.locator('[data-li-specimen-composed="Select"]').waitFor({ timeout: 30000 })
      assert.equal(await selectSpecimen.getByText('SelectSeparator').count(), 0)
      assert.equal(await selectSpecimen.locator('[data-li-specimen-case="size=sm"] [data-slot="select-trigger"]').getAttribute('data-size'), 'sm')
      assert.equal(await selectSpecimen.locator('[data-li-specimen-case="default · disabled"] [data-slot="select-trigger"]').evaluate(node => node.disabled), true)

      // Composed families with root variants (such as Alert) render every discovered variant instead of only default.
      const alert = ui.locator('[data-family="src/components/ui/alert.tsx"]')
      await alert.scrollIntoViewIfNeeded()
      const alertSpecimen = alert.locator('.ds-preview-iframe').contentFrame()
      await alertSpecimen.locator('[data-li-specimen-case="variant=destructive"] [data-slot="alert"]').waitFor({ timeout: 30000 })
      const [defaultAlertColor, destructiveAlertColor] = await Promise.all(['default', 'variant=destructive'].map(label =>
        alertSpecimen.locator(`[data-li-specimen-case="${label}"] [data-slot="alert"]`).evaluate(node => getComputedStyle(node).color)))
      assert.notEqual(defaultAlertColor, destructiveAlertColor, 'Alert renders distinct default and destructive composed variants')

      // Parts that need a parent fall back to a clean No preview frame: no "Requires parent context" boxes.
      const form = ui.locator('[data-family="src/components/ui/form.tsx"]')
      await form.scrollIntoViewIfNeeded()
      await ui.locator('[data-family="src/components/ui/form.tsx"][data-preview="none"]').waitFor({ timeout: 30000 })
      assert.equal(await form.locator('.ds-provenance').textContent(), 'No preview')
      assert.equal(await form.locator('.ds-preview').isVisible(), false)
      assert.equal(await form.getByRole('button', { name: 'Show uses of FormControl' }).count(), 1)
      assert.equal(await sheet.getByText('Requires parent context').count(), 0)

      // Axis-less form controls show deterministic HTML/ARIA states while staying compact.
      const input = ui.locator('.ds-card:not([data-family])', { has: h.page.getByRole('button', { name: 'Open feedback for Input', exact: true }) })
      await input.scrollIntoViewIfNeeded()
      await input.locator('.ds-preview-iframe[data-measured]').waitFor({ timeout: 30000 })
      const inputSpecimen = input.locator('.ds-preview-iframe').contentFrame()
      assert.equal(await inputSpecimen.locator('[data-li-specimen-case="filled"] input').evaluate(node => node.value), 'Sample text')
      assert.equal(await inputSpecimen.locator('[data-li-specimen-case="disabled"] input').evaluate(node => node.disabled), true)
      assert.equal(await inputSpecimen.locator('[data-li-specimen-case="invalid"] input').getAttribute('aria-invalid'), 'true')
      assert.ok(await input.locator('.ds-preview-iframe').evaluate(node => node.offsetHeight) < 120)

      // Checkable axis-less controls render Checked + Disabled states.
      const checkbox = ui.locator('.ds-card:not([data-family])', { has: h.page.getByRole('button', { name: 'Open feedback for Checkbox', exact: true }) })
      await checkbox.scrollIntoViewIfNeeded()
      await checkbox.locator('.ds-preview-iframe[data-measured]').waitFor({ timeout: 30000 })
      const checkboxSpecimen = checkbox.locator('.ds-preview-iframe').contentFrame()
      assert.equal(await checkboxSpecimen.locator('[data-li-specimen-case="checked"] [data-slot="checkbox"]').getAttribute('data-state'), 'checked')
      assert.equal(await checkboxSpecimen.locator('[data-li-specimen-case="disabled"] [data-slot="checkbox"]').evaluate(node => node.disabled), true)

      const sw = ui.locator('.ds-card:not([data-family])', { has: h.page.getByRole('button', { name: 'Open feedback for Switch', exact: true }) })
      await sw.scrollIntoViewIfNeeded()
      await sw.locator('.ds-preview-iframe[data-measured]').waitFor({ timeout: 30000 })
      const swSpecimen = sw.locator('.ds-preview-iframe').contentFrame()
      assert.equal(await swSpecimen.locator('[data-li-specimen-case="checked"] [data-slot="switch"]').getAttribute('data-state'), 'checked')
      assert.equal(await swSpecimen.locator('[data-li-specimen-case="disabled"] [data-slot="switch"]').evaluate(node => node.disabled), true)
    } finally { await h.close() }
  })

test('Command-click on a same-origin Vite specimen prevents pointerdown and click from toggling or closing controls', async t => {
  const { dir, save } = await tempDir(t)
  await save('app/src/components/ui/checkbox.tsx', 'export const Checkbox = () => <button />')
  await save('app/pages/Home.tsx', "import { Checkbox } from '../src/components/ui/checkbox'\nexport const Home = () => <Checkbox />")
  await save('canvas/canvas-project.json', '{"version":1}')
  const api = createReviewApi(join(dir, 'canvas'), async () => [], join(dir, 'app'), {
    attachPreviews: async sheet => {
      const cb = sheet.sections.flatMap(section => section.items).find(item => item.name === 'Checkbox')
      cb.preview = { source: 'vite', frames: [{ label: 'Checkbox states', url: '/specimen' }] }
      return sheet
    },
  })
  const h = await createHarness({
    canvas: true, dock: true, designSystemApi: api,
    flowPages: {
      '/specimen': {
        body: `<button id="specimen-check" data-state="unchecked" type="button">Check</button>
          <script>
            const btn = document.getElementById('specimen-check')
            document.addEventListener('pointerdown', e => { if (e.target === btn) btn.dataset.state = 'pointerdown' }, true)
            btn.addEventListener('click', () => { btn.dataset.state = 'clicked' })
          </script>`,
      },
    },
  })
  try {
    await h.page.setViewportSize({ width: 1500, height: 960 })
    await h.open()
    await h.page.locator('#workspace-sidebar').getByRole('button', { name: 'Variables', exact: true }).click()
    const sheet = h.page.locator('#design-system-sheet')
    await sheet.locator('.ds-board').first().waitFor()
    await sheet.getByRole('button', { name: 'Grid view' }).click()
    const frame = sheet.locator('.ds-preview-iframe').first().contentFrame()
    const target = frame.locator('#specimen-check')
    await target.waitFor()
    await target.click({ modifiers: ['Meta'] })
    assert.equal(await target.getAttribute('data-state'), 'unchecked', 'Command-click stops document capture pointerdown and click')
    await target.click()
    assert.equal(await target.getAttribute('data-state'), 'clicked', 'Ordinary click still interacts with the control')
  } finally { await h.close() }
})

test('Variables mode splits sources from a Layers tree that reveals frames; light and dark colors, icon grids and verdicts keep positions', async t => {
  const { dir, save } = await tempDir(t)
  await save('app/package.json', '{"dependencies":{"tailwindcss":"^4.0.0"}}')
  await save('app/theme.css', `@import "tailwindcss";
    :root { --background: #ffffff; --card: #ffffff; --foreground: #111827; --border: #e5e7eb; }
    .dark { --background: #111827; --card: #1f2937; --foreground: #ffffff; --border: #374151; }
    @theme inline { --color-background: var(--background); --color-card: var(--card); --color-foreground: var(--foreground); --color-border: var(--border); }`)
  await save('app/src/components/ui/button.tsx', 'export const Button = props => <button {...props} />')
  await save('app/pages/Home.tsx', `import { Button } from '../src/components/ui/button'
    import { Button as MuiButton, Tooltip, Dialog } from '@mui/material'
    import { Check, X } from 'lucide-react'
    export const Home = () => <><Button /><MuiButton /><Tooltip /><Dialog /><Check /><X /><Check /></>`)
  await save('canvas/canvas-project.json', '{"version":1}')
  const api = createReviewApi(join(dir, 'canvas'), async () => [], join(dir, 'app'))
  const { h, sidebar, sheet, board } = await openSheet(api)
  try {
    // The same resizable divider as File mode, with its own remembered height.
    const split = sidebar.getByRole('separator', { name: 'Resize Design system and Layers' })
    const start = Number(await split.getAttribute('aria-valuenow'))
    const box = await split.boundingBox()
    await h.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await h.page.mouse.down()
    await h.page.mouse.move(box.x + box.width / 2, box.y + 32, { steps: 4 })
    await h.page.mouse.up()
    assert.equal(Number(await split.getAttribute('aria-valuenow')), start + 32)
    assert.equal(await h.page.evaluate(() => sessionStorage.getItem('inspectorDesignSystemSourcesHeight')), String(start + 32))
    await split.press('ArrowUp')
    assert.equal(Number(await split.getAttribute('aria-valuenow')), start + 24)

    // Layers: boards → category sub-sections → families, with the workspace tree keyboard model.
    const tree = sidebar.getByRole('tree', { name: 'Design system layers' })
    const row = name => tree.getByRole('treeitem', { name, exact: true })
    const line = name => row(name).locator('> .workspace-layer-line')
    assert.deepEqual(await tree.locator('[aria-level="1"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))),
      ['@mui/material', 'src/components/ui', 'theme.css', 'Icons'])
    assert.deepEqual(await row('@mui/material').locator('[aria-level="2"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))),
      ['Actions', 'Overlays & Containers'])
    const overlays = row('@mui/material').getByRole('treeitem', { name: 'Overlays & Containers' })
    await overlays.locator('> .workspace-layer-line').click()
    await overlays.press('ArrowRight')
    await overlays.press('ArrowDown')
    const dialog = overlays.getByRole('treeitem', { name: 'Dialog' })
    assert.equal(await dialog.evaluate(node => node.getRootNode().activeElement === node), true)
    await dialog.press('Enter')
    const frame = board('@mui/material').locator('.ds-frame', { has: h.page.getByRole('button', { name: 'Open feedback for Dialog', exact: true }) })
    const stage = await sheet.locator('.ds-stage').boundingBox()
    await h.page.waitForFunction(() => !document.querySelector('#design-system-sheet').shadowRoot.querySelector('.ds-boards[data-gliding]'))
    const shown = await frame.boundingBox()
    assert.ok(shown.x >= stage.x && shown.y >= stage.y && shown.x + shown.width <= stage.x + stage.width && shown.y + shown.height <= stage.y + stage.height,
      'The chosen family is revealed on the canvas')
    assert.equal(await dialog.evaluate(node => node.getRootNode().activeElement === node), true, 'Focus stays in the tree')
    assert.equal(await dialog.getAttribute('aria-selected'), 'true')

    // Grid mode scrolls to the chosen board instead of panning.
    await sheet.getByRole('button', { name: 'Grid view' }).click()
    await sheet.getByRole('button', { name: '1 column' }).click()
    await line('theme.css').click()
    await h.page.waitForFunction(() => document.querySelector('#design-system-sheet').shadowRoot.querySelector('.ds-stage').scrollTop > 0)
    await sheet.getByRole('button', { name: 'Canvas view' }).click()

    // Light and dark Base color → Semantic tokens cards: equal values share a row in light and split in dark.
    const cards = board('theme.css').locator('.ds-semantic-card')
    assert.deepEqual(await cards.locator('.ds-color-card-title').allTextContents(), ['Light', 'Dark'])
    const rows = card => card.locator('.ds-color-row').evaluateAll(list => list.map(item => [...item.querySelectorAll('.ds-semantic-pill')].map(pill => pill.textContent)))
    assert.deepEqual(await rows(cards.first()), [['background', 'card'], ['border'], ['foreground']])
    assert.deepEqual((await rows(cards.last())).map(pills => pills.join()).sort(), ['background', 'border', 'card', 'foreground'])
    const [lightBox, darkBox] = await cards.evaluateAll(list => list.map(card => card.getBoundingClientRect()))
    assert.ok(Math.abs(lightBox.top - darkBox.top) < 1 && darkBox.left > lightBox.right, 'Light and Dark sit side by side')

    // One dense Icon Grid per library; a tile opens its own verdict and Feedback.
    const icons = board('Icons').locator('.ds-icon-grid')
    assert.deepEqual(await icons.locator('.ds-category-title').allTextContents(), ['lucide-react'])
    assert.deepEqual(await icons.locator('.ds-icon-name').allTextContents(), ['Check', 'X'])
    await icons.getByRole('button', { name: 'Open feedback for Check, 2 uses' }).click()
    await h.page.getByRole('button', { name: 'Verdict for Check: Set verdict' }).waitFor()
    assert.equal(await icons.getByRole('button', { name: 'Show uses of Check' }).count(), 1)

    // A verdict updates the frame in place: same positions for every frame and board.
    const positions = () => sheet.locator('[data-frame-id]').evaluateAll(nodes => nodes.map(node => [node.dataset.frameId, node.offsetLeft, node.offsetTop, node.offsetWidth, node.offsetHeight]))
    await row('@mui/material').getByRole('treeitem', { name: 'Actions' }).locator('> .workspace-layer-line').click()
    await h.page.waitForFunction(() => !document.querySelector('#design-system-sheet').shadowRoot.querySelector('.ds-boards[data-gliding]'))
    const before = await positions()
    const mui = board('@mui/material')
    await mui.getByRole('button', { name: 'Verdict for Button: Set verdict' }).click()
    await sheet.getByRole('menuitemradio', { name: 'Phase out', exact: true }).click()
    await mui.locator('.ds-frame[data-bucket="phase-out"]').waitFor()
    assert.deepEqual(await positions(), before)

    await sidebar.getByRole('button', { name: 'File', exact: true }).click()
    assert.equal(await split.isVisible(), false)
    assert.equal(await sidebar.getByRole('separator', { name: 'Resize Variants and Layers' }).isVisible(), true)
  } finally { await h.close() }
})


test('app feature components are hidden by default when a UI kit exists and appear via the opt-in Filter toggle', async t => {
  const { dir, save } = await tempDir(t)
  await save('app/package.json', '{"dependencies":{"tailwindcss":"^4.0.0"}}')
  await save('app/src/components/ui/button.tsx', 'export const Button = props => <button {...props} />')
  await save('app/src/components/ChatView.tsx', 'export const ChatView = () => <section>Chat</section>')
  await save('app/pages/Home.tsx', `import { Button } from '../src/components/ui/button'
    import { ChatView } from '../src/components/ChatView'
    export const Home = () => <><Button /><ChatView /></>`)
  await save('canvas/canvas-project.json', '{"version":1}')
  const api = createReviewApi(join(dir, 'canvas'), async () => [], join(dir, 'app'))
  const { h, sidebar, sheet, board } = await openSheet(api)
  try {
    const sources = sidebar.getByRole('list', { name: 'Design system sources' })
    assert.deepEqual(await sources.locator('.ds-source-label').allTextContents(), ['All', 'src/components/ui'])
    assert.equal(await board('src/components').count(), 0, 'app components hidden by default')

    await sheet.getByRole('button', { name: 'Filter', exact: true }).click()
    const popover = sheet.getByRole('dialog', { name: 'Filter design system' })
    await popover.getByRole('checkbox', { name: /Show app components/ }).check()
    await popover.press('Escape')
    assert.deepEqual(await sources.locator('.ds-source-label').allTextContents(), ['All', 'src/components/ui', 'src/components'])
    assert.equal(await board('src/components').count(), 1)
    assert.deepEqual(await board('src/components').locator('.ds-card-title').allTextContents(), ['ChatView'])

    await sheet.getByRole('button', { name: 'Remove filter App components' }).click()
    assert.equal(await board('src/components').count(), 0)
  } finally { await h.close() }
})

test('live specimen frames mount only near the view, stay under the cap, and keep their size when unloaded', async t => {
  const { dir, save } = await tempDir(t)
  const names = Array.from({ length: 24 }, (_, index) => 'Part' + String(index).padStart(2, '0'))
  for (const name of names) await save('app/src/components/ui/' + name.toLowerCase() + '.tsx', `export const ${name} = () => <span />`)
  await save('app/pages/Home.tsx', names.map(name => `import { ${name} } from '../src/components/ui/${name.toLowerCase()}'`).join('\n') +
    '\nexport const Home = () => <>' + names.map(name => `<${name} />`).join('') + '</>')
  await save('canvas/canvas-project.json', '{"version":1}')
  const api = createReviewApi(join(dir, 'canvas'), async () => [], join(dir, 'app'), {
    attachPreviews: async sheet => {
      for (const item of sheet.sections.flatMap(section => section.items)) {
        if (item.type === 'component') item.preview = { source: 'vite', frames: [{ label: item.name + ' states', url: '/specimen' }] }
      }
      return sheet
    },
  })
  const h = await createHarness({ canvas: true, dock: true, designSystemApi: api, flowPages: { '/specimen': { body: `<p>Specimen</p><script>
    parent.postMessage({ type: 'inspector-specimen-size', frameKey: location.hash.split('li-frame=')[1], width: 300, height: 200 }, '*')</script>` } } })
  try {
    await h.page.setViewportSize({ width: 1500, height: 960 })
    await h.open()
    await h.page.locator('#workspace-sidebar').getByRole('button', { name: 'Variables', exact: true }).click()
    const sheet = h.page.locator('#design-system-sheet')
    await sheet.locator('.ds-board').first().waitFor()
    await sheet.getByRole('button', { name: 'Grid view' }).click()
    const stage = sheet.locator('.ds-stage')
    const card = name => sheet.locator('.ds-frame', { has: h.page.getByRole('button', { name: 'Open feedback for ' + name, exact: true }) })
    const settled = () => h.page.waitForFunction(() => {
      const live = [...document.querySelector('#design-system-sheet').shadowRoot.querySelectorAll('.ds-preview-iframe')]
      return live.length && live.every(frame => frame.dataset.measured)
    })
    const liveCount = () => sheet.locator('.ds-preview-iframe').count()
    await card(names[0]).locator('.ds-preview-iframe[data-measured]').waitFor()
    await settled()
    const sizes = () => sheet.locator('.ds-frame').evaluateAll(nodes => nodes.map(node => {
      const box = node.getBoundingClientRect()
      return [box.width, box.height]
    }))
    const measured = await sizes()
    assert.ok(await liveCount() <= 8, 'Only cards near the view load their live frame')
    assert.ok(await sheet.locator('.ds-preview-frame[data-placeholder]').count() >= 8, 'Far cards hold a placeholder')

    // Scrolling to the end loads the far cards and unloads earlier ones, which keep their measured size.
    await stage.evaluate(node => { node.scrollTop = node.scrollHeight })
    await card(names.at(-1)).locator('.ds-preview-iframe[data-measured]').waitFor()
    await settled()
    assert.ok(await liveCount() <= 8, 'The live frame count stays under the cap')
    const unloaded = sheet.locator('.ds-frame:has(.ds-preview-frame[data-placeholder][style*="height: 200px"])').first()
    assert.deepEqual(await unloaded.locator('.ds-preview-frame').evaluate(node => [node.style.width, node.style.height]), ['300px', '200px'])
    const index = await unloaded.evaluate(node => [...node.getRootNode().querySelectorAll('.ds-frame')].indexOf(node))
    assert.deepEqual((await sizes())[index], measured[index], 'An unloaded card keeps its size')

    // Scrolling back reloads it in the same place.
    const before = await unloaded.evaluate(node => [node.offsetTop, node.offsetLeft, node.offsetWidth, node.offsetHeight])
    const name = await unloaded.locator('.ds-card-title').first().textContent()
    await unloaded.evaluate(node => node.scrollIntoView({ block: 'center' }))
    const reloaded = card(name)
    await reloaded.locator('.ds-preview-iframe[data-measured]').waitFor()
    assert.deepEqual(await reloaded.evaluate(node => [node.offsetTop, node.offsetLeft, node.offsetWidth, node.offsetHeight]), before)
    assert.ok(await liveCount() <= 8)

    // Canvas pan reaches frames through the camera transform too.
    await sheet.getByRole('button', { name: 'Canvas view' }).click()
    const far = await sheet.locator('.ds-frame:has(.ds-preview-frame[data-placeholder])').last().locator('.ds-card-title').first().textContent()
    const target = card(far)
    assert.equal(await target.locator('.ds-preview-iframe').count(), 0)
    const box = await target.boundingBox(), view = await stage.boundingBox()
    await h.page.mouse.move(view.x + view.width / 2, view.y + view.height / 2)
    await h.page.mouse.wheel(box.x - view.x - 100, box.y - view.y - 100)
    await target.locator('.ds-preview-iframe').waitFor()
    // Past the cap, every loaded frame is one in (or within 250px of) the visible canvas.
    await h.page.waitForFunction(() => {
      const root = document.querySelector('#design-system-sheet').shadowRoot
      const view = root.querySelector('.ds-stage').getBoundingClientRect()
      const live = [...root.querySelectorAll('.ds-preview-iframe')]
      return live.length <= 8 || live.every(frame => {
        const box = frame.parentNode.getBoundingClientRect()
        return box.bottom >= view.top - 250 && box.top <= view.bottom + 250 && box.right >= view.left - 250 && box.left <= view.right + 250
      })
    }, null, { timeout: 5000 })
  } finally { await h.close() }
})

test('swatch hex reads exact RGB for low-alpha colors and keeps transparent, color-mix and invalid values honest', async () => {
  const { chromium } = await import('playwright')
  const browser = await chromium.launch({ headless: true, ...(process.env.INSPECTOR_BROWSER ? { executablePath: process.env.INSPECTOR_BROWSER } : {}) })
  try {
    const page = await browser.newPage()
    const { readFile } = await import('node:fs/promises')
    await page.route('http://sheet.test/**', async route => {
      const name = new URL(route.request().url()).pathname.slice(1)
      if (name === '') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><script>window.LocalhostInspector = {}</script>' })
      route.fulfill({ contentType: 'text/javascript', body: await readFile(join(project, 'scripts/flow', name), 'utf8') })
    })
    await page.goto('http://sheet.test/')
    const hexes = await page.evaluate(async values => {
      const { hexOf } = await import('/design-system-colors.mjs')
      return values.map(hexOf)
    }, ['oklch(0.7 0.15 250)', 'oklch(0.7 0.15 250 / 0.1)', 'rgb(17 34 51 / 0.05)', 'transparent',
      'color-mix(in srgb, #112233 50%, transparent)', 'not-a-color', 'var(--missing)'])
    const [opaque, faint, rgba, transparent, mixed, invalid, unresolved] = hexes
    assert.match(opaque, /^#[0-9a-f]{6}$/)
    assert.equal(faint, opaque + ' / 10%', 'low alpha keeps the opaque RGB instead of premultiplied rounding')
    assert.equal(rgba, '#112233 / 5%')
    assert.equal(transparent, '#000000 / 0%')
    assert.equal(mixed, '#112233 / 50%')
    assert.equal(invalid, null)
    assert.equal(unresolved, null)
  } finally {
    await browser.close()
  }
})

test('utility families collapse into Utilities on mixed boards, stay expanded on utilities-only boards, and File Layers badges MUI components', async t => {
  const { dir, save } = await tempDir(t)
  await save('app/pages/Home.tsx', `import { Button, Stack, ThemeProvider, CssBaseline } from '@mui/material'
    import { QueryClientProvider } from '@tanstack/react-query'
    export const Home = () => <QueryClientProvider><ThemeProvider><CssBaseline /><Stack><Button>Save</Button></Stack></ThemeProvider></QueryClientProvider>`)
  await save('canvas/canvas-project.json', '{"version":1}')
  const api = createReviewApi(join(dir, 'canvas'), async () => [], join(dir, 'app'))
  const h = await createHarness({
    canvas: true, dock: true, designSystemApi: api,
    flowPages: {
      '/': {
        body: '<main><div class="MuiStack-root"><span>Row</span></div><button class="MuiButtonBase-root MuiButton-root">Save</button></main>',
      },
    },
  })
  try {
    await h.page.setViewportSize({ width: 1500, height: 960 })
    await h.open()
    const sidebar = h.page.locator('#workspace-sidebar')

    // File -> Layers shows MUI Button as a component badge while keeping MuiStack-root plain.
    const layers = sidebar.getByRole('tree', { name: 'Layers', exact: true })
    await layers.locator('[data-component]').filter({ hasText: 'Button' }).waitFor()
    const badged = await layers.locator('[data-component]').allTextContents()
    assert.ok(badged.some(text => text.includes('Button')), 'MUI Button gets a component badge in Layers')
    assert.ok(!badged.some(text => text.includes('Group') || text.includes('Stack')), 'MuiStack-root stays a plain group without a component badge')

    // Variables -> Design System Sheet puts ThemeProvider/CssBaseline inside a collapsed Utilities row on @mui/material.
    await sidebar.getByRole('button', { name: 'Variables', exact: true }).click()
    const sheet = h.page.locator('#design-system-sheet')
    const muiBoard = sheet.locator('.ds-board[data-source="@mui/material"]')
    const utilities = muiBoard.locator('details.ds-sub-collapsible[aria-label="Utilities"]')
    await utilities.waitFor()
    assert.equal(await utilities.evaluate(node => node.open), false, 'Utilities starts collapsed on mixed boards')

    // A utilities-only board (QueryClientProvider) renders expanded so its card never overflows the board.
    const queryBoard = sheet.locator('.ds-board', { has: h.page.getByRole('button', { name: 'Open feedback for QueryClientProvider', exact: true }) })
    await queryBoard.waitFor()
    assert.equal(await queryBoard.locator('details.ds-sub-collapsible').count(), 0, 'Utilities-only board is not collapsed')
    const queryCardBox = await queryBoard.locator('.ds-frame').first().boundingBox()
    const queryBoardBox = await queryBoard.boundingBox()
    assert.ok(queryCardBox.x + queryCardBox.width <= queryBoardBox.x + queryBoardBox.width + 1, 'Utilities-only card stays inside its board')

    // Searching auto-opens Utilities, and clearing search re-collapses it (no permanent sticky open).
    await sheet.getByRole('button', { name: 'Filter', exact: true }).click()
    const popover = sheet.getByRole('dialog', { name: 'Filter design system' })
    const search = popover.getByRole('searchbox', { name: 'Search by name' })
    await search.fill('t')
    await search.press('Enter')
    assert.equal(await utilities.evaluate(node => node.open), true, 'Search auto-opens Utilities')
    await sheet.getByRole('button', { name: /Remove filter/ }).click()
    assert.equal(await utilities.evaluate(node => node.open), false, 'Clearing search re-collapses Utilities')

    // Clicking ThemeProvider in Design System Layers opens Utilities, keeps the card inside the board, and keeps verdicts reachable.
    const dsTree = sidebar.getByRole('tree', { name: 'Design system layers' })
    const utilBranch = dsTree.getByRole('treeitem', { name: 'Utilities' }).first()
    await utilBranch.locator('> .workspace-layer-line').click()
    await utilBranch.press('ArrowRight')
    const providerRow = utilBranch.getByRole('treeitem', { name: 'ThemeProvider' })
    await providerRow.press('Enter')
    assert.equal(await utilities.evaluate(node => node.open), true, 'Revealing a utility family expands Utilities')
    const card = utilities.locator('.ds-frame', { has: h.page.getByRole('button', { name: 'Open feedback for ThemeProvider', exact: true }) })
    const cardBox = await card.boundingBox()
    const boardBox = await muiBoard.boundingBox()
    assert.ok(cardBox.x + cardBox.width <= boardBox.x + boardBox.width + 1, 'Opened utility card stays inside its board')
    await card.getByRole('button', { name: /Set verdict/ }).click()
    await sheet.getByRole('menuitemradio', { name: 'Use', exact: true }).click()
    await card.getByRole('button', { name: /Verdict for ThemeProvider: Use/ }).waitFor()
    assert.equal(await utilities.evaluate(node => node.open), true, 'Utilities stays open after setting a verdict')
  } finally { await h.close() }
})

test('typography rows with no readable font fields show Set in code instead of a misleading default preview', async t => {
  const { dir, save } = await tempDir(t)
  await save('app/package.json', '{"dependencies":{"@mui/material":"^7.0.0"}}')
  await save('app/src/theme.ts', `import { createTheme } from '@mui/material/styles'
    import { makeSize } from './helpers'
    export const theme = createTheme({ typography: { h1: { fontSize: makeSize() }, h2: { fontSize: '2rem', fontWeight: 700 } } })`)
  await save('canvas/canvas-project.json', '{"version":1}')
  const api = createReviewApi(join(dir, 'canvas'), async () => [], join(dir, 'app'))
  const { h, sheet } = await openSheet(api)
  try {
    const h1Row = sheet.locator('.ds-type-row', { hasText: 'H1' })
    const h2Row = sheet.locator('.ds-type-row', { hasText: 'H2' })
    await h1Row.waitFor()
    assert.equal(await h1Row.locator('.ds-type-sample').innerText(), 'Set in code')
    assert.match(await h2Row.locator('.ds-type-sample').innerText(), /quick brown fox/i)
  } finally { await h.close() }
})
