import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { launchBrowser } from './browser-launch.mjs'
import { captureContext } from './capture-context.mjs'
import { collectPagePositions, savePositions } from './capture-positions.mjs'
import { createPhotoCapture } from './component-photos.mjs'
import { clickTrigger, findTrigger } from './discover.mjs'
import { contentOverflow, framePresets, growToContents } from './frame-view.mjs'
import { flowRoute, observePage, renderedText, tierTwoRoles } from './page-state.mjs'
import { mergeJsonFile } from './json-merge.mjs'
import { refuseDestructiveGets } from './map-writes.mjs'
import { captureRecipePreviews } from './recipe-runner.mjs'
import { hasVisibleText, isRecipeFrame } from './replay-actions.mjs'
import { settleVisuals } from './settle-visuals.mjs'

// Older callers import the context factory from here.
export { captureContext }

// The page's heading and open surfaces, plus Tier-2 overlays only when the checkpoint names one,
// and a recipe's expected text when it is visible.
export async function readCheckpointState(page, frame) {
  const { heading, surfaces } = await page.evaluate(observePage, frame.checkpointVersion >= 2 ? 'page-v2' : 'page')
  const checkpoint = frame.checkpoint ?? []
  if (checkpoint.some(check => tierTwoRoles.has(check.role))) surfaces.push(...(await page.evaluate(observePage, 'overlays')).overlays)
  for (const check of checkpoint.filter(item => item.role === 'text')) {
    if (await page.evaluate(`(${hasVisibleText})(document, ${JSON.stringify(check.label)})`)) surfaces.push(check)
  }
  return { heading, surfaces }
}

export async function verifyCaptureState(page, frame, origin) {
  const url = new URL(page.url())
  if (url.origin !== origin || flowRoute(url) !== frame.route) return false
  const { heading, surfaces } = await readCheckpointState(page, frame)
  return (!frame.heading || frame.heading === heading) && frame.checkpoint.every(check =>
    surfaces.some(surface => surface.role === check.role && surface.label === check.label))
}

// Encode one screenshot into several WebP widths in a single page round trip.
export async function encodeWebpSizes(encoder, png, sizes) {
  return encoder.evaluate(async ({ base64, sizes }) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + base64
    await image.decode()
    const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d')
    return sizes.map(({ maxWidth, quality }) => {
      const width = Math.min(maxWidth, image.naturalWidth || maxWidth)
      const height = Math.max(1, Math.round((image.naturalHeight || width) * width / Math.max(1, image.naturalWidth || width)))
      Object.assign(canvas, { width, height })
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(image, 0, 0, width, height)
      return canvas.toDataURL('image/webp', quality).split(',')[1]
    })
  }, { base64: png.toString('base64'), sizes })
}

export async function encodeThumb(encoder, png, path, maxWidth = 640) {
  const [encoded] = await encodeWebpSizes(encoder, png, [{ maxWidth, quality: .84 }])
  await writeFile(path + '.tmp', Buffer.from(encoded, 'base64'))
  await rename(path + '.tmp', path)
}

export async function capture(page, encoder, output, file, overviewWidth, thumbFile, { positionsId, includeChrome = false } = {}) {
  await page.evaluate(settleVisuals)
  const { width, height } = page.viewportSize()
  const sharp = width * height * 4 <= 8_000_000
  const png = await page.screenshot({ animations: 'disabled', scale: sharp ? 'device' : 'css', timeout: 5000 })
  const measured = positionsId && await collectPagePositions(page, { includeChrome }) // positions/<id>.json, measured at this moment
  const images = await encoder.evaluate(async ({ base64, width, height, sharp }) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + base64
    await image.decode()
    const canvas = document.createElement('canvas'), context = canvas.getContext('2d')
    const encode = (width, height) => {
      Object.assign(canvas, { width, height })
      context.imageSmoothingQuality = 'high'
      context.drawImage(image, 0, 0, width, height)
      return canvas.toDataURL('image/webp', .94).split(',')[1]
    }
    return [encode(width, height), sharp && encode(image.width, image.height)]
  }, { base64: png.toString('base64'), width: overviewWidth ?? width,
    height: overviewWidth ? Math.max(1, Math.round(height * overviewWidth / width)) : height, sharp })
  const sharpFile = file.replace(/\.webp$/, '-2x.webp')
  for (const [name, encoded] of [[file, images[0]], [sharpFile, images[1]]]) {
    if (!encoded) continue
    const path = join(output, name)
    await writeFile(path + '.tmp', Buffer.from(encoded, 'base64'))
    await rename(path + '.tmp', path)
  }
  if (positionsId) await savePositions(output, positionsId, { photo: file, photoBytes: Buffer.from(images[0], 'base64'), measured }).catch(() => {})
  if (thumbFile) await encodeThumb(encoder, png, join(output, thumbFile))
  return sharp ? sharpFile : undefined
}

// Which of a route's first interactive steps are visible on its base screen at this size.
async function firstStepVisibility(page, steps) {
  const visible = new Map()
  for (const step of steps) {
    const trigger = await findTrigger(page, step, { includeHidden: true })
    if (trigger) visible.set(JSON.stringify(step), await trigger.isVisible().finally(() => trigger.dispose()))
  }
  return visible
}

export async function capturePreviews(browser, output, map, contextOptions = {}) {
  const { origin, viewport, frames } = map
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)) throw Error('Expected a localhost map')
  const { presets: wantedPresets, concurrency = 2, priorityFrames, ...ctxOpts } = contextOptions
  const allPresets = Object.entries(framePresets(viewport))
  const chosenPresets = wantedPresets?.length
    ? allPresets.filter(([name]) => wantedPresets.includes(name))
    : allPresets
  const context = await captureContext(browser, origin, viewport, 2, ctxOpts)
  const previews = {}
  const gaps = []
  // Merge this run's views into previews.json as they land, under the shared lock,
  // so an open canvas can upgrade in place and a concurrent recapture keeps its entries.
  const file = join(output, 'previews.json')
  const dirty = new Set()
  let flushing = Promise.resolve()
  let lastFlush = 0
  const flush = (final = false) => {
    flushing = flushing.catch(() => {}).then(async () => {
      if (!dirty.size && !final) return
      const ids = [...dirty]
      dirty.clear()
      lastFlush = Date.now()
      await mergeJsonFile(file, existing => {
        const next = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}
        for (const id of ids) next[id] = { ...next[id], ...previews[id] }
        return next
      }, { fallback: {} })
    })
    return flushing
  }
  try {
    const photos = chosenPresets.some(([name]) => name === 'desktop') && await createPhotoCapture(output, frames).catch(() => null)
    const work = []
    const isScreenshotOnly = frame => frame.reopenable === false || Boolean(frame.theme && frame.theme !== 'light') || Boolean(frame.edgeState)
    const priority = new Set(priorityFrames ?? [])
    const ordered = [...frames.filter(frame => priority.has(frame.id)), ...frames.filter(frame => !priority.has(frame.id))]
    for (const [preset, size] of chosenPresets) {
      for (const frame of ordered) {
        if (isScreenshotOnly(frame) || isRecipeFrame(frame) || (frame.status && frame.status !== 'captured')) continue
        const url = new URL(frame.route, origin)
        if (/^frame-\d+$/.test(frame.id) && url.origin === origin) work.push({ preset, size, frame, url })
      }
    }
    // At tablet and phone sizes, a base screen records which first steps it shows.
    // A state whose first control is hidden there is marked without reloading.
    const firstSteps = new Map()
    for (const frame of frames) {
      if (!frame.steps?.length || isRecipeFrame(frame)) continue
      const steps = firstSteps.get(frame.route) ?? new Map()
      steps.set(JSON.stringify(frame.steps[0]), frame.steps[0])
      firstSteps.set(frame.route, steps)
    }
    // Each base screen's check is a promise, so a state waits when another worker has already started it.
    const baseVisibility = new Map()
    const workers = Math.max(1, Math.min(concurrency, work.length || 1))
    let next = 0
    async function runWorker() {
      const sharedPage = await context.newPage()
      const encoder = await context.newPage()
      try {
        while (next < work.length) {
          const { preset, size: { width, height }, frame, url } = work[next++]
          const baseKey = preset + '\0' + frame.route
          let reportVisibility = null
          if (preset !== 'desktop' && !frame.steps?.length && firstSteps.has(frame.route) && !baseVisibility.has(baseKey)) {
            baseVisibility.set(baseKey, new Promise(done => { reportVisibility = done }))
          }
          if (preset !== 'desktop' && frame.steps?.length &&
              (await baseVisibility.get(baseKey))?.get(JSON.stringify(frame.steps[0])) === false) {
            (previews[frame.id] ??= {})[preset] = { unavailable: 'hidden-control' }
            gaps.push({ id: frame.id, label: frame.label, preset, stage: 'step-click', reason: 'hidden-control',
              detail: 'Control is hidden on the base screen at this size' })
            dirty.add(frame.id)
            continue
          }
          let stage = 'goto'
          let isolatedContext = null, allowGets = null, page = sharedPage
          try {
            if (ctxOpts.guard?.synthetic && frame.steps?.length) {
              isolatedContext = await captureContext(browser, origin, { width, height }, 2, ctxOpts)
              page = await isolatedContext.newPage()
            } else {
              await page.setViewportSize({ width, height })
            }
            const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 12000 })
            if (!response?.ok()) throw Error('HTTP ' + (response?.status() ?? 'unavailable'))
            stage = 'body-text'
            await page.waitForFunction(renderedText, undefined, { timeout: 10000 })
            const landed = flowRoute(new URL(page.url()))
            if (landed !== frame.route) {
              stage = 'redirect'
              throw Error(`Redirected to ${landed}`)
            }
            stage = 'step-click'
            if (frame.steps?.length) allowGets = await refuseDestructiveGets(page, origin)
            for (const step of frame.steps) {
              try {
                if (!await clickTrigger(page, step, { timeout: 2000, clickTimeout: 2000 })) throw Error('Control "' + step.label + '" was not found')
              } catch (error) {
                const trigger = await findTrigger(page, step, { includeHidden: true }), opened = new URL(page.url())
                if (preset !== 'desktop' && opened.origin === origin && flowRoute(opened) === frame.route &&
                    trigger && !(await trigger.isVisible().finally(() => trigger.dispose()))) {
                  const variants = (previews[frame.id] ??= {})
                  variants[preset] = { unavailable: 'hidden-control' }
                }
                throw error
              }
            }
            stage = 'verify-state'
            const deadline = Date.now() + 1200
            while (!(await verifyCaptureState(page, frame, origin))) {
              if (Date.now() >= deadline) {
                const actual = flowRoute(new URL(page.url()))
                throw Error(actual !== frame.route ? `Redirected to ${actual}` : 'Mapped state changed at this size')
              }
              await pause(40)
            }
            if (reportVisibility) reportVisibility(await firstStepVisibility(page, firstSteps.get(frame.route).values()).catch(() => null))
            stage = 'capture'
            const prefix = frame.id + '-' + preset
            const fixed = prefix + '.webp'
            const thumbFile = preset === 'desktop' && typeof frame.thumb === 'string' && /^frame-\d+-thumb\.webp$/.test(frame.thumb) ? frame.thumb : undefined
            const sharp = await capture(page, encoder, output, fixed, undefined, thumbFile, preset === 'desktop' ? { positionsId: frame.id } : {})
            const variants = (previews[frame.id] ??= {})
            variants[preset] = { fixed, sharp }
            stage = 'hug'
            const expandedHeight = await growToContents(height, () => page.evaluate(contentOverflow), async nextHeight => {
              await page.setViewportSize({ width, height: nextHeight })
              await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
              return verifyCaptureState(page, frame, origin)
            })
            if (expandedHeight) {
              const hug = prefix + '-hug.webp'
              const hugSharp = await capture(page, encoder, output, hug)
              Object.assign(variants[preset], { hug, hugSharp, height: expandedHeight })
            }
            // Scrolling to off-screen components happens only after both frame pictures are safe.
            if (preset === 'desktop' && photos) {
              const verify = () => verifyCaptureState(page, frame, origin)
              await photos.capture(page, encoder, frame, { width, height }, verify).catch(() => {})
            }
          } catch (error) {
            if (!previews[frame.id]?.[preset]?.fixed || stage === 'hug') {
              gaps.push({
                id: frame.id, label: frame.label, preset, stage,
                reason: previews[frame.id]?.[preset]?.unavailable ?? (stage === 'hug' ? 'hug-capture-failed' : 'capture-failed'),
                detail: error?.message?.split('\n')[0]?.slice(0, 140),
              })
            }
          } finally {
            reportVisibility?.(null)
            await allowGets?.()
            await isolatedContext?.close().catch(() => {})
          }
          if (previews[frame.id]) dirty.add(frame.id)
          if (Date.now() - lastFlush > 400) void flush().catch(() => {})
        }
      } finally {
        await Promise.all([sharedPage.close(), encoder.close()])
      }
    }
    await Promise.all(Array.from({ length: workers }, () => runWorker()))
    const desktop = chosenPresets.find(([name]) => name === 'desktop')
    const recipes = desktop ? frames.filter(frame => isRecipeFrame(frame) && !isScreenshotOnly(frame) && frame.status === 'captured' && /^frame-\d+$/.test(frame.id)) : []
    if (recipes.length) {
      const recipeContext = await captureContext(browser, origin, desktop[1], 1, { ...ctxOpts, allowSameOriginWebSocket: false })
      try {
        gaps.push(...await captureRecipePreviews(recipeContext, origin, recipes, desktop[1], async (page, encoder, frame) => {
          const thumbFile = typeof frame.thumb === 'string' && /^frame-\d+-thumb\.webp$/.test(frame.thumb) ? frame.thumb : undefined
          const fixed = frame.id + '-desktop.webp'
          ;(previews[frame.id] ??= {}).desktop = { fixed, sharp: await capture(page, encoder, output, fixed, undefined, thumbFile, { positionsId: frame.id }) }
          dirty.add(frame.id)
        }))
      } finally { await recipeContext.close().catch(() => {}) }
    }
    for (const id of Object.keys(previews)) dirty.add(id)
    await flush(true)
    if (photos) await photos.publish().catch(error => console.warn('Component photo index unavailable:', error.message))
    console.log('Responsive previews:', Object.values(previews).reduce((count, variants) => count + Object.values(variants).filter(view => view.fixed).length, 0),
      'of', work.length, 'states', gaps.length ? JSON.stringify(gaps) : '')
  } finally { await context.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const output = process.argv[2]
  if (!output) throw Error('Usage: node scripts/flow/capture-previews.mjs MAP_DIRECTORY')
  const map = JSON.parse(await readFile(join(output, 'map.json'), 'utf8'))
  const browser = await launchBrowser()
  try { await capturePreviews(browser, output, map) }
  finally { await browser.close() }
}
