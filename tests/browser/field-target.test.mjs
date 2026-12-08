import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

test('the image Layer icon is a visible 16 by 16 SVG', async () => {
  const h = await createHarness()
  try {
    const icon = await h.app.evaluate(() => {
      const svg = window.LocalhostInspector.icon('imageLayer')
      svg.setAttribute('width', '16')
      svg.setAttribute('height', '16')
      document.body.append(svg)
      return {
        svg: svg instanceof SVGSVGElement, viewBox: svg.getAttribute('viewBox'),
        drawn: svg.getBBox().width > 0 && svg.getBBox().height > 0,
        hidden: svg.getAttribute('aria-hidden'),
      }
    })
    assert.deepEqual(icon, { svg: true, viewBox: '0 0 16 16', drawn: true, hidden: 'true' })
  } finally { await h.close() }
})

test('refreshing the same target preserves its draft and validation until another element is selected', async () => {
  const h = await createHarness({ appStyles: '#other { border: 1px solid #1c1c1c }' })
  try {
    await h.open()
    await h.select()
    const color = h.host.getByRole('textbox', { name: 'Stroke color', exact: true })
    const weight = h.field('Stroke weight')
    const error = h.host.locator('#control-border-color-error')
    await color.fill('invalid-color')
    await color.press('Enter')
    await weight.fill('21')

    await h.app.locator('#target').evaluate(node => { node.style.borderRadius = '7px' })
    assert.equal(await h.field('Corner radius').inputValue(), '7')
    assert.equal(await weight.inputValue(), '21')
    assert.equal(await weight.evaluate(input => input.getRootNode().activeElement === input), true)
    assert.equal(await color.getAttribute('aria-invalid'), 'true')
    assert.equal(await error.isVisible(), true)

    await h.select('#other')
    assert.equal(await weight.inputValue(), '1')
    assert.equal(await color.inputValue(), '1C1C1C')
    assert.equal(await color.getAttribute('aria-invalid'), null)
    assert.equal(await error.count(), 0)
    assert.deepEqual(await h.journal(), [])
  } finally { await h.close() }
})

test('CSS saves accept React source metadata and retain actual JSX locations', async () => {
  const h = await createHarness()
  try {
    // Send ordinary CSS saves through the same journal validator as grouped saves.
    await h.app.evaluate(() => {
      const bridge = window.phaseABridge
      window.phaseABridge = async message => {
        if (message.type === 'save') {
          const result = await window.saveFixtureGroup(message, window.__journal, window.__revision)
          if (result.error) throw Object.assign(Error(result.error), { code: 'WRITE_REJECTED' })
        }
        return bridge(message)
      }
    })
    await h.open()
    const cases = [
      [JSON.stringify({ file: 'src/Card.tsx', line: 12, name: 'Card' }), undefined],
      [JSON.stringify(['src/Card.tsx', 'Card']), undefined],
      ['{src/Card.tsx:12', undefined],
      ['src/Card.tsx:12', 'src/Card.tsx:12'],
      ['src/Card.jsx:12:3', 'src/Card.jsx:12:3'],
    ]
    for (const [index, [attribute, location]] of cases.entries()) {
      await h.app.locator('#target').evaluate((node, source) => node.setAttribute('data-inspector-source', source), attribute)
      await h.select()
      const width = 250 + index
      await h.enter('Width', width)
      await h.settled()
      const entries = await h.journal()
      assert.equal(entries.length, index + 1)
      assert.equal(entries.at(-1).target.sourceLocation, location)
      assert.equal(await h.css('width'), width + 'px')
    }
  } finally { await h.close() }
})
