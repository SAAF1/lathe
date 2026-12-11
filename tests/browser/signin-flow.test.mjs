import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { project } from '../../scripts/check-modules.mjs'
import { privateRepoState } from '../../scripts/flow/repo-config.mjs'
process.env.INSPECTOR_SKIP_PROMPT_WATCH = '1' // Test servers never join the real voice prompt inbox.

const exec = promisify(execFile)
const script = name => join(project, 'scripts/flow', name)

// A small app whose screens sit behind /login. The fake-data sandbox signs in by
// itself: its sign-in page stores a session cookie and moves on to the app.
async function sandbox(t, { autoSignIn = true } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-signin-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const app = join(root, 'app')
  await mkdir(join(app, '.git'), { recursive: true })
  await writeFile(join(app, 'index.html'), '<h1>App</h1>')
  const env = { ...process.env, INSPECTOR_STATE_DIR: join(root, 'state') }
  const previous = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = env.INSPECTOR_STATE_DIR
  t.after(() => { if (previous === undefined) delete process.env.INSPECTOR_STATE_DIR; else process.env.INSPECTOR_STATE_DIR = previous })
  const nav = '<nav><a href="/">Home</a><a href="/projects">Projects</a><a href="/settings">Settings</a><a href="/reports">Reports</a></nav>'
  const screens = {
    '/': '<h1>Home</h1><p>Welcome back, Sample User.</p>',
    '/projects': '<h1>Projects</h1><p>Three sample projects.</p>',
    '/settings': '<h1>Settings</h1><p>Sample preferences.</p>',
    '/reports': '<h1>Reports</h1><p>Sample quarterly numbers.</p>',
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const signedIn = /(?:^|;\s*)session=sample/.test(request.headers.cookie ?? '')
    response.setHeader('content-type', 'text/html; charset=utf-8')
    if (url.pathname === '/login') {
      const script = autoSignIn ? '<script>setTimeout(() => { document.cookie = "session=sample; path=/"; location.replace("/") }, 250)</script>' : ''
      return response.end('<!doctype html><title>Sign in</title><main><h1>Sign in</h1><p>Use the sample account.</p>' + nav + '</main>' + script)
    }
    if (!screens[url.pathname]) return response.writeHead(404).end('<h1>Not found</h1>')
    if (!signedIn) return response.writeHead(302, { location: '/login?next=' + encodeURIComponent(url.pathname) }).end()
    response.end('<!doctype html><title>Sample</title><main>' + screens[url.pathname] + nav + '</main>')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(done => server.close(done)))
  return { root, app, env, origin: 'http://127.0.0.1:' + server.address().port }
}

const map = (env, ...args) => exec(process.execPath, [script('map.mjs'), ...args, '--pass1-only', '--concurrency', '2'], { env, timeout: 90000 })
const readMap = output => readFile(join(output, 'map.json'), 'utf8').then(JSON.parse)

test('a capture that mostly lands on the sign-in page records a plain-English login-wall warning', { timeout: 120000 }, async t => {
  const { root, app, env, origin } = await sandbox(t, { autoSignIn: false })
  const output = join(root, 'map')
  const { stdout } = await map(env, app, origin, output)
  const result = await readMap(output)
  assert.match(result.healthWarning, /^Most routes \(\d+ of \d+\) landed on \/login — configure fake data and sign-in to map behind the login wall$/)
  assert.match(stdout, /Warning: Most routes .* landed on \/login/)
  assert.deepEqual(result.frames.filter(frame => !frame.steps.length).map(frame => frame.route), ['/login'], 'only the sign-in screen was captured')
})

test('synthetic sign-in saves a private session that capture uses; without the attestation capture refuses', { timeout: 150000 }, async t => {
  const { root, app, env, origin } = await sandbox(t)
  const state = privateRepoState(app)

  // Without --data synthetic, sign-in refuses before opening a browser or saving anything.
  await assert.rejects(exec(process.execPath, [script('open.mjs'), app, '--sign-in', origin + '/login', '--headless'], { env, timeout: 30000 }),
    error => /Sign-in refused/.test(error.stderr))
  assert.equal(await readdir(state).catch(() => null), null)

  const started = Date.now()
  const { stdout } = await exec(process.execPath, [script('open.mjs'), app, '--sign-in', origin + '/login', '--data', 'synthetic', '--headless'], { env, timeout: 60000 })
  assert.ok(Date.now() - started < 30000, 'sign-in settles when the app is reached, not after a fixed wait')
  assert.match(stdout, /Signed in\. Saved the session to .*storage-state\.json/)
  const saved = JSON.parse(await readFile(join(state, 'storage-state.json'), 'utf8'))
  assert.ok(saved.cookies.some(cookie => cookie.name === 'session'), 'the sandbox session cookie was saved')
  assert.deepEqual(JSON.parse(await readFile(join(state, 'config.json'), 'utf8')).signIn, { storageState: 'storage-state.json' })

  // The saved session is private and attested per run: no --data synthetic, no capture, no output.
  const refused = join(root, 'refused')
  await assert.rejects(map(env, app, origin, refused), error => /Signed-in capture refused: the private signIn setting/.test(error.stderr))
  assert.equal(await readdir(refused).catch(() => null), null)

  const output = join(root, 'map')
  await map(env, app, origin, output, '--data', 'synthetic')
  const result = await readMap(output)
  const bases = result.frames.filter(frame => !frame.steps.length).map(frame => frame.route).sort()
  assert.deepEqual(bases, ['/', '/projects', '/reports', '/settings'], 'protected synthetic screens were mapped')
  assert.equal(result.healthWarning, undefined)
  assert.equal(result.gaps.some(gap => /Redirected to/.test(gap.reason)), false)

  // A private sign-in page (bootstrapUrl) settles on reaching the app, without app-specific paths.
  await exec(process.execPath, [script('config-cli.mjs'), app, 'set', 'signIn', JSON.stringify({ bootstrapUrl: origin + '/login' })], { env })
  const bootstrapped = join(root, 'bootstrapped')
  await map(env, app, origin, bootstrapped, '--data', 'synthetic', '--routes', '/projects')
  const booted = await readMap(bootstrapped)
  assert.deepEqual(booted.frames.map(frame => frame.route), ['/projects'])
  assert.ok(booted.coverage.timingsMs.session < 8000, 'bootstrap sign-in finished in ' + booted.coverage.timingsMs.session + 'ms')

  // P1-1: a sign-in page on / that only writes a theme preference without leaving the login form does NOT count as signed in.
  const themeServer = createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end('<!doctype html><main><h1>Sign in</h1><form><input type="password" name="pw"></form></main>' +
      '<script>setTimeout(() => { localStorage.setItem("theme", "dark"); document.cookie = "theme=dark; path=/" }, 150)</script>')
  }).listen(0, '127.0.0.1')
  await once(themeServer, 'listening')
  t.after(() => new Promise(done => themeServer.close(done)))
  const themeOrigin = 'http://127.0.0.1:' + themeServer.address().port
  await assert.rejects(exec(process.execPath, [script('sign-in.mjs'), app, themeOrigin + '/', '--data', 'synthetic', '--headless', '--timeout', '2'], { env, timeout: 30000 }),
    error => /Sign-in did not finish/.test(error.stderr))
})
