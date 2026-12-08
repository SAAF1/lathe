import { chromium } from 'playwright'

const missingExecutable = /executable doesn't exist|please run.*playwright install|browser.*not found|ENOENT/i

function isMissingExecutable(error) {
  return error?.code === 'ENOENT' || missingExecutable.test(String(error?.message ?? ''))
}

export async function launchBrowser(overrides = {}, launcher = chromium) {
  const executablePath = process.env.INSPECTOR_BROWSER?.trim()
  if (executablePath) {
    return launcher.launch({ headless: true, executablePath, ...overrides })
  }
  const channel = process.env.INSPECTOR_BROWSER_CHANNEL?.trim()
  if (channel) {
    return launcher.launch({ headless: true, channel, ...overrides })
  }
  try {
    return await launcher.launch({ headless: true, ...overrides })
  } catch (error) {
    if (overrides.executablePath || overrides.channel || !isMissingExecutable(error)) throw error
    return launcher.launch({ headless: true, channel: 'chrome', ...overrides })
  }
}
