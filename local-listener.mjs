import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
async function lsof(args) {
  try {
    return (await exec('/usr/sbin/lsof', args, { timeout: 1500 })).stdout
  } catch (error) {
    if (error.code === 'ENOENT') throw Error('Verifying the local server requires macOS and /usr/sbin/lsof')
    if (error.code === 1 && !error.stdout && !error.stderr) return ''
    throw Error('Could not inspect the local server with /usr/sbin/lsof')
  }
}

export async function listenerPids(port) {
  const output = await lsof(['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-t'])
  return [...new Set(output.trim().split(/\s+/).filter(Boolean))]
}

export async function singleListener(port) {
  const pids = await listenerPids(port)
  if (!pids.length) throw Error('No verified development server on this port')
  if (pids.length !== 1 || !/^\d+$/.test(pids[0])) throw Error('Multiple or unknown listeners')
  const proc = await lsof(['-a', '-p', pids[0], '-d', 'cwd', '-Fn'])
  const path = proc.split('\n').find(line => line.startsWith('n'))?.slice(1)
  if (!path) throw Error('Could not verify the listening process working directory')
  return { pid: pids[0], cwd: await realpath(path) }
}
