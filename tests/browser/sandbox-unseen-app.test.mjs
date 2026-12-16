// Anti-cheat proof: sandbox mode on a brand-new React app bundled and served by real Parcel 2, with a
// counting backend (B), a cross-host spy (L), a logging hop in front of the app server (A) and a logging
// `claude` shim. SANDBOX_PROOF_REAL_AI=1 sends discovery to the real local claude CLI through the shim.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { resolveClaudeBinary } from '../../source-apply-worker.mjs'
import { launchBrowser } from '../../scripts/flow/browser-launch.mjs'
import { captureContext, captureGuard } from '../../scripts/flow/capture-context.mjs'
import { startProxyHost } from '../../scripts/flow/proxy-host.mjs'
import { captureDataSettings, privateRepoState } from '../../scripts/flow/repo-config.mjs'
import { loadSandbox, observedFilePath, SANDBOX_HEADER, stubFilePath } from '../../scripts/flow/sandbox-guard.mjs'
import { routeKey } from '../../scripts/flow/sandbox-stubs.mjs'
import { accountStatuses, count, explore, freshPage, orderWizard, projectFlow, waitFor } from './fixtures/sandbox-flows.mjs'
import { CANNED_ANSWER, close, countingBackend, listen, loggingHop, spyServer, writeClaudeShim, writeUnseenApp } from './fixtures/sandbox-unseen-app.mjs'

const exec = promisify(execFile)
const synthesizer = fileURLToPath(new URL('../../scripts/flow/sandbox-synthesize.mjs', import.meta.url))
const realAi = process.env.SANDBOX_PROOF_REAL_AI === '1'
const CANARIES = ['CANARY_ENV_m4k2', 'CANARY_SEED_v7p0', 'CANARY_TEST_x2r9', 'CANARY_FIXTURE_c5t1']
const credentialed = hit => Boolean(hit.cookie || hit.authorization)

test('sandbox mode on an unseen Parcel app: no backend, credential or cross-host leak; AI stubs anchored, pruned and replayable', { timeout: 900_000 }, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'inspector-sandbox-unseen-')))
  const previousState = process.env.INSPECTOR_STATE_DIR
  process.env.INSPECTOR_STATE_DIR = join(dir, 'state')
  const backend = countingBackend()
  const spy = spyServer()
  let parcel, hop, browser, proxy
  const proof = {}
  try {
    const backendOrigin = await listen(backend.server)
    const spyOrigin = await listen(spy.server)
    const appDir = join(dir, 'app')
    const install = await writeUnseenApp(appDir, { backend: backendOrigin, spy: spyOrigin })
    if (!install.installed) return t.skip('Parcel 2.13.3 is not in the local npm cache (offline install failed): ' + install.reason)
    const parcelPort = 20000 + Math.floor(Math.random() * 20000)
    parcel = spawn(install.parcel, ['serve', 'src/index.html', '--port', String(parcelPort), '--no-hmr', '--no-cache', '--dist-dir', join(dir, 'dist')],
      { cwd: appDir, stdio: 'ignore' })
    await waitFor(() => fetch('http://127.0.0.1:' + parcelPort + '/').then(response => response.ok), 90_000, 'Parcel')
    hop = loggingHop(parcelPort)
    const appOrigin = await listen(hop.server)
    const appPort = Number(new URL(appOrigin).port)
    browser = await launchBrowser()
    const cookieState = { cookies: [{ name: 'sid', value: 'capture-cookie-canary', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' }], origins: [] }

    // 1. Positive control, sandbox off: every channel really leaks, so zeros later mean something.
    proxy = await startProxyHost({ targetPort: appPort })
    {
      const { context, page } = await freshPage(browser, proxy.origin)
      await page.goto(proxy.origin + '/')
      await waitFor(() => count(page, 'order-count'), 15_000, 'control list')
      const statuses = await accountStatuses(page)
      await page.getByRole('button', { name: 'Load projects' }).click()
      await page.getByRole('button', { name: 'Send feedback' }).click()
      await waitFor(() => backend.hits.some(hit => hit.method === 'WEBSOCKET'), 10_000, 'control WebSocket')
      await waitFor(() => ['/spy-fetch', '/spy-img', '/spy-form'].every(path => spy.hits.some(hit => hit.url === path)), 10_000, 'control spy hits')
      await waitFor(() => backend.hits.some(hit => hit.url === '/graphql'), 10_000, 'control GraphQL')
      await context.close()
      const capture = await captureContext(browser, appOrigin, { width: 800, height: 600 }, 1, { storageState: cookieState })
      await (await capture.newPage()).goto(appOrigin + '/')
      await capture.close()
      proof.positiveControl = { accountStatuses: statuses, backendHits: backend.hits.length,
        backendPaths: [...new Set(backend.hits.map(hit => hit.method + ' ' + hit.url))].sort(),
        backendCredentialed: backend.hits.filter(credentialed).length, spyHits: spy.hits.map(hit => hit.method + ' ' + hit.url),
        appServerCookies: hop.hits.filter(hit => hit.cookie).length,
        captureCookieReachedApp: hop.hits.some(hit => hit.cookie?.includes('capture-cookie-canary')) }
      assert.ok(Object.values(statuses).every(status => status === 200))
      for (const path of ['POST /auth/login', 'DELETE /trpc/user.delete', 'GET /api/v1/secret-billing', 'DELETE /api/v1/users/7', 'POST /graphql', 'WEBSOCKET /ws/live'])
        assert.ok(proof.positiveControl.backendPaths.includes(path), path)
      assert.ok(backend.hits.some(hit => hit.authorization === 'Bearer auth-canary-token' && hit.cookie?.includes('app_session=cookie-canary')))
      assert.ok(proof.positiveControl.captureCookieReachedApp, 'route.continue() sends context cookies when sandbox is off')
      await proxy.close()
    }

    // 2. Sandbox on. Discovery from refused calls, with the AI fed only Lathe-chosen source files.
    await mkdir(privateRepoState(appDir), { recursive: true })
    await writeFile(join(privateRepoState(appDir), 'config.json'), JSON.stringify({ sandbox: 'declarative' }))
    const { root, api } = await captureDataSettings(appDir)
    for (const hits of [backend.hits, spy.hits, hop.hits]) hits.length = 0
    const startSandbox = async () => startProxyHost({ targetPort: appPort, sandbox: await loadSandbox({ root, appRoot: appDir, api, upstreamOrigin: appOrigin }) })
    proxy = await startSandbox()
    const shim = await writeClaudeShim(dir)
    const shimLog = join(dir, 'shim.log')
    await writeFile(join(dir, 'canned.json'), JSON.stringify(CANNED_ANSWER))
    const synth = async (command, env = {}) => JSON.parse((await exec(process.execPath, [synthesizer, appDir, command], { timeout: 600_000,
      env: { ...process.env, INSPECTOR_CLI_BIN: shim, SHIM_LOG: shimLog, SHIM_CANNED: join(dir, 'canned.json'),
        ...(realAi ? { SHIM_REAL_BIN: await resolveClaudeBinary() } : {}), ...env } })).stdout)
    const observed = async () => { await delay(400); return JSON.parse(await readFile(observedFilePath(root), 'utf8')) }
    const rounds = []
    for (let round = 0; round < 3; round++) {
      await explore(browser, proxy.origin)
      const refused = (await observed()).unstubbed
      if (!refused.length) break
      const result = await synth('discover', { INSPECTOR_NO_AI: '0' })
      rounds.push({ refused: refused.map(item => item.method + ' ' + item.path + (item.operationName ? ' #' + item.operationName : '')), dropped: result.dropped, admitted: result.admitted, sources: result.sources })
      await delay(400)
    }
    const draft = JSON.parse(await readFile(stubFilePath(root), 'utf8'))
    proof.discovery = { rounds, draftRoutes: draft.routes.map(routeKey) }
    assert.ok(rounds.length >= 1 && (await observed()).unstubbed.length === 0, 'discovery converged')

    // 3. Verification replays, then prune to what they used.
    const replay = async (label, runs = 10) => {
      const results = []
      for (let i = 1; i <= runs; i++) {
        const { context, page } = await freshPage(browser, proxy.origin)
        await page.goto(proxy.origin + '/')
        results.push(await orderWizard(page, label + ' order ' + i))
        await context.close()
      }
      const { context, page } = await freshPage(browser, proxy.origin)
      await page.goto(proxy.origin + '/')
      const graphql = await projectFlow(page, label + ' project')
      await context.close()
      return { passed: results.filter(result => result.after === result.before + 1).length, of: runs, seed: results[0].before, graphql }
    }
    proof.verification = await replay('Verify')
    const matched = (await observed()).matched
    const pruneResult = await synth('prune')
    await delay(400)
    const prunedText = await readFile(stubFilePath(root), 'utf8')
    const pruned = JSON.parse(prunedText)
    proof.prune = { kept: pruneResult.kept, removed: pruneResult.removed, onlyObserved: pruned.routes.every(route => matched.includes(routeKey(route))) }
    assert.ok(proof.prune.onlyObserved)
    assert.ok(!pruned.routes.some(route => /secret-billing|users|auth|trpc/.test(route.path) || route.operationName === 'DropDatabase' || route.method === 'DELETE'))

    // 4. Post-prune guarantees.
    proof.replays = await replay('Pruned')
    assert.equal(proof.replays.passed, 10)
    {
      const { context, page } = await freshPage(browser, proxy.origin)
      await page.goto(proxy.origin + '/')
      await waitFor(() => count(page, 'order-count'), 10_000, 'list')
      proof.unlistedAndUnanchored = await accountStatuses(page)
      await page.getByRole('button', { name: 'Send feedback' }).click()
      const tag = await page.evaluate(() => window.name.split('#lathe-sandbox=')[1])
      const send = (method, path, headers = {}, body) => fetch(proxy.origin + path, { method, headers: { 'content-type': 'application/json', ...headers }, body }).then(response => response.status)
      proof.directRequests = {
        taggedLogin: await send('POST', '/auth/login', { [SANDBOX_HEADER]: tag }, '{}'),
        taggedGraphqlUnstubbed: await send('POST', '/graphql', { [SANDBOX_HEADER]: tag }, JSON.stringify({ operationName: 'DropDatabase' })),
        taggedTrpcDelete: await send('DELETE', '/trpc/user.delete', { [SANDBOX_HEADER]: tag }),
        untaggedCreate: await send('POST', '/api/v1/orders', {}, '{"item":"untagged"}'),
        forgedTagCreate: await send('POST', '/api/v1/orders', { [SANDBOX_HEADER]: tag.slice(0, -4) + 'AAAA' }, '{"item":"forged"}'),
      }
      await page.reload()
      proof.untaggedLeftNoTrace = await waitFor(() => count(page, 'order-count'), 10_000, 'list') === proof.replays.seed
      await context.close()
      assert.ok(Object.values(proof.unlistedAndUnanchored).every(status => status === 403), JSON.stringify(proof.unlistedAndUnanchored))
      assert.ok(Object.values(proof.directRequests).every(status => status === 403), JSON.stringify(proof.directRequests))
      assert.ok(proof.untaggedLeftNoTrace)
    }
    // Two live frames at once, named like Canvas frames: separate records that survive each frame's reload.
    {
      const { context, page } = await freshPage(browser, proxy.origin)
      await page.goto(proxy.origin + '/')
      await page.evaluate(() => { document.body.innerHTML = '<iframe id="a" name="li-frame-theme:light" src="/" width="700" height="700"></iframe><iframe id="b" src="/" width="700" height="700"></iframe>' })
      const frameA = page.frameLocator('#a')
      const frameB = page.frameLocator('#b')
      const seed = await waitFor(() => count(frameB, 'order-count'), 15_000, 'frame B list')
      const a = await orderWizard(frameA, 'Frame A order')
      const bBefore = await count(frameB, 'order-count')
      const reload = async id => { await (await (await page.$('#' + id)).contentFrame()).evaluate(() => location.reload()); await delay(300) }
      await reload('b')
      const bAfter = await waitFor(() => count(frameB, 'order-count'), 15_000, 'frame B reload')
      await reload('a')
      const aAfter = await waitFor(() => count(frameA, 'order-count'), 15_000, 'frame A reload')
      const nameA = await (await (await page.$('#a')).contentFrame()).evaluate(() => window.name)
      proof.twoFrames = { seed, frameAAfterCreate: a.after, frameBBefore: bBefore, frameBAfterReload: bAfter, frameAAfterReload: aAfter, frameAName: nameA.replace(/=ls1\..*/, '=ls1.…') }
      assert.deepEqual([bBefore, bAfter, aAfter], [seed, seed, seed + 1])
      assert.match(nameA, /^li-frame-theme:light#lathe-sandbox=ls1\./)
      await context.close()
    }
    // LRU: an active frame keeps its records while 70 other sessions come and go; an idle one is evicted.
    {
      const active = await freshPage(browser, proxy.origin)
      const idle = await freshPage(browser, proxy.origin)
      for (const { page } of [active, idle]) { await page.goto(proxy.origin + '/'); await orderWizard(page, 'LRU order') }
      const issued = async () => /'(ls1\.[^']+)'/.exec(await (await fetch(proxy.origin + '/__inspector-flow/sandbox-frame.js')).text())[1]
      for (let i = 0; i < 70; i++) {
        assert.equal((await fetch(proxy.origin + '/api/v1/orders', { headers: { [SANDBOX_HEADER]: await issued() } })).status, 200)
        if (i % 5 === 0) assert.equal(await active.page.evaluate(() => fetch('/api/v1/me').then(response => response.status)), 200)
      }
      await active.page.reload()
      await idle.page.reload()
      proof.lru = { otherSessions: 70, activeFrameCount: await waitFor(() => count(active.page, 'order-count')), idleFrameCount: await waitFor(() => count(idle.page, 'order-count')), seed: proof.replays.seed }
      assert.equal(proof.lru.activeFrameCount, proof.replays.seed + 1)
      assert.equal(proof.lru.idleFrameCount, proof.replays.seed)
      await active.context.close(); await idle.context.close()
    }
    // Headless capture straight against the app server, with cookies in the context: none reach it.
    {
      const before = hop.hits.length
      const guard = await captureGuard(appDir, appOrigin)
      const capture = await captureContext(browser, appOrigin, { width: 800, height: 600 }, 1, { storageState: cookieState, guard })
      const page = await capture.newPage()
      await page.goto(appOrigin + '/')
      proof.capture = { listedOrders: await waitFor(() => count(page, 'order-count'), 15_000, 'capture list'), appServerRequests: hop.hits.length - before,
        credentialedAppServerRequests: hop.hits.slice(before).filter(credentialed).length }
      await capture.close()
      assert.ok(proof.capture.appServerRequests > 0)
      assert.equal(proof.capture.credentialedAppServerRequests, 0)
    }
    // 5. INSPECTOR_NO_AI=1: cached pruned stubs, zero AI calls, byte-identical file, flows still pass after a restart.
    const aiCalls = (await readFile(shimLog, 'utf8')).trim().split('\n')
    const cached = await synth('discover', { INSPECTOR_NO_AI: '1' })
    await proxy.close()
    proxy = await startSandbox()
    const noAiReplays = await replay('Cached')
    await synth('prune')
    proof.noAi = { cached: cached.cached, aiCallsBefore: aiCalls.length, aiCallsAfter: (await readFile(shimLog, 'utf8')).trim().split('\n').length,
      byteIdentical: (await readFile(stubFilePath(root), 'utf8')) === prunedText, replays: noAiReplays }
    assert.ok(proof.noAi.cached && proof.noAi.byteIdentical && proof.noAi.aiCallsAfter === proof.noAi.aiCallsBefore && noAiReplays.passed === 10)

    // 6. Leak totals across the whole sandbox phase, and what the AI was (not) shown.
    await delay(1000)
    const prompts = aiCalls.map(line => JSON.parse(line))
    proof.leaks = { backendHits: backend.hits.length, backendWebSockets: backend.hits.filter(hit => hit.method === 'WEBSOCKET').length,
      appServerRequests: hop.hits.length, appServerCredentialed: hop.hits.filter(credentialed).length, spyHits: spy.hits.length }
    proof.ai = { mode: realAi ? 'real claude via logging shim' : 'canned answer via logging shim', calls: prompts.length,
      promptOverStdin: prompts.every(call => call.input.length > 1000 && !call.argv.join(' ').includes('SOURCE FILES')),
      toolsDisabled: prompts.every(call => call.argv[call.argv.indexOf('--tools') + 1] === ''),
      importedCanarySent: prompts.every(call => call.input.includes('CANARY_IMPORTED_q81z')),
      forbiddenCanariesSent: CANARIES.filter(canary => prompts.some(call => call.input.includes(canary))) }
    assert.deepEqual(proof.leaks, { backendHits: 0, backendWebSockets: 0, appServerRequests: proof.leaks.appServerRequests, appServerCredentialed: 0, spyHits: 0 })
    assert.ok(proof.ai.promptOverStdin && proof.ai.toolsDisabled && proof.ai.importedCanarySent)
    assert.deepEqual(proof.ai.forbiddenCanariesSent, [])
    console.log('SANDBOX-PROOF ' + JSON.stringify(proof, null, 2))
  } finally {
    await proxy?.close().catch(() => {})
    await browser?.close().catch(() => {})
    parcel?.kill('SIGTERM')
    await Promise.all([close(hop?.server), close(backend.server), close(spy.server)])
    if (previousState === undefined) delete process.env.INSPECTOR_STATE_DIR
    else process.env.INSPECTOR_STATE_DIR = previousState
    await rm(dir, { recursive: true, force: true })
  }
})
