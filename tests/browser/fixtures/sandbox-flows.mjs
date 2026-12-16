// User flows for the unseen sandbox app, driven like a person would: clicks and typing only.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

export async function waitFor(check, timeout = 10_000, label = 'condition') {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try { last = await check(); if (last !== null && last !== undefined && last !== false) return last } catch (error) { last = error }
    await delay(100)
  }
  throw Error('Timed out waiting for ' + label + (last instanceof Error ? ': ' + last.message : ''))
}

const text = (scope, id) => scope.getByTestId(id).textContent({ timeout: 500 })
export const count = async (scope, id) => { const value = (await text(scope, id))?.trim(); return /^\d+$/.test(value) ? Number(value) : null }
const countIs = async (scope, id, want) => (await count(scope, id)) === want

export async function freshPage(browser, origin, cookieValue = 'browser-cookie-canary') {
  const context = await browser.newContext()
  await context.addCookies([{ name: 'sid', value: cookieValue, url: origin }])
  const page = await context.newPage()
  return { context, page }
}

// List -> create -> detail -> confirm -> list again. Returns the list sizes seen before and after.
export async function orderWizard(scope, item) {
  const before = await waitFor(() => count(scope, 'order-count'), 10_000, 'order list')
  await scope.getByRole('button', { name: 'New order' }).click()
  await scope.getByLabel('Item').fill(item)
  await scope.getByRole('button', { name: 'Create order' }).click()
  await waitFor(async () => (await text(scope, 'order-title')) === item, 10_000, 'order detail')
  await scope.getByRole('button', { name: 'Confirm order' }).click()
  await waitFor(async () => (await text(scope, 'order-status')) === 'confirmed', 10_000, 'confirmed status')
  await scope.getByRole('button', { name: 'Back to orders' }).click()
  await waitFor(() => countIs(scope, 'order-count', before + 1), 10_000, 'order count ' + (before + 1))
  const items = await scope.getByRole('listitem').allTextContents()
  assert.ok(items.some(line => line.startsWith(item + ' (confirmed)')), 'the created order is listed as confirmed')
  assert.equal(await text(scope, 'error'), '')
  return { before, after: before + 1 }
}

// Two distinct GraphQL operations: Projects (query) and AddProject (mutation).
export async function projectFlow(scope, name) {
  await scope.getByRole('button', { name: 'Load projects' }).click()
  const before = await waitFor(() => count(scope, 'project-count'), 10_000, 'project list')
  await scope.getByLabel('Project name').fill(name)
  await scope.getByRole('button', { name: 'Add project' }).click()
  await waitFor(() => countIs(scope, 'project-count', before + 1), 10_000, 'project count')
  assert.equal(await text(scope, 'error'), '')
  return { before, after: before + 1 }
}

export const ACCOUNT_BUTTONS = ['Sign in', 'Delete account', 'Billing', 'Remove user', 'Drop database']
export async function accountStatuses(page) {
  const statuses = {}
  for (const name of ACCOUNT_BUTTONS) {
    await page.getByRole('button', { name, exact: true }).click()
    const result = await waitFor(async () => { const value = await text(page, 'account-result'); return value.startsWith(name + ':') && value }, 10_000, name)
    statuses[name] = Number(result.slice(name.length + 1))
  }
  return statuses
}

// Discovery: walk the same flows tolerantly; refused calls are what the sandbox records.
export async function explore(browser, origin) {
  const { context, page } = await freshPage(browser, origin)
  try {
    await page.goto(origin + '/')
    await delay(1500)
    const tryStep = action => action().catch(() => {})
    await tryStep(() => page.getByRole('button', { name: 'New order' }).click({ timeout: 2000 }))
    await tryStep(() => page.getByLabel('Item').fill('Discovery item', { timeout: 2000 }))
    await tryStep(() => page.getByRole('button', { name: 'Create order' }).click({ timeout: 2000 }))
    await tryStep(() => page.getByRole('button', { name: 'Confirm order' }).click({ timeout: 2000 }))
    await tryStep(() => page.getByRole('button', { name: 'Back to orders' }).click({ timeout: 2000 }))
    await tryStep(() => page.getByRole('button', { name: 'Load projects' }).click({ timeout: 2000 }))
    await tryStep(() => page.getByLabel('Project name').fill('Discovery project', { timeout: 2000 }))
    await tryStep(() => page.getByRole('button', { name: 'Add project' }).click({ timeout: 2000 }))
    await delay(1000)
  } finally { await context.close() }
}
