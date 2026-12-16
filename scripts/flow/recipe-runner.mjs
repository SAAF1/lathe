// Runs replay recipes in Lathe's guarded capture browser (same-origin GET only: every other request
// is aborted), verifies each one twice, and keeps verified recipes in the project's private state.
// Re-runs verify the cache first with no AI call; INSPECTOR_NO_AI=1 never reaches the compiler.
// Guardrail: see docs/decisions/recipes-and-live-replay.md
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { captureContext, isHotReloadSocket, isWriteRequest } from './capture-context.mjs'
import { flowRoute, observePage, renderedText } from './page-state.mjs'
import { askClaude, compileRecipes, validateRecipe } from './recipe-compiler.mjs'
import { hasVisibleText, runRecipeStep } from './replay-actions.mjs'
import { routesEquivalent } from './replay.mjs'
import { approvedOnce, enclosingProxyRepo, privateRepoState, readConfigFile, writePrivateFile } from './repo-config.mjs'

const stageError = (stage, message) => Object.assign(Error(message), { stage })

// The same step code as the Canvas, serialized into the page with its two helpers.
const stepScript = (step, absentText, timeoutMs) => `(async () => {
  try {
    await (${runRecipeStep})(document, ${JSON.stringify(step)}, { observe: ${observePage}, hasText: ${hasVisibleText},
      absentText: ${JSON.stringify(absentText)}, timeoutMs: ${timeoutMs} })
    return null
  } catch (error) { return { stage: error.stage ?? 'control', message: error.message } }
})()`

// Opens the recipe's first route, runs its steps, and waits for its route and expected text.
// A step that loads a new document is allowed but reported, since that frame stays a screenshot.
export async function replayRecipe(page, frame, origin, { timeoutMs = 4500, onStepStart } = {}) {
  const entry = frame.startRoute ?? frame.route
  const response = await page.goto(new URL(entry, origin).href, { waitUntil: 'domcontentloaded', timeout: 12000 })
  if (response && !response.ok()) throw stageError('load', 'HTTP ' + response.status())
  await page.waitForFunction(renderedText, undefined, { timeout: 10000 })
  const routeNow = () => {
    const url = new URL(page.url())
    if (url.origin !== origin) throw stageError('redirect', 'Left the app')
    return flowRoute(url)
  }
  if (!routesEquivalent(routeNow(), entry)) throw stageError('redirect', 'Redirected to ' + routeNow())
  let loads = 0
  const counted = () => { loads++ }
  page.on('domcontentloaded', counted)
  try {
    onStepStart?.()
    const last = frame.steps.findLastIndex(step => step.op !== 'expectText')
    for (const [index, step] of frame.steps.entries()) {
      const before = loads
      let failed
      try {
        failed = await page.evaluate(stepScript(step.op ? step : { ...step, op: 'click' }, index === last ? frame.expectText ?? null : null, timeoutMs))
      } catch (error) {
        if (loads === before && !/context was destroyed|navigat/i.test(error.message)) throw error
      }
      if (loads !== before || failed === undefined) {
        await page.waitForLoadState('domcontentloaded')
        await page.waitForFunction(renderedText, undefined, { timeout: 10000 })
      } else if (failed) throw stageError(failed.stage, failed.message)
      const at = routeNow()
      if (!routesEquivalent(at, frame.route) && !routesEquivalent(at, entry)) throw stageError('redirect', 'Redirected to ' + at)
    }
    const shown = `(${hasVisibleText})(document, ${JSON.stringify(frame.expectText)})`
    const deadline = Date.now() + timeoutMs
    while (!(routesEquivalent(routeNow(), frame.route) && await page.evaluate(shown).catch(() => false))) {
      if (Date.now() > deadline) throw stageError('checkpoint', 'Expected text "' + frame.expectText + '" did not appear on ' + frame.route)
      await pause(40)
    }
    return { heading: await page.evaluate(observePage, 'heading'), fullReload: loads > 0 }
  } finally { page.off('domcontentloaded', counted) }
}

// Two runs in fresh guarded contexts. Any non-GET HTTP request or non-HMR WebSocket write is blocked
// and counted (including delayed autosaves during the settle window), so a write-capable recipe is
// never marked read-only and never reaches the server during verification.
export async function verifyRecipe(browser, origin, recipe, { viewport, contextOptions = {}, runs = 2, settleMs = 2500 } = {}) {
  let nonGetRequests = 0
  let fullReload = false
  let heading
  let png
  for (let run = 0; run < runs; run++) {
    const context = await captureContext(browser, origin, viewport, 1, { ...contextOptions, allowSameOriginWebSocket: false, colorScheme: 'light' })
    try {
      const page = await context.newPage()
      let stepsStarted = false
      page.on('request', request => { if (isWriteRequest(request)) nonGetRequests++ })
      // Intercept app WebSockets locally without connecting upstream: 0 bytes reach the server, and
      // any app socket opened or message sent after step 0 is counted as a write.
      await page.routeWebSocket('**/*', ws => {
        if (isHotReloadSocket(ws.url())) { ws.connectToServer(); return }
        if (stepsStarted) nonGetRequests++
        ws.onMessage(() => { if (stepsStarted) nonGetRequests++ })
      })
      const result = await replayRecipe(page, recipe, origin, { onStepStart: () => { stepsStarted = true } })
      fullReload ||= result.fullReload
      heading = result.heading
      if (run === runs - 1) png = await page.screenshot({ animations: 'disabled', timeout: 5000 })
      if (settleMs > 0) await pause(settleMs)
    } catch (error) {
      return { ok: false, error: (error.stage ? error.stage + ': ' : '') + error.message.split('\n')[0].slice(0, 200) }
    } finally { await context.close().catch(() => {}) }
  }
  return { ok: true, nonGetRequests, fullReload, heading, png }
}

const cacheFile = root => join(privateRepoState(root), 'recipes.json')
const withoutMeta = ({ id: _id, verified: _verified, ...recipe }) => recipe

async function readRecipes(path) {
  const saved = await readConfigFile(path)
  return Array.isArray(saved.recipes) ? saved.recipes : []
}

// Committed recipes run only after the same one-time local approval as committed start and build commands.
async function committedRecipes(root, approve) {
  const recipes = await readRecipes(join(root, 'inspector.recipes.json'))
  if (!recipes.length) return { recipes: [] }
  if (await approvedOnce(privateRepoState(root), ['recipes', root, recipes], approve)) return { recipes }
  return { recipes: [], gap: { route: '/', reason: 'Review inspector.recipes.json, then map again with --approve-recipes' } }
}

// Cached and committed recipes are verified first. The compiler runs only when asked (`compile`),
// local AI is allowed, and there is no verified cache yet or a cached recipe broke; up to two repair
// rounds send each failure back. `verify` and `ask` are injected so tests never launch a browser or CLI.
export async function runRecipePass({ appRoot, map, verify, ask = askClaude, compile = false, allowAiData = false, approve = false }) {
  if (compile && !allowAiData) throw Error('--recipes requires --data synthetic or sandbox mode so live app text is never sent to AI')
  const root = await enclosingProxyRepo(appRoot)
  const gaps = []
  const verified = []
  const kept = []
  let aiCalls = 0
  const attempt = async (raw, origin) => {
    let recipe
    try { recipe = validateRecipe(withoutMeta(raw)) } catch (error) { return { recipe: raw, error: error.message } }
    if (verified.some(item => item.recipe.id === recipe.id)) return null
    const result = await verify(recipe)
    if (!result.ok) return { recipe, error: result.error }
    verified.push({ recipe, result, origin })
    if (origin !== 'repo') kept.push({ ...recipe, verified: { nonGetRequests: result.nonGetRequests, fullReload: result.fullReload } })
    return null
  }
  const committed = await committedRecipes(root, approve)
  if (committed.gap) gaps.push(committed.gap)
  for (const raw of committed.recipes) {
    const failure = await attempt(raw, 'repo')
    if (failure) gaps.push({ route: failure.recipe?.route ?? '/', action: failure.recipe?.name, reason: 'Committed recipe did not verify: ' + failure.error })
  }
  const cached = await readRecipes(cacheFile(root))
  let failures = []
  for (const raw of cached) {
    const failure = await attempt(raw, 'cache')
    if (failure) failures.push(failure)
  }
  const hasGaps = (map.gaps ?? []).length > 0 || (map.coverageLedger?.routes?.missing ?? []).length > 0
  if (compile && process.env.INSPECTOR_NO_AI !== '1' && hasGaps && (!cached.length || failures.length)) {
    for (let round = 0; round < 3; round++) {
      aiCalls++
      let compiled
      try { compiled = await compileRecipes({ appRoot, map, ask, failures }) } catch (error) {
        gaps.push({ route: '/', reason: 'Recipe compiler: ' + error.message.split('\n')[0].slice(0, 160) })
        break
      }
      failures = [...compiled.rejected]
      for (const recipe of compiled.recipes) {
        const failure = await attempt(recipe, 'ai')
        if (failure) failures.push(failure)
      }
      if (!failures.length) break
    }
  }
  for (const failure of failures) {
    gaps.push({ route: failure.recipe?.route ?? '/', action: failure.recipe?.name, reason: 'Recipe did not verify: ' + failure.error })
  }
  if (cached.length || kept.length) await writePrivateFile(cacheFile(root), JSON.stringify({ version: 1, recipes: kept }, null, 2) + '\n')
  return { verified, gaps, aiCalls }
}

// The frame fields a verified recipe adds to map.json. Live replay reads `recipe` (see recipeLiveAllowed).
export function recipeFrameFields(recipe, result) {
  return {
    ...(recipe.startRoute ? { startRoute: recipe.startRoute } : {}),
    expectText: recipe.expectText,
    recipe: { id: recipe.id, readOnly: result.nonGetRequests === 0, nonGetRequests: result.nonGetRequests, ...(result.fullReload ? { fullReload: true } : {}) },
    reopenReason: result.fullReload ? 'Recipe preview (screenshot only: a step loads a new page).'
      : 'Recipe preview (screenshot only: it can send changes, so it replays live only in sandbox mode).',
  }
}

// The mapper's hook: verify (and, with --recipes, compile) recipes, then add each verified one as a frame.
export async function mapRecipes({ browser, appRoot, origin, viewport, map, contextOptions, compile, allowAiData = false, approve, add, gaps }) {
  const pass = await runRecipePass({ appRoot, map, compile, allowAiData, approve,
    verify: recipe => verifyRecipe(browser, origin, recipe, { viewport, contextOptions }) })
  for (const { recipe, result } of pass.verified) await add(recipe, result)
  gaps.push(...pass.gaps)
  if (pass.verified.length || pass.aiCalls) console.log('Recipes:', pass.verified.length, 'verified,', pass.aiCalls, 'AI calls')
}

// Pass 2 for recipe frames: one page, one recipe after another, desktop only, with app WebSockets blocked.
export async function captureRecipePreviews(context, origin, frames, size, shoot) {
  const gaps = []
  if (!frames.length) return gaps
  const page = await context.newPage()
  const encoder = await context.newPage()
  try {
    await page.routeWebSocket('**/*', ws => { if (isHotReloadSocket(ws.url())) ws.connectToServer(); else ws.close({ code: 1008, reason: 'blocked' }) })
    await page.setViewportSize(size)
    for (const frame of frames) {
      try {
        await replayRecipe(page, frame, origin)
        await shoot(page, encoder, frame)
      } catch (error) {
        gaps.push({ id: frame.id, label: frame.label, preset: 'desktop', stage: error.stage ?? 'recipe', reason: 'capture-failed',
          detail: error.message.split('\n')[0].slice(0, 140) })
      }
    }
  } finally { await Promise.all([page.close(), encoder.close()]).catch(() => {}) }
  return gaps
}
