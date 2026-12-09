// Read and change a repo's private config (~/.localhost-inspector/projects/<repo-id>/config.json)
// without hunting for the hashed folder. Every write goes through repo-config validation.
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { privateRepoState, readConfigFile, slots, updatePrivateConfig } from './repo-config.mjs'

const usage = 'Usage: node scripts/flow/config-cli.mjs <repo> show | path | set <setting> <value> | unset <setting>'

// JSON-looking values (objects, arrays, quoted strings) are parsed; anything else stays a plain string.
export function parseValue(text) {
  if (!/^\s*[[{"]/.test(text)) return text
  try { return JSON.parse(text) } catch { throw Error('Could not read the value as JSON: ' + text) }
}

function knownSlot(slot) {
  if (!slots.includes(slot)) throw Error('Unknown setting ' + JSON.stringify(slot) + '. Supported: ' + slots.join(', '))
  return slot
}

export async function configCommand(repo, command, args = []) {
  const root = await realpath(repo)
  const file = join(privateRepoState(root), 'config.json')
  if (command === 'path' && !args.length) return file
  if (command === 'show' && !args.length) return JSON.stringify(await readConfigFile(file), null, 2)
  if (command === 'set' && args.length === 2) {
    const [slot, text] = [knownSlot(args[0]), args[1]]
    const { config } = await updatePrivateConfig(root, current => ({ ...current, [slot]: parseValue(text) }))
    return 'Saved ' + slot + ' in ' + file + '\n' + JSON.stringify(config, null, 2)
  }
  if (command === 'unset' && args.length === 1) {
    const slot = knownSlot(args[0])
    const { config } = await updatePrivateConfig(root, current => {
      delete current[slot]
      return current
    })
    return 'Removed ' + slot + ' from ' + file + '\n' + JSON.stringify(config, null, 2)
  }
  throw Error(usage)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [repo, command, ...args] = process.argv.slice(2)
  try {
    if (!repo || !command) throw Error(usage)
    console.log(await configCommand(repo, command, args))
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
