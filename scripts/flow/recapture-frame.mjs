import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { launchBrowser } from './browser-launch.mjs'
import { captureContext, captureGuard } from './capture-context.mjs'
import { collectPagePositions, savePositions } from './capture-positions.mjs'
import { readCheckpointState } from './capture-previews.mjs'
import { mergeJsonFile } from './json-merge.mjs'
import { refuseDestructiveGets } from './map-writes.mjs'
import { waitForTrigger } from './discover.mjs'
import { flowRoute } from './page-state.mjs'
import { replayRecipe } from './recipe-runner.mjs'
import { isRecipeFrame } from './replay-actions.mjs'
import { isAuthRoute, routesEquivalent } from './replay.mjs'
import { settleVisuals } from './settle-visuals.mjs'

let queue = Promise.resolve()

// Output names come from the frame ID, never from rewriting frame.image. New maps
// point frame.image at the 1x desktop WebP; legacy maps keep their PNG current.
export function recaptureFiles(frame) {
  const id = frame?.id
  if (typeof id !== 'string' || !/^frame-\d+$/.test(id)) return null
  const legacyPng = frame.image === id + '.png'
  if (!legacyPng && frame.image !== id + '-desktop.webp') return null
  return {
    png: legacyPng ? frame.image : null,
    fixed: id + '-desktop.webp',
    sharp: id + '-desktop-2x.webp',
    thumb: frame.thumb === id + '-thumb.webp' ? frame.thumb : null,
  }
}

async function applyRecaptureTheme(page, theme) {
  await page.emulateMedia({ colorScheme: theme })
  await page.evaluate(mode => {
    document.documentElement.classList.toggle('dark', mode === 'dark')
    document.documentElement.setAttribute('data-theme', mode)
    document.documentElement.style.colorScheme = mode
  }, theme)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

function routeAllowed(page, frame, origin) {
  const url = new URL(page.url())
  if (url.origin !== origin) return false
  const actual = flowRoute(url)
  if (!isAuthRoute(frame.route) && isAuthRoute(actual)) return false
  return routesEquivalent(actual, frame.route)
}

// `cleanup` collects the destructive-GET refusal installed before the clicks; the caller removes it.
async function replayClicks(page, frame, origin, theme, cleanup) {
  const targetUrl = new URL(frame.route || '/', origin).href
  const response = await page.goto(targetUrl, { waitUntil: 'networkidle', timeout: 15_000 })
  if (response && response.status() >= 400) return false
  if (!routeAllowed(page, frame, origin)) return false
  await applyRecaptureTheme(page, theme)
  if (frame.steps?.length) cleanup.push(await refuseDestructiveGets(page, origin))
  for (const step of frame.steps ?? []) {
    if (!routeAllowed(page, frame, origin)) return false
    const trigger = await waitForTrigger(page, step, { timeout: 3000 })
    if (!trigger) throw Error('Control "' + step.label + '" was not found')
    try {
      if (!routeAllowed(page, frame, origin)) return false
      await trigger.click({ timeout: 3000 })
    } finally { await trigger.dispose().catch(() => {}) }
  }
  return true
}

async function verifyRecaptureState(page, frame, origin, theme) {
  if (!routeAllowed(page, frame, origin)) return false
  const mode = await page.evaluate(() => ({
    dark: document.documentElement.classList.contains('dark'),
    colorScheme: document.documentElement.style.colorScheme,
  }))
  if (theme === 'dark' && (!mode.dark || mode.colorScheme !== 'dark')) return false
  const { heading, surfaces } = await readCheckpointState(page, frame)
  if (frame.heading && frame.heading !== heading) return false
  const checkpoint = frame.checkpoint ?? []
  if (!checkpoint.every(check => surfaces.some(surface => surface.role === check.role && surface.label === check.label))) {
    return false
  }
  if (!frame.steps?.length && !checkpoint.length) {
    const unexpected = surfaces.some(surface => surface.role !== 'tabpanel' && surface.role !== 'selected-tab')
    if (unexpected) return false
  }
  return true
}

async function encodeStagedImages(encoder, png, width, height, sharp, includeThumb) {
  return encoder.evaluate(async ({ base64, width, height, sharp, includeThumb }) => {
    const image = new Image()
    image.src = 'data:image/png;base64,' + base64
    await image.decode()
    const encode = (w, h, quality) => {
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(image, 0, 0, w, h)
      return canvas.toDataURL('image/webp', quality).split(',')[1]
    }
    const thumbW = Math.min(640, image.naturalWidth || 640)
    const thumbH = Math.max(1, Math.round((image.naturalHeight || thumbW) * thumbW / Math.max(1, image.naturalWidth || thumbW)))
    return {
      fixed: encode(width, height, 0.94),
      sharp: sharp ? encode(image.width, image.height, 0.94) : null,
      thumb: includeThumb ? encode(thumbW, thumbH, 0.84) : null,
    }
  }, { base64: png.toString('base64'), width, height, sharp, includeThumb })
}

async function captureNow({ origin, mapRoot, route, frameId, appRoot, data }) {
  const map = JSON.parse(await readFile(join(mapRoot, 'map.json'), 'utf8'))
  const frames = (map.frames ?? []).filter(frame =>
    (frameId && frame.id === frameId) || (!frameId && route && frame.route === route),
  )
  if (!frames.length) return []
  const viewport = map.viewport ?? { width: 1280, height: 800 }
  const guard = await captureGuard(appRoot, origin, data ? { data } : {})
  const browser = await launchBrowser()
  const updated = []
  const updatedPreviews = new Map()
  try {
    const encoderContext = await browser.newContext({ viewport })
    const encoder = await encoderContext.newPage()
    const byTheme = Map.groupBy(frames, frame => (frame.theme === 'dark' ? 'dark' : 'light'))
    for (const [theme, themedFrames] of byTheme) {
      const context = await captureContext(browser, origin, viewport, 2, { colorScheme: theme, guard })
      const page = await context.newPage()
      try {
        for (const frame of themedFrames) {
          const files = recaptureFiles(frame)
          if (!files || (frame.status && frame.status !== 'captured')) continue
          if (frame.kind === 'component-matrix' || frame.edgeState || frame.scenario) continue
          const staged = []
          const cleanup = []
          try {
            if (isRecipeFrame(frame)) await replayRecipe(page, frame, origin)
            else if (!await replayClicks(page, frame, origin, theme, cleanup)) continue
            await applyRecaptureTheme(page, theme)
            const deadline = Date.now() + 1500
            let verified = false
            while (Date.now() < deadline) {
              if (await verifyRecaptureState(page, frame, origin, theme)) { verified = true; break }
              await pause(40)
            }
            if (!verified) continue
            await page.evaluate(settleVisuals)
            const { width, height } = page.viewportSize()
            const sharp = width * height * 4 <= 8_000_000
            const png = await page.screenshot({ type: 'png', animations: 'disabled', scale: sharp ? 'device' : 'css', timeout: 5000 })
            const measured = await collectPagePositions(page)
            const encoded = await encodeStagedImages(encoder, png, width, height, sharp, Boolean(files.thumb))
            const { fixed: fixedFile, sharp: sharpFile } = files
            const writes = [[join(mapRoot, fixedFile), Buffer.from(encoded.fixed, 'base64')]]
            if (files.png) writes.push([join(mapRoot, files.png), png])
            if (encoded.sharp) writes.push([join(mapRoot, sharpFile), Buffer.from(encoded.sharp, 'base64')])
            if (files.thumb && encoded.thumb) writes.push([join(mapRoot, files.thumb), Buffer.from(encoded.thumb, 'base64')])
            // Stage every asset to .tmp first, then publish all together so a partial write never corrupts disk.
            for (const [targetPath, bytes] of writes) {
              const tmp = targetPath + '.tmp'
              staged.push([tmp, targetPath])
              await writeFile(tmp, bytes)
            }
            for (const [tmp, targetPath] of staged) await rename(tmp, targetPath)
            staged.length = 0
            await savePositions(mapRoot, frame.id, { photo: fixedFile, photoBytes: writes[0][1], measured }).catch(() => {})
            updated.push(frame.id)
            updatedPreviews.set(frame.id, { fixed: fixedFile, ...(encoded.sharp ? { sharp: sharpFile } : {}) })
          } catch {
            // Preserve the previous verified screenshot when the state cannot be reproduced or encoded.
          } finally {
            for (const allowGets of cleanup) await allowGets()
            await Promise.all(staged.map(([tmp]) => rm(tmp, { force: true }).catch(() => {})))
          }
        }
      } finally {
        await context.close()
      }
    }
    await encoderContext.close()
    if (updatedPreviews.size) {
      // Same lock as background Pass 2, so neither writer drops the other's entries.
      await mergeJsonFile(join(mapRoot, 'previews.json'), existing => {
        if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return undefined
        for (const [id, desktop] of updatedPreviews) {
          const previous = existing[id] && typeof existing[id] === 'object' ? existing[id] : {}
          const fixedView = previous.desktop && typeof previous.desktop === 'object' ? previous.desktop : {}
          // Only the fixed desktop tiers were recaptured. A previous 2× fixed image
          // or hidden-control status cannot describe the new capture.
          const { sharp: _sharp, unavailable: _unavailable, ...retained } = fixedView
          existing[id] = { ...previous, desktop: { ...retained, ...desktop } }
        }
        return existing
      })
    }
  } finally {
    await browser.close()
  }
  return updated
}

export function recaptureFrame(options) {
  const run = queue.catch(() => {}).then(() => captureNow(options))
  queue = run.catch(() => {})
  return run
}
