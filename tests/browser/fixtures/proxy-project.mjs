import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export async function freePort() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise(done => socket.close(done))
  return port
}

export async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-universal-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state'), INSPECTOR_CANVAS_HOME: join(root, 'links'), INSPECTOR_NO_AI: '1' }
  const upstream = await freePort(), port = await freePort()
  const origin = 'http://localhost:' + port
  const target = 'http://127.0.0.1:' + upstream
  async function create(name, { appFile = './proxy-app.mjs' } = {}) {
    const repo = join(root, name)
    const app = join(repo, 'client')
    await mkdir(join(app, 'src'), { recursive: true })
    await copyFile(new URL(appFile, import.meta.url), join(app, 'app.mjs'))
    await writeFile(join(app, 'index.html'), '')
    await mkdir(join(app, 'src/components/ui'), { recursive: true })
    await writeFile(join(app, 'src/components/ui/button.tsx'), 'export const Button = props => <button {...props} />')
    await writeFile(join(app, 'src/Home.tsx'), "import { Button } from './components/ui/button'; export const Home = () => <Button />")
    await writeFile(join(app, 'src/routes.jsx'), ['/', '/protected', '/checkout', '/logout']
      .map(path => '<Route path="' + path + '"/>').join('\n'))
    await writeFile(join(repo, 'inspector.config.json'), JSON.stringify({ app: 'client', start: 'node app.mjs', upstream, url: origin }))
    return { repo, app }
  }
  async function open(repo, flags) {
    const proc = spawn('npm', ['run', '--silent', 'open', '--', repo, ...flags], { env, detached: true })
    const closed = once(proc, 'close')
    let stderr = ''
    proc.stderr.on('data', chunk => { stderr += chunk })
    const stop = async () => {
      if (proc.exitCode === null && proc.signalCode === null) process.kill(-proc.pid, 'SIGTERM')
      await closed
    }
    t.after(stop)
    const lines = createInterface({ input: proc.stdout })
    const [line] = await Promise.race([once(lines, 'line'), closed.then(() => { throw Error(stderr) })])
    return { ready: JSON.parse(line), stop }
  }
  return { root, origin, target, env, create, open }
}
