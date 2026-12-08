import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { launchBrowser } from './browser-launch.mjs'
import { createPhotoCapture } from './component-photos.mjs'
import { locateTrigger } from './discover.mjs'
import { contentOverflow, framePresets, growToContents } from './frame-view.mjs'
import { flowRoute, observePage } from './page-state.mjs'
import { settleVisuals } from './settle-visuals.mjs'

export async function captureContext(browser, origin, viewport, deviceScaleFactor = 1, options = {}) {
  const { storageState, allowSameOriginWebSocket = false, colorScheme = 'light' } = options
  const context = await browser.newContext({ viewport, deviceScaleFactor, colorScheme, reducedMotion: 'reduce',
    serviceWorkers: 'block', acceptDownloads: false, ...(storageState ? { storageState } : {}) })
  await context.route('**/*', async entry => {
    const request = entry.request()
    const allow = new URL(request.url()).origin === origin && ['GET', 'HEAD'].includes(request.method())
    await (allow ? entry.continue() : entry.abort()).catch(() => {})
  })
  if (!allowSameOriginWebSocket) {
    await context.routeWebSocket('**/*', socket => socket.close())
  } else {
    const wsOrigin = origin.replace(/^http/, 'ws')
    await context.routeWebSocket('**/*', socket => {
      if (new URL(socket.url()).origin !== wsOrigin) socket.close()
      else socket.connectToServer()
    })
  }
  return context
}

export async function verifyCaptureState(page, frame, origin) {
  const url = new URL(page.url())
  if (url.origin !== origin || flowRoute(url) !== frame.route) return false
  const { heading, surfaces } = await page.evaluate(observePage, frame.checkpointVersion >= 2 ? 'page-v2' : 'page')
  return (!frame.heading || frame.heading === heading) && frame.checkpoint.every(check =>
    surfaces.some(surface => surface.role === check.role && surface.label === check.label))
}

export async function encodeThumb(encoder, png, path, maxWidth = 640) {
  const encoded = await encoder.evaluate(async ({ base64, maxWidth }) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + base64
    await image.decode()
    const width = Math.min(maxWidth, image.naturalWidth || maxWidth)
    const height = Math.max(1, Math.round((image.naturalHeight || width) * width / Math.max(1, image.naturalWidth || width)))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(image, 0, 0, width, height)
    return canvas.toDataURL('image/webp', .84).split(',')[1]
  }, { base64: png.toString('base64'), maxWidth })
  await writeFile(path + '.tmp', Buffer.from(encoded, 'base64'))
  await rename(path + '.tmp', path)
}

export async function capture(page, encoder, output, file, overviewWidth, thumbFile) {
  await page.evaluate(settleVisuals)
  const { width, height } = page.viewportSize()
  const sharp = width * height * 4 <= 8_000_000
  const png = await page.screenshot({ animations: 'disabled', scale: sharp ? 'device' : 'css', timeout: 5000 })
  const images = await encoder.evaluate(async ({ base64, width, height, sharp }) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + base64
    await image.decode()
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    const encode = (width, height) => {
      canvas.width = width
      canvas.height = height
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
  if (thumbFile) await encodeThumb(encoder, png, join(output, thumbFile))
  return sharp ? sharpFile : undefined
}

export async function capturePreviews(browser, output, map, contextOptions = {}) {
  const { origin, viewport, frames } = map
  if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin)) throw Error('Expected a localhost map')
  const { presets: wantedPresets, concurrency = 2, ...ctxOpts } = contextOptions
  const allPresets = Object.entries(framePresets(viewport))
  const chosenPresets = wantedPresets?.length
    ? allPresets.filter(([name]) => wantedPresets.includes(name))
    : allPresets
  const context = await captureContext(browser, origin, viewport, 2, ctxOpts)
  const previews = {}
  const gaps = []
  try {
    const photos = chosenPresets.some(([name]) => name === 'desktop') && await createPhotoCapture(output, frames).catch(() => null)
    const work = []
    const isScreenshotOnly = frame => frame.reopenable === false || Boolean(frame.theme && frame.theme !== 'light') || Boolean(frame.edgeState)
    for (const [preset, size] of chosenPresets) {
      for (const frame of frames) {
        if (isScreenshotOnly(frame)) continue
        const url = new URL(frame.route, origin)
        if (/^frame-\d+$/.test(frame.id) && url.origin === origin) work.push({ preset, size, frame, url })
      }
    }
    const workers = Math.max(1, Math.min(concurrency, work.length || 1))
    let next = 0
    async function runWorker() {
      const page = await context.newPage()
      const encoder = await context.newPage()
      try {
        while (next < work.length) {
          const { preset, size: { width, height }, frame, url } = work[next++]
          let stage = 'goto'
          try {
            await page.setViewportSize({ width, height })
            const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 12000 })
            if (!response?.ok()) throw Error('HTTP ' + (response?.status() ?? 'unavailable'))
            stage = 'body-text'
            await page.waitForFunction(() => document.body.innerText.trim(), undefined, { timeout: 10000 })
            const landed = flowRoute(new URL(page.url()))
            if (landed !== frame.route) {
              stage = 'redirect'
              throw Error(`Redirected to ${landed}`)
            }
            stage = 'step-click'
            for (const step of frame.steps) {
              try {
                await locateTrigger(page, step).click({ timeout: 2000 })
              } catch (error) {
                const trigger = locateTrigger(page, step, true)
                const opened = new URL(page.url())
                if (preset !== 'desktop' && opened.origin === origin && flowRoute(opened) === frame.route &&
                    await trigger.count() === 1 && !(await trigger.isVisible())) {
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
            stage = 'capture'
            const prefix = frame.id + '-' + preset
            const fixed = prefix + '.webp'
            const thumbFile = preset === 'desktop' && typeof frame.thumb === 'string' && /^frame-\d+-thumb\.webp$/.test(frame.thumb) ? frame.thumb : undefined
            const sharp = await capture(page, encoder, output, fixed, undefined, thumbFile)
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
          }
        }
      } finally {
        await Promise.all([page.close(), encoder.close()])
      }
    }
    await Promise.all(Array.from({ length: workers }, () => runWorker()))
    const file = join(output, 'previews.json')
    await writeFile(file + '.tmp', JSON.stringify(previews))
    await rename(file + '.tmp', file)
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
