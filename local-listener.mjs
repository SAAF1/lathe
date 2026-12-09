import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const lsofBin = ['/usr/sbin/lsof', '/usr/bin/lsof'].find(existsSync) ?? null
const ssBin = ['/usr/sbin/ss', '/usr/bin/ss', '/bin/ss'].find(existsSync) ?? null

async function lsof(args) {
  if (!lsofBin) throw Error('Verifying the local server requires lsof or Linux ss')
  try {
    return (await exec(lsofBin, ['-w', ...args], { timeout: 1500 })).stdout
  } catch (error) {
    if (error.code === 'ENOENT') throw Error('Verifying the local server requires lsof or Linux ss')
    if (error.code === 1 && !error.stdout && !error.stderr) return ''
    throw Error('Could not inspect the local server with ' + lsofBin)
  }
}

async function linuxListenerPids(port) {
  if (!ssBin) throw Error('Verifying the local server requires lsof or ss')
  const { stdout } = await exec(ssBin, ['-H', '-ltnp'], { timeout: 1500 })
  const suffix = ':' + String(port)
  const pids = new Set()
  for (const line of stdout.split('\n')) {
    const local = line.trim().split(/\s+/)[3]
    if (!local || !local.endsWith(suffix)) continue
    for (const match of line.matchAll(/pid=(\d+)/g)) pids.add(match[1])
  }
  return [...pids]
}

export async function listenerPids(port) {
  if (lsofBin) {
    const output = await lsof(['-nP', '-iTCP:' + port, '-sTCP:LISTEN', '-t'])
    return [...new Set(output.trim().split(/\s+/).filter(Boolean))]
  }
  if (process.platform === 'linux') return linuxListenerPids(port)
  throw Error('Verifying the local server requires macOS /usr/sbin/lsof or Linux ss')
}

export async function singleListener(port) {
  const pids = await listenerPids(port)
  if (!pids.length) throw Error('No verified development server on this port')
  if (pids.length !== 1 || !/^\d+$/.test(pids[0])) throw Error('Multiple or unknown listeners')
  if (process.platform === 'linux') {
    try { return { pid: pids[0], cwd: await realpath('/proc/' + pids[0] + '/cwd') } } catch {
      throw Error('Could not verify the listening process working directory')
    }
  }
  const proc = await lsof(['-a', '-p', pids[0], '-d', 'cwd', '-Fn'])
  const path = proc.split('\n').find(line => line.startsWith('n'))?.slice(1)
  if (!path) throw Error('Could not verify the listening process working directory')
  return { pid: pids[0], cwd: await realpath(path) }
}
