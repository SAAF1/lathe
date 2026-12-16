// Background preview capturer for Real Lathe-in-Lathe (npm run workbench).
// Visits every card once through Outer's origin (the nine core states first, so the first
// viewport fills within seconds, then the deep recipes), replaying it with the Canvas's own
// code, saves crisp 1x/2x WebP previews into Outer's canvas, and updates map.json +
// previews.json atomically so Outer's open Canvas streams each thumbnail in place.
import { execFileSync } from 'node:child_process'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { launchBrowser } from '../flow/browser-launch.mjs'
import { capture } from '../flow/capture-previews.mjs'
import { workbenchStates } from './fixtures.mjs'
import { openWorkbenchFrame } from './frame-replay.mjs'

function systemColorScheme() {
  if (process.platform !== 'darwin') return 'light'
  try {
    return execFileSync('defaults', ['read', '-g', 'AppleInterfaceStyle'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().toLowerCase() === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

async function writeJsonAtomic(path, value) {
  await writeFile(path + '.tmp', JSON.stringify(value))
  await rename(path + '.tmp', path)
}

export function innerStateReady(id) {
  const panel = document.querySelector('#localhost-inspector')?.shadowRoot
  const selected = name => panel?.querySelector('#' + name + '-tab')?.getAttribute('aria-selected') === 'true'
  const inspectorOpen = Boolean(document.querySelector('#workspace-sidebar:not([hidden])')?.getClientRects().length)
  const expanded = document.body.hasAttribute('data-expanded')
  const menus = [...document.querySelectorAll('[role="menu"]')].filter(node => node.getClientRects().length)
    .map(node => node.getAttribute('aria-label'))
  const menu = label => expanded && menus.length === 1 && menus[0] === label
  return Boolean({
    live: !expanded && !inspectorOpen,
    canvas: expanded && !menus.length,
    'region-tools': menu('Region tools'),
    'shape-tools': menu('Shape tools'),
    'view-settings': menu('Canvas view settings'),
    inspector: inspectorOpen && selected('design'),
    variables: inspectorOpen && document.body.hasAttribute('data-design-system-sheet'),
    edits: inspectorOpen && selected('edits'),
    feedback: inspectorOpen && selected('feedback'),
  }[id])
}

const coreIds = new Set(workbenchStates.map(([id]) => id))

export async function captureWorkbenchPreviews({ origin, canvas, signal, flowPath }) {
  if (signal?.aborted) return
  const mapPath = join(canvas, 'map.json')
  const previewsPath = join(canvas, 'previews.json')
  const map = JSON.parse(await readFile(mapPath, 'utf8'))
  const previews = JSON.parse(await readFile(previewsPath, 'utf8').catch(() => '{}'))
  const { width, height } = map.viewport ?? { width: 1280, height: 800 }
  const browser = await launchBrowser({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
  const onAbort = () => { void browser.close().catch(() => {}) }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 2,
      colorScheme: systemColorScheme(),
    })
    const encoder = await context.newPage()
    const page = await context.newPage()
    const order = [...map.frames.entries()].sort(([, a], [, b]) => coreIds.has(b.id) - coreIds.has(a.id))
    for (const [index, frame] of order) {
      if (signal?.aborted) break
      try {
        await openWorkbenchFrame(page, origin, frame, { flowPath })
        // The nine core states also prove their whole Inner layout (one menu, the right tab).
        if (coreIds.has(frame.id)) await page.waitForFunction(innerStateReady, frame.id, { timeout: 6000 })
        // Let nested iframes (live dashboard / Design System Sheet) finish painting.
        await pause(450)
        // serve.mjs serves frame-<digits>-desktop.webp with ETag caching.
        const fixed = 'frame-' + (index + 1) + '-desktop.webp'
        const sharp = await capture(page, encoder, canvas, fixed, undefined, undefined, { positionsId: frame.id, includeChrome: true })
        frame.image = fixed
        frame.status = 'captured'
        previews[frame.id] = { desktop: { fixed, ...(sharp ? { sharp } : {}) } }
        await writeJsonAtomic(previewsPath, previews)
        await writeJsonAtomic(mapPath, map)
      } catch { /* Skip one frame without halting the rest of the board. */ }
    }
    if (!signal?.aborted) {
      map.capturing = false
      await writeJsonAtomic(mapPath, map)
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await browser.close().catch(() => {})
  }
}
