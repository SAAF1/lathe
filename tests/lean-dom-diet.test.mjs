import assert from 'node:assert/strict'
import test from 'node:test'
import * as list from '../scripts/flow/virtual-list.mjs'

test('fixed-height row windows include partial rows and clip both ends', () => {
  assert.deepEqual(list.rowWindow(200, 32, 4, 0, 100), [0, 8])
  assert.deepEqual(list.rowWindow(200, 32, 4, 321, 96), [6, 18])
  assert.deepEqual(list.rowWindow(200, 32, 4, 6304, 96), [193, 200])
  assert.deepEqual(list.rowWindow(0, 32, 4, 0, 96), [0, 0])
})
