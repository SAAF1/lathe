// Opens one workbench frame on Real Inner Lathe through Outer's origin with the Canvas's own replay
// code (Outer's served replay.mjs): ordinary clicks, recipe steps and the frame's checkpoint (text,
// menus, pressed toggles, selected rows). Background capture and --map verification therefore see
// exactly what a click on that card in Outer's Canvas shows.
import { renderedText } from '../flow/page-state.mjs'

export async function openWorkbenchFrame(page, origin, frame, { flowPath = '/__lathe-outer/', timeoutMs = 6000 } = {}) {
  // Each card starts from a fresh session, as on a first click: Inner keeps some view choices (the
  // Design System Sheet's Grid view) in sessionStorage, which one tab shares across its loads.
  if (page.url().startsWith(origin + '/')) await page.evaluate(() => sessionStorage.clear())
  await page.goto(origin + frame.route, { waitUntil: 'domcontentloaded', timeout: 15000 })
  await page.waitForFunction(renderedText, undefined, { timeout: 15000 })
  await page.locator('body[data-workspace-ready]').waitFor({ timeout: 10000 })
  const failure = await page.evaluate(async ({ module, frame, timeoutMs }) => {
    try {
      const { replayStepsAndCheckpoint } = await import(module)
      // The Canvas replays into an iframe; here Inner is the page, so it is its own frame. The
      // Canvas's own document (where its replay guard keeps focus) is a separate, empty one.
      const app = { contentDocument: document, ownerDocument: document.implementation.createHTMLDocument('') }
      await replayStepsAndCheckpoint(document, app, frame, () => true, timeoutMs)
      return null
    } catch (error) {
      return (error.stage ? error.stage + ': ' : '') + error.message
    }
  }, { module: origin + flowPath + 'replay.mjs', frame, timeoutMs })
  if (failure) throw Error(frame.label + ': ' + failure)
}

// Inner's journal for the sample app's own route, read through Outer's origin (Inner's /__inspector-flow/
// passes through). Every journal write bumps `revision`, so an unchanged revision with no edits means a
// replay wrote nothing; Inner's helper POSTs on load (load, ping, catalogs, applyStatus) are reads.
export async function innerJournal(origin) {
  const response = await fetch(origin + '/__inspector-flow/workspace-inspector', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'load', route: '/' }),
  })
  const data = await response.json().catch(() => null)
  const value = data?.value
  if (!response.ok || !Array.isArray(value?.edits)) throw Error('Inner journal unavailable: HTTP ' + response.status)
  return { revision: value.revision, edits: value.edits.length, pending: value.pending?.length ?? 0 }
}
