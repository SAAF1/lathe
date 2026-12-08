import { parseArgs } from 'node:util'
import { flowPath } from '../../extension/flow-attachment.js'
import { launchBrowser } from './browser-launch.mjs'
import { loopbackUrl, probeCanvas, probeHeaders } from './canvas-probe.mjs'
import { isAuthRoute } from './replay.mjs'

const report = { ok: false, mode: null, url: null, checks: {}, errors: [], screenshot: null }
let browser, page, screenshot, stage = 'arguments', blocked
try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { screenshot: { type: 'string' } } })
  if (positionals.length !== 1) throw Error('Usage: doctor <url> [--screenshot <path>]')
  const url = loopbackUrl(positionals[0])
  report.url = url.href
  screenshot = values.screenshot
  const canvas = url.pathname.startsWith(flowPath)
  report.mode = canvas ? 'canvas' : 'proxy'
  stage = 'http'
  if (canvas) {
    const map = await probeCanvas(url.origin, AbortSignal.timeout(15000)).catch(() => { throw Error('unreachable') })
    if (!map) throw Error('Canvas map unavailable')
    url.host = new URL(map.url).host
    report.url = url.href
    report.checks.map = true
  }
  stage = 'browser'
  browser = await launchBrowser()
  page = await browser.newPage()
  page.setDefaultTimeout(30000)
  if (canvas) {
    await page.route(address => address.origin === url.origin &&
      [flowPath + 'map.json', flowPath + 'proposal-events'].includes(address.pathname),
    route => route.continue({ headers: { ...route.request().headers(), ...probeHeaders } }))
  }
  page.on('pageerror', error => report.errors.push('pageerror: ' + error.message))
  page.on('response', response => {
    if (response.request().resourceType() !== 'document') return
    const frame = response.frame()
    if (frame !== page.mainFrame() && (frame.parentFrame() !== page.mainFrame() || frame.name() !== 'app-preview')) return
    if (response.headers()['x-inspector-proxy-injection'] === 'blocked-by-csp') blocked = 'csp-blocked'
    if (response.status() === 401 || isAuthRoute(new URL(response.url()).pathname)) blocked = 'sign-in-required'
    if (response.status() >= 400) blocked ??= 'HTTP ' + response.status()
  })
  stage = 'http'
  const response = await page.goto(url.href, { waitUntil: 'domcontentloaded' }).catch(() => { throw Error('unreachable') })
  if (blocked || response?.status() !== 200) throw Error(blocked ?? 'HTTP ' + response?.status())
  report.checks.http = 200
  stage = 'ready'
  if (canvas) await page.locator('body[data-workspace-ready]').waitFor()
  else await page.waitForFunction(() => window.phaseAInspectorReady)
  report.checks.ready = true
  const app = canvas ? page.frameLocator('#app-preview') : page
  stage = 'liveContent'
  // Prefer inert text. Light DOM keeps Inspector controls outside the candidate set.
  const text = app.locator(':light(body :is(h1,h2,h3,p,li,span):visible)').first()
  const fallback = app.locator(':light(body :is(main,article,section,img,canvas,button,a,input,[data-inspector-target],div):visible:not([id^="localhost-inspector"]))').first()
  const target = text.or(fallback).first()
  await target.waitFor()
  const route = await app.locator('body').evaluate(body => body.ownerDocument.location.pathname + body.ownerDocument.location.hash)
  if (blocked) throw Error(blocked)
  if (isAuthRoute(route) || await app.locator('input[type=password]:visible').count()) throw Error('sign-in-required')
  const hasContent = await app.locator('body').evaluate(body => Boolean(body.innerText.trim() ||
    body.querySelector('img,svg,canvas,input,video')))
  if (!hasContent) throw Error('Empty app document')
  report.checks.liveContent = true
  stage = 'inspector'
  const host = page.locator('#localhost-inspector')
  if (canvas) await page.locator('#app-preview[data-inspector-document]').waitFor({ state: 'attached' })
  await host.waitFor({ state: 'attached' })
  report.checks.inspector = true
  stage = 'selection'
  await (await text.isVisible() ? text : target).click({ modifiers: ['Meta'] })
  // Read the real closed Inspector shadow root without changing the page's attachShadow behavior.
  const cdp = await page.context().newCDPSession(page)
  const { root } = await cdp.send('DOM.getDocument')
  const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#localhost-inspector' })
  const { node } = await cdp.send('DOM.describeNode', { nodeId, pierce: true })
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: node.shadowRoots[0].backendNodeId })
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId,
    functionDeclaration: 'function() { return this.querySelector("#selected-name:not([hidden])")?.textContent }' })
  if (!result.value) throw Error('Command-click did not select an element')
  report.checks.selection = result.value
} catch (error) {
  report.errors.push(blocked ?? (error.name === 'TimeoutError' ? 'Timed out waiting for ' + stage : error.message))
} finally {
  try {
    if (page && screenshot) {
      await page.screenshot({ path: screenshot })
      report.screenshot = screenshot
    }
  } catch (error) { report.errors.push('Screenshot failed: ' + error.message) }
  try { await browser?.close() } catch (error) { report.errors.push('Browser shutdown failed: ' + error.message) }
}
report.checks.pageErrors = report.errors.filter(error => error.startsWith('pageerror:')).length
report.ok = !report.errors.length
console.log(JSON.stringify(report))
process.exitCode = report.ok ? 0 : 1
