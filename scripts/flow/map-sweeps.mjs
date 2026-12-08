// Session bootstrap/attach, theme sweeps (light/dark), and generic API edge-state capture.
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

export async function resolveSessionOptions(browser, start, viewport, { bootstrapUrl, storageStatePath } = {}) {
  if (storageStatePath) {
    const storageState = JSON.parse(await readFile(resolve(storageStatePath), 'utf8'))
    return { storageState, allowSameOriginWebSocket: true }
  }
  if (!bootstrapUrl) return {}
  const bootContext = await browser.newContext({ viewport, reducedMotion: 'reduce', serviceWorkers: 'block' })
  try {
    const bootPage = await bootContext.newPage()
    await bootPage.goto(bootstrapUrl, { waitUntil: 'domcontentloaded', timeout: 15000 })
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      const current = new URL(bootPage.url())
      if (current.origin === start.origin && !current.pathname.startsWith('/pair')) break
      await new Promise(resolve => setTimeout(resolve, 150))
    }
    await bootPage.waitForTimeout(500)
    return { storageState: await bootContext.storageState(), allowSameOriginWebSocket: true }
  } finally {
    await bootContext.close()
  }
}

export async function captureThemeSweeps(page, { base, route, origin, themes = [], capture, audit, connections, scans }) {
  const extras = themes.filter(theme => theme && theme !== 'light')
  if (!extras.length) return
  const prior = await page.evaluate(() => ({
    dark: document.documentElement.classList.contains('dark'),
    dataTheme: document.documentElement.getAttribute('data-theme'),
    colorScheme: document.documentElement.style.colorScheme,
  })).catch(() => ({ dark: false, dataTheme: null, colorScheme: '' }))
  for (const theme of extras) {
    try {
      await page.emulateMedia({ colorScheme: theme === 'dark' ? 'dark' : 'light' })
      await page.evaluate(mode => {
        document.documentElement.classList.toggle('dark', mode === 'dark')
        document.documentElement.setAttribute('data-theme', mode)
        document.documentElement.style.colorScheme = mode
      }, theme)
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const label = `${base.label} (${theme === 'dark' ? 'Dark' : theme})`
      const frame = await capture(page, route, label, [], base.checkpoint, base.heading, { theme })
      connections.push({ from: base.id, to: frame.id, action: theme === 'dark' ? 'Dark theme' : theme, observed: true })
      const scan = await audit(page, frame, origin).catch(() => null)
      if (scan) scans.push({ ...scan, theme })
    } finally {
      await page.emulateMedia({ colorScheme: 'light' }).catch(() => {})
      await page.evaluate(prev => {
        document.documentElement.classList.toggle('dark', prev.dark)
        if (prev.dataTheme === null) document.documentElement.removeAttribute('data-theme')
        else document.documentElement.setAttribute('data-theme', prev.dataTheme)
        document.documentElement.style.colorScheme = prev.colorScheme
      }, prior).catch(() => {})
    }
  }
}

export async function captureEdgeStates(page, { base, route, origin, open, capture, connections }) {
  const baselineText = await page.evaluate(() => document.body.innerText.trim().slice(0, 600)).catch(() => '')
  const modes = [
    { key: 'empty', label: 'Empty state', status: 200, body: '[]' },
    { key: 'error', label: 'Error state', status: 500, body: '{"error":"Simulated server error"}' },
  ]
  for (const mode of modes) {
    let intercepted = 0
    const handler = routeReq => {
      const req = routeReq.request()
      const url = new URL(req.url())
      const isApi = url.origin === origin && req.method() === 'GET' &&
        (/^\/api(?:\/|$)/i.test(url.pathname) || req.resourceType() === 'fetch' || req.resourceType() === 'xhr')
      if (!isApi) return routeReq.fallback().catch(() => {})
      intercepted++
      return routeReq.fulfill({ status: mode.status, contentType: 'application/json', body: mode.body }).catch(() => {})
    }
    await page.route('**/*', handler)
    try {
      await open(page, route)
      await page.waitForTimeout(250)
      if (!intercepted) continue
      const nextText = await page.evaluate(() => document.body.innerText.trim().slice(0, 600)).catch(() => '')
      if (!nextText || nextText === baselineText) continue
      const frame = await capture(page, route, `${base.label} · ${mode.label}`, [], [], base.heading, {
        edgeState: mode.key,
        reopenable: false,
        reopenReason: `Synthetic ${mode.key} preview (screenshot only).`,
      })
      connections.push({ from: base.id, to: frame.id, action: mode.label, observed: true })
    } catch { /* Skip routes that refuse synthetic fault injection. */ }
    finally {
      await page.unroute('**/*', handler)
    }
  }
}
