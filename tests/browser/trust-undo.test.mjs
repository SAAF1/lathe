import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

// Two identical cards: neither has an id or target key, so a saved preview cannot be replayed by identity alone.
async function addTwinCards(h) {
  await h.app.evaluate(() => {
    for (let index = 0; index < 2; index++) {
      const card = document.createElement('div')
      card.className = 'twin-card'
      card.style.cssText = 'display: block; width: 160px; padding: 0px; border-radius: 0px; background: #fff'
      card.textContent = 'Card'
      document.body.prepend(card)
    }
  })
}

for (const [label, field, value, properties] of [
  ['Padding', 'Vertical padding', 24, ['padding-top', 'padding-bottom']],
  ['Corner radius', 'Corner radius', 12, ['border-top-left-radius', 'border-bottom-right-radius']],
]) {
  test(label + ' preview stays applied when the selection changes before its save settles', async () => {
    const h = await createHarness({ holdSave: 1 })
    try {
      await addTwinCards(h)
      await h.open(); await h.select('body > .twin-card:first-child')
      await h.enter(field, value)
      await h.app.waitForFunction(() => typeof window.__releaseSave === 'function')
      await h.select('#other')
      await h.app.evaluate(() => window.__releaseSave())
      await h.settled()
      await h.app.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      for (const property of properties) {
        assert.equal(await h.css(property, 'body > .twin-card:first-child'), value + 'px', property + ' keeps its preview')
        assert.equal(await h.css(property, 'body > .twin-card:nth-child(2)'), '0px', 'the identical sibling is unchanged')
      }
      const journal = await h.journal()
      assert.ok(journal.length >= 2 && journal.every(edit => edit.group === journal[0].id))
      await h.previewAction('Undo last preview'); await h.settled()
      for (const property of properties) assert.equal(await h.css(property, 'body > .twin-card:first-child'), '0px')
      assert.deepEqual(await h.journal(), [])
    } finally { await h.close() }
  })
}

test('a failed save still rolls back after the selection changes mid-save', async () => {
  const h = await createHarness({ holdSave: 1, failSave: 1 })
  try {
    await addTwinCards(h)
    await h.open(); await h.select('body > .twin-card:first-child')
    await h.enter('Corner radius', 12)
    await h.app.waitForFunction(() => typeof window.__releaseSave === 'function')
    await h.select('#other')
    await h.app.evaluate(() => window.__releaseSave())
    await h.settled()
    assert.equal(await h.css('border-top-left-radius', 'body > .twin-card:first-child'), '0px')
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})

test('a Grid quick pick saves both axes as one operation and one Undo restores authored values and priority', async () => {
  const appStyles = '#target { display: grid; grid-template-columns: repeat(3, 1fr); grid-template-rows: 1fr 1fr; gap: 8px; }'
  const h = await createHarness({ appStyles })
  try {
    const inline = () => h.app.locator('body > #target').evaluate(node => ['grid-template-columns', 'grid-template-rows']
      .map(property => [node.style.getPropertyValue(property), node.style.getPropertyPriority(property)]))
    await h.app.locator('body > #target').evaluate(node => node.style.setProperty('grid-template-rows', 'repeat(2, 1fr)', 'important'))
    await h.open(); await h.select()
    await h.host.getByRole('button', { name: 'Grid tracks: 3 × 2', exact: true }).click()
    await h.host.getByRole('button', { name: '4 columns × 3 rows', exact: true }).click()
    await h.settled()
    await h.host.getByRole('button', { name: 'Grid tracks: 4 × 3', exact: true }).waitFor()
    assert.equal((await h.operations()).length, 1)
    assert.deepEqual((await h.journal()).map(edit => edit.property), ['grid-template-columns', 'grid-template-rows'])
    await h.previewAction('Undo last preview'); await h.settled()
    await h.host.getByRole('button', { name: 'Grid tracks: 3 × 2', exact: true }).waitFor()
    assert.deepEqual(await inline(), [['', ''], ['repeat(2, 1fr)', 'important']])
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})
