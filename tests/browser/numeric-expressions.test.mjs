import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

test('numeric fields evaluate arithmetic before their usual limits and reject invalid expressions cleanly', async () => {
  const h = await createHarness()
  try {
    await h.open(); await h.select()
    await h.enter('Width', '480/2'); await h.settled()
    assert.equal(await h.css('width'), '240px', 'An expression equal to the current value saves nothing')
    assert.equal(await h.field('Width').inputValue(), '240')
    assert.deepEqual(await h.journal(), [])

    await h.enter('Width', '240/2'); await h.settled()
    assert.equal(await h.css('width'), '120px')
    assert.equal((await h.journal()).at(-1).requested, '120px')
    await h.enter('Corner radius', '(40+8)/2'); await h.settled()
    assert.equal(await h.css('border-top-left-radius'), '24px')
    await h.enter('Opacity', '100-15%'); await h.settled()
    assert.equal(await h.css('opacity'), '0.85')
    assert.equal(await h.field('Opacity').inputValue(), '85%')
    const saved = (await h.journal()).length

    for (const [name, value, css] of [['Width', '240/0', 'width'], ['Width', '1++2', 'width'], ['Width', 'abc', 'width'],
      ['Width', '1000*3', 'width'], ['Corner radius', '12/0', 'border-top-left-radius'], ['Opacity', '50%%', 'opacity']]) {
      const before = await h.css(css)
      await h.enter(name, value); await h.settled()
      assert.equal(await h.field(name).getAttribute('aria-invalid'), 'true', name + ' rejects ' + value)
      assert.equal(await h.css(css), before)
      await h.field(name).press('Escape')
      assert.equal(await h.field(name).getAttribute('aria-invalid'), null)
    }
    assert.equal((await h.journal()).length, saved)

    await h.select('#target > span:first-child')
    await h.enter('Font size', '16+8'); await h.settled()
    assert.equal(await h.css('font-size', '#target > span:first-child'), '24px')
    await h.enter('Line height', '16*2'); await h.settled()
    assert.equal(await h.css('line-height', '#target > span:first-child'), '32px')
    await h.enter('Letter spacing', '-(1+1)'); await h.settled()
    assert.equal(await h.css('letter-spacing', '#target > span:first-child'), '-2px')
    await h.field('Font size').focus()
    await h.field('Font size').fill('20+4')
    await h.field('Font size').press('ArrowUp')
    assert.equal(await h.field('Font size').inputValue(), '25', 'Arrow stepping starts from the evaluated draft')
  } finally { await h.close() }
})
