import assert from 'node:assert/strict'
import test from 'node:test'
import { launchBrowser } from '../scripts/flow/browser-launch.mjs'

async function withEnv(vars, fn) {
  const prev = {}
  for (const [key, value] of Object.entries(vars)) {
    prev[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('launchBrowser prefers INSPECTOR_BROWSER over INSPECTOR_BROWSER_CHANNEL and default launch', async () => {
  const calls = []
  const launcher = {
    async launch(options) {
      calls.push(options)
      return { tag: 'browser', options }
    },
  }
  await withEnv({ INSPECTOR_BROWSER: '/custom/chrome', INSPECTOR_BROWSER_CHANNEL: 'msedge' }, async () => {
    const browser = await launchBrowser({ args: ['--no-sandbox'] }, launcher)
    assert.equal(browser.tag, 'browser')
  })
  assert.deepEqual(calls, [{ headless: true, executablePath: '/custom/chrome', args: ['--no-sandbox'] }])
})

test('launchBrowser uses INSPECTOR_BROWSER_CHANNEL when INSPECTOR_BROWSER is unset', async () => {
  const calls = []
  const launcher = {
    async launch(options) {
      calls.push(options)
      return { tag: 'channel-browser' }
    },
  }
  await withEnv({ INSPECTOR_BROWSER: '', INSPECTOR_BROWSER_CHANNEL: 'chrome-beta' }, async () => {
    const browser = await launchBrowser({}, launcher)
    assert.equal(browser.tag, 'channel-browser')
  })
  assert.deepEqual(calls, [{ headless: true, channel: 'chrome-beta' }])
})

test('launchBrowser falls back to channel: chrome when bundled Chromium executable is missing', async () => {
  const calls = []
  const launcher = {
    async launch(options) {
      calls.push(options)
      if (!options.channel) {
        throw Error("browserType.launch: Executable doesn't exist at /Users/test/chrome-headless-shell\nPlease run npx playwright install")
      }
      return { tag: 'system-chrome' }
    },
  }
  await withEnv({ INSPECTOR_BROWSER: undefined, INSPECTOR_BROWSER_CHANNEL: undefined }, async () => {
    const browser = await launchBrowser({ headless: true }, launcher)
    assert.equal(browser.tag, 'system-chrome')
  })
  assert.deepEqual(calls, [
    { headless: true },
    { headless: true, channel: 'chrome' },
  ])
})

test('launchBrowser does not mask unrelated launch errors', async () => {
  const calls = []
  const launcher = {
    async launch(options) {
      calls.push(options)
      throw Error('Permission denied starting browser process')
    },
  }
  await withEnv({ INSPECTOR_BROWSER: undefined, INSPECTOR_BROWSER_CHANNEL: undefined }, async () => {
    await assert.rejects(launchBrowser({}, launcher), /Permission denied/)
  })
  assert.equal(calls.length, 1)
})
