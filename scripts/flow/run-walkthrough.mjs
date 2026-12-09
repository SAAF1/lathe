// Run a saved walkthrough in the guarded capture browser and import its ordered
// Desktop screenshots as a recorded journey. Journey IDs come from importJourney.
import { readFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from './browser-launch.mjs'
import { captureContext, captureGuard } from './capture-context.mjs'
import { locateTrigger } from './discover.mjs'
import { importJourney, journeyId } from './journey-import.mjs'
import { mergeSuiteRows } from './journey-suite.mjs'

export async function runWalkthrough({ appRoot, origin, file, suite, data }) {
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/.test(origin)) throw Error('Use a disposable localhost app over HTTP')
  const walkthrough = JSON.parse(await readFile(file, 'utf8'))
  if (walkthrough?.version !== 1 || !Array.isArray(walkthrough.steps) || !walkthrough.steps.length) throw Error('Expected a version 1 walkthrough with steps')
  const guard = await captureGuard(appRoot, origin, data ? { data } : {})
  const browser = await launchBrowser()
  const checkpoints = []
  try {
    const context = await captureContext(browser, origin, { width: 1440, height: 900 }, 1, { guard })
    const page = await context.newPage()
    await page.goto(new URL(walkthrough.start ?? '/', origin).href, { waitUntil: 'load', timeout: 15000 })
    for (const step of walkthrough.steps) {
      for (const action of step.actions ?? [step]) {
        if (action.goto) await page.goto(new URL(action.goto, origin).href, { waitUntil: 'load', timeout: 15000 })
        if (action.select) await locateTrigger(page, action.select).selectOption(String(action.select.value ?? ''), { timeout: 5000 })
        if (action.fill) await locateTrigger(page, action.fill).fill(String(action.fill.value ?? ''), { timeout: 5000 })
        if (action.click) await locateTrigger(page, action.click).click({ timeout: 5000 })
      }
      if (new URL(page.url()).origin !== origin) throw Error('Walkthrough left the app at ' + step.key)
      const assertions = []
      if (step.expectText) {
        await page.getByText(step.expectText).first().waitFor({ timeout: 5000 })
        assertions.push('Text visible: ' + step.expectText)
      }
      await page.evaluate(() => document.fonts.ready)
      const png = await page.screenshot({ animations: 'disabled' })
      checkpoints.push({ key: step.key, label: step.label ?? step.key, assertions, readImage: async () => png })
    }
  } finally { await browser.close() }
  // Identity excludes the port, so a re-run on another port keeps the same IDs.
  const source = { runner: 'walkthrough', testKey: walkthrough.key ?? basename(file, '.json'), target: 'desktop',
    title: walkthrough.title ?? basename(file), file: basename(file) }
  const id = journeyId(source)
  const journey = await importJourney({ version: 1, status: 'passed', source, checkpoints }, join(suite, 'journeys', id))
  await mergeSuiteRows(suite, [{ id: 'walkthrough:' + source.testKey, title: source.title, file: source.file, target: 'desktop',
    status: journey.frames.length > 1 ? 'flow' : 'single-checkpoint', journey: id, checkpoints: journey.frames.length,
    assertions: journey.frames.reduce((sum, frame) => sum + frame.assertions.length, 0) }])
  return journey
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [appRoot, url, file, suite, flag, data] = process.argv.slice(2)
  if (!appRoot || !url || !file || !suite || (flag && flag !== '--data')) throw Error('Usage: node scripts/flow/run-walkthrough.mjs APP_DIRECTORY LOCALHOST_URL WALKTHROUGH.json SUITE_DIRECTORY [--data synthetic]')
  const journey = await runWalkthrough({ appRoot: resolve(appRoot), origin: new URL(url).origin, file: resolve(file), suite: resolve(suite), data })
  console.log('Imported ' + journey.frames.length + ' walkthrough steps as journey ' + journey.id)
}
