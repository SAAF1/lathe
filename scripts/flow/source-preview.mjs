// Source-backed Variants use the original repository for trust and the draft for execution.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inside } from '../proposal-source.mjs'
import { enclosingProxyRepo, loadRepoConfig } from './repo-config.mjs'

const screenshot = 'Use screenshot review if the app requires a running server.'
const staticExport = 'Expected a static export folder containing a usable index.html. ' + screenshot
const vite = entry => ['vite', 'vite-plus'].includes(entry.bundler)
const info = path => lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })

function buildVite(source, stage, config, stdio, save) {
  const output = join(stage, 'preview')
  const builder = fileURLToPath(new URL('./build-table-preview.mjs', import.meta.url))
  execFileSync(process.execPath, [builder, source, output, ...(config ? [config] : [])], { stdio })
  return save(output, source)
}

async function checkedOutput(app, output) {
  if (await realpath(app) !== app) throw Error('Build app must be a real directory inside the draft.')
  const path = resolve(app, output)
  if (path === app || !inside(app, path) || relative(app, path).split(sep).some(name => ['.git', 'node_modules', '.next'].includes(name)))
    throw Error(staticExport)
  for (let dir = path; dir !== app; dir = dirname(dir)) {
    const item = await info(dir)
    if (item && !item.isDirectory()) throw Error('Build output must be a real directory inside the draft. ' + screenshot)
  }
  return path
}

function runBuild(command, app, draft, temp, stdio) {
  const options = { cwd: app, stdio, env: { ...process.env, INIT_CWD: app, PWD: app, TMPDIR: temp,
    PATH: [join(app, 'node_modules/.bin'), join(draft, 'node_modules/.bin'), process.env.PATH].join(delimiter),
    npm_config_cache: join(temp, 'npm-cache') } }
  // Proposal dependencies can point back into the working repo. On the supported
  // macOS host even bundler caches must stay in the draft or disposable temp dir.
  try {
    if (process.platform === 'darwin') {
      const profile = '(version 1)(allow default)(deny file-write*)(allow file-write* (subpath (param "DRAFT")) (subpath (param "TEMP")) (literal "/dev/null"))'
      execFileSync('/usr/bin/sandbox-exec', ['-D', 'DRAFT=' + draft, '-D', 'TEMP=' + temp, '-p', profile, '/bin/sh', '-c', command], options)
    } else execFileSync('/bin/sh', ['-c', command], options)
  } catch (cause) {
    throw Error('The configured mock build failed in the draft. ' + screenshot, { cause })
  }
}

async function restoreOutput(output, previous) {
  // A failed command may replace a parent with a link. Never follow it.
  if (await realpath(dirname(output)).catch(() => null) === dirname(output)) {
    await rm(output, { recursive: true, force: true })
    if (previous) await rename(previous, output)
  } else if (previous) throw Error('The build moved its output parent. Restore the prior draft output from ' + previous)
}

async function exportStatic(app, draft, build, temp, stdio, lock) {
  const output = await checkedOutput(app, build.output)
  const previous = await info(output) && join(lock, 'previous-output')
  if (previous) await rename(output, previous)
  try {
    runBuild(build.command, app, draft, temp, stdio)
    await checkedOutput(app, build.output)
    const index = join(output, 'index.html')
    if (!(await info(index))?.isFile() || !/<[a-z][\w-]*(?:\s|\/?>)/i.test(await readFile(index, 'utf8')) ||
        (existsSync(join(output, 'BUILD_ID')) && existsSync(join(output, 'server')))) throw Error(staticExport)
    await rename(output, join(lock, 'export'))
  } finally { await restoreOutput(output, previous) }
}

async function buildStatic(record, entry, build, stage, stdio, save, attachment) {
  const app = resolve(record.appRoot, relative(record.sourceRoot, entry.appRoot))
  if (!inside(record.appRoot, app) || await realpath(app) !== app) throw Error('Configured app must be inside the proposal draft.')
  // Acceptance and refresh snapshot the draft. Neither should see generated output.
  const lock = join(dirname(record.appRoot), '.accepting')
  await mkdir(lock)
  const dependencies = join(app, 'node_modules')
  let linked = false
  try {
    if (app !== record.appRoot && !(await info(dependencies)) && existsSync(join(entry.appRoot, 'node_modules'))) {
      await symlink(await realpath(join(entry.appRoot, 'node_modules')), dependencies, 'dir')
      linked = true
    }
    await exportStatic(app, record.appRoot, build, stage, stdio, lock)
    await save(join(lock, 'export'), attachment ?? app)
  } finally {
    if (linked && await realpath(app).catch(() => null) === app && (await info(dependencies))?.isSymbolicLink())
      await unlink(dependencies)
    await rm(join(lock, 'export'), { recursive: true, force: true })
    if (!existsSync(join(lock, 'previous-output'))) await rmdir(lock)
  }
}

export async function withSourcePreview(source, viteConfig, stdio, save, { proposal, build } = {}) {
  source = await realpath(source)
  // For add-flow the source can be either the draft root or a nested app.
  // Only the validated proposal record can point us back to its authority.
  if (!proposal) {
    for (let dir = source; ; dir = dirname(dir)) {
      if (existsSync(join(dir, '.git'))) {
        if (basename(dir) === 'app' && existsSync(join(dirname(dir), 'proposal.json'))) {
          const { readProposal } = await import('../proposal.mjs')
          const saved = readProposal(dirname(dir))
          if (saved.appRoot === dir) proposal = saved
        }
        break
      }
      if (dir === dirname(dir)) break
    }
  }
  const original = proposal ? join(proposal.sourceRoot, relative(proposal.appRoot, source)) : source
  const stage = await realpath(await mkdtemp(join(tmpdir(), 'inspector-flow-build-')))
  try {
    const root = await enclosingProxyRepo(original)
    const { config, entry } = await loadRepoConfig(root, { app: original === root ? undefined : original, build }, { publication: true })
    if (vite(entry)) {
      const app = join(source, relative(original, entry.appRoot))
      return await buildVite(app, stage, viteConfig, stdio, save)
    }
    if (!config.build) throw Error('Non-Vite frozen Variants require an explicit mock-safe build slot { command, output }. ' + screenshot)
    const record = proposal ?? (await import('../proposal.mjs')).createProposal(original, join(stage, 'proposal'))
    await buildStatic(record, entry, config.build, stage, stdio, save, proposal ? undefined : entry.appRoot)
  } finally { await rm(stage, { recursive: true, force: true }) }
}
