import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { readSavedSignIn, savedSignInPayload, setCookieHeader } from '../scripts/flow/saved-sign-in.mjs'

const now = Date.UTC(2026, 0, 1)
const later = now / 1000 + 3600
const cookie = (name, extra = {}) => ({ name, value: 'sample-' + name, domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax', ...extra })

test('saved sign-in cookies become host-only Set-Cookie headers for the loopback sign-in host only', () => {
  const state = {
    cookies: [
      cookie('session', { httpOnly: true, secure: true, sameSite: 'Strict', expires: later }),
      cookie('theme', { path: '/app' }),
      cookie('expired', { expires: now / 1000 - 1 }),
      cookie('tracker', { domain: '.ads.example.com' }),
      cookie('other-loopback', { domain: '127.0.0.1' }),
      cookie('loose', { sameSite: 'None' }),
      cookie('split', { value: 'a\r\nSet-Cookie: evil=1' }),
      cookie('semi', { value: 'a; Domain=example.com' }),
      cookie('bad name'),
      cookie('pathless', { path: 'x;Domain=example.com' }),
    ],
    origins: [
      { origin: 'https://ads.example.com', localStorage: [{ name: 'ad', value: 'x' }] },
      { origin: 'http://localhost:3000', localStorage: [{ name: 'profile', value: '{"name":"Sample"}' }, { name: 'bad', value: 7 }] },
    ],
  }
  const { cookies, localStorage } = savedSignInPayload(state, now)
  assert.deepEqual(cookies, [
    'session=sample-session; Path=/; Expires=' + new Date(later * 1000).toUTCString() + '; HttpOnly; Secure; SameSite=Strict',
    'theme=sample-theme; Path=/app; SameSite=Lax',
    // SameSite=None without Secure would be rejected by Chromium, so the Lax default applies.
    'loose=sample-loose; Path=/',
  ])
  assert.ok(cookies.every(header => !/domain=/i.test(header)), 'no Domain attribute: cookies stay host-only')
  assert.deepEqual(localStorage, [{ name: 'profile', value: '{"name":"Sample"}' }], 'only the loopback sign-in origin, only string entries')
  assert.equal(setCookieHeader(cookie('ipv6', { domain: '::1' }), '[::1]', now), 'ipv6=sample-ipv6; Path=/; SameSite=Lax')
  assert.equal(setCookieHeader(cookie('unicode', { value: 'café' }), 'localhost', now), null, 'non-ASCII cookie values are dropped instead of throwing in Node setHeader')
  assert.equal(setCookieHeader(cookie('proto', { sameSite: 'constructor' }), 'localhost', now), 'proto=sample-proto; Path=/', 'prototype keys never become SameSite attributes')
  const multiPort = savedSignInPayload({
    cookies: [],
    origins: [
      { origin: 'http://localhost:9000', localStorage: [{ name: 'env', value: 'wrong' }] },
      { origin: 'http://localhost:5173', localStorage: [{ name: 'env', value: 'right' }] },
    ],
  }, now, { preferredPort: 5173 })
  assert.deepEqual(multiPort.localStorage, [{ name: 'env', value: 'right' }], 'preferredPort picks the matching loopback origin')
  assert.deepEqual(savedSignInPayload({ cookies: [cookie('x', { domain: 'example.com' })] }, now), { cookies: [], localStorage: [] }, 'no loopback host, nothing shared')
})

test('the saved sign-in file is read only from inside the private project folder', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'inspector-saved-sign-in-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const privateDir = join(root, 'private')
  await mkdir(privateDir)
  const state = JSON.stringify({ cookies: [cookie('session')], origins: [] })
  await writeFile(join(privateDir, 'storage-state.json'), state)
  await writeFile(join(root, 'outside.json'), state)
  await symlink(join(root, 'outside.json'), join(privateDir, 'escape.json'))
  await writeFile(join(privateDir, 'broken.json'), '{')
  assert.deepEqual((await readSavedSignIn(join(privateDir, 'storage-state.json'), privateDir, now)).cookies, ['session=sample-session; Path=/; SameSite=Lax'])
  assert.equal(await readSavedSignIn(join(privateDir, 'escape.json'), privateDir, now), null, 'a symlink out of the folder is refused')
  assert.equal(await readSavedSignIn(join(root, 'outside.json'), privateDir, now), null)
  assert.equal(await readSavedSignIn(join(privateDir, 'missing.json'), privateDir, now), null)
  assert.equal(await readSavedSignIn(join(privateDir, 'broken.json'), privateDir, now), null)
  await writeFile(join(privateDir, 'stale.json'), JSON.stringify({ cookies: [cookie('session', { expires: now / 1000 - 5 })] }))
  assert.equal(await readSavedSignIn(join(privateDir, 'stale.json'), privateDir, now), null, 'an all-expired session shares nothing')
})
