import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as pause } from 'node:timers/promises'
import { frameKey, stableFrameId } from '../scripts/flow/frame-id.mjs'
import { createCaptureRegistry, createProbeGate, routeRank } from '../scripts/flow/map-probe.mjs'

test('single-control frame keys are unchanged; a repeated-control representative adds nth', () => {
  const step = { role: 'button', label: 'Open menu', inMain: true, popup: true }
  // The pre-nth key format, written out, so a change to it fails here.
  assert.equal(frameKey({ route: '/tasks', steps: [step] }), JSON.stringify(['default', '/tasks', [['button', 'Open menu']], 'light', 'live']))
  const representative = frameKey({ route: '/tasks', steps: [{ ...step, nth: 0 }] })
  assert.equal(representative, JSON.stringify(['default', '/tasks', [['button', 'Open menu', 0]], 'light', 'live']))
  assert.notEqual(stableFrameId(representative), stableFrameId(frameKey({ route: '/tasks', steps: [step] })))
})

test('shared screens go to the best-ranked route in either arrival order, and later batches cannot take them', () => {
  const rank = routeRank('/home')
  assert.deepEqual(['/zeta', '/alpha', '/home', '/beta'].sort(rank), ['/home', '/alpha', '/beta', '/zeta'])
  for (const arrivals of [['/zeta', '/beta', '/alpha'], ['/alpha', '/zeta', '/beta']]) {
    const screens = createCaptureRegistry(rank)
    for (const route of arrivals) {
      if (!screens.claim('Account', route)) screens.settle('Account', { route })
    }
    const owner = screens.claim('Account', '/zeta')
    assert.equal(owner.route, '/alpha')
    assert.deepEqual(owner.alsoOn, ['/beta', '/zeta'])
    assert.deepEqual(owner.frame.alsoOn, ['/beta', '/zeta'])
    const dropped = screens.displaced().map(item => item.frame.route).sort()
    assert.deepEqual(dropped, arrivals[0] === '/alpha' ? [] : ['/beta', '/zeta'], 'replaced captures are listed once for removal')
    screens.seal()
    assert.equal(screens.claim('Account', '/home').route, '/alpha', 'a sealed owner is kept for later batches')
  }
})

test('a worse-ranked route waits for better routes listing the same control, whatever the tab timing', async () => {
  const rank = routeRank('/')
  const account = { role: 'button', label: 'Account', popup: true }
  const view = { role: 'button', label: 'View', popup: true }
  for (const alphaDelay of [0, 60]) {
    const targets = [{ route: '/alpha', triggers: [view, account] }, { route: '/zeta', triggers: [account] }]
    const gate = createProbeGate(targets, rank)
    assert.deepEqual(gate.order(targets[0]), [account, view], 'controls others wait on come first for the better route')
    const states = createCaptureRegistry(rank)
    const probe = async (route, delay) => {
      await pause(delay)
      await gate.waitForBetter(route, account)
      if (!states.claim('Account menu', route)) states.settle('Account menu', { route })
      gate.done(route, account)
      gate.finish(route)
    }
    // /zeta is ready first unless /alpha has no delay; the owner never changes.
    await Promise.all([probe('/alpha', alphaDelay), probe('/zeta', 0)])
    assert.equal(states.claim('Account menu', '/zeta').route, '/alpha')
    assert.deepEqual(states.displaced(), [], 'no capture was wasted')
  }
})

test('a failed takeover hands ownership back even while the earlier route is still mid-capture', () => {
  const states = createCaptureRegistry(routeRank('/'))
  assert.equal(states.claim('Settings', '/b'), null)
  assert.equal(states.claim('Settings', '/a'), null, '/a takes over while /b has not settled yet')
  states.release('Settings', '/a')
  const frameB = { id: 'frame-b', route: '/b' }
  states.settle('Settings', frameB)
  const owner = states.claim('Settings', '/z')
  assert.equal(owner.route, '/b')
  assert.equal(owner.frame, frameB)
  assert.deepEqual(owner.alsoOn, ['/z'])
  assert.deepEqual(frameB.alsoOn, ['/z'])
})

test('if both superseded and overtaking routes fail, ownership is freed rather than handed back to a dead route', () => {
  const states = createCaptureRegistry(routeRank('/'))
  assert.equal(states.claim('Settings', '/b'), null)
  assert.equal(states.claim('Settings', '/a'), null)
  states.release('Settings', '/b')
  states.release('Settings', '/a')
  assert.equal(states.has('Settings'), false)
  assert.equal(states.claim('Settings', '/z'), null, '/z owns it cleanly instead of duplicating a failed route')
})
