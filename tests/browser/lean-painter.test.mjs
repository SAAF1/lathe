import assert from 'node:assert/strict'
import test from 'node:test'
import { createHarness } from './harness.mjs'

async function board(t, count = 120) {
  const sheet = 'f'.repeat(64)
  const variants = Array.from({ length: count }, (_, i) => ({
    id: 'sample-' + i, anchor: 'first', route: '/', label: 'Sample ' + i + ' ' + 'Wrapped title '.repeat(12),
    section: 'Group ' + Math.floor(i / 3), note: 'Caption text '.repeat(12),
    reviewNote: (i < 2 ? 'Needle ' : '') + 'Review line\n'.repeat(6),
    snapshot: { width: 1100, height: 1356, small: i.toString(16).padStart(64, '0'), sharp: 'detail' },
  }))
  const h = await createHarness({ canvas: true, dock: true, flowVariants: variants, flowVariantGroupsPerRow: 10 })
  t.after(h.close)
  const { page } = h
  page.setDefaultTimeout(5000)
  const assets = await page.evaluate(count => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1024
    const ctx = canvas.getContext('2d')
    for (let i = 0; i < count; i++) {
      ctx.fillStyle = 'rgb(' + i + ',55,211)'
      ctx.fillRect((i % 16) * 64, Math.floor(i / 16) * 64, 64, 64)
    }
    const atlas = canvas.toDataURL().split(',')[1]
    canvas.width = canvas.height = 128
    return { atlas, small: Array.from({ length: count }, (_, i) => {
      ctx.fillStyle = 'rgb(' + i + ',177,211)'
      ctx.fillRect(0, 0, 128, 128)
      return canvas.toDataURL().split(',')[1]
    }) }
  }, count)
  let release
  const gate = new Promise(resolve => { release = resolve })
  t.after(release)
  await page.route('**/variant-previews/overview.json', route => route.fulfill({ json: {
    version: 1, columns: 16, rows: 16, slot: 64, sheets: [sheet],
    images: Object.fromEntries(variants.map((v, i) => [v.snapshot.small, [0, i]])),
  } }))
  await page.route('**/variant-previews/*.webp', async route => {
    const key = route.request().url().split('/').pop().split('.')[0]
    if (key !== sheet) await gate
    if (page.isClosed()) return
    await route.fulfill({ contentType: 'image/png', body: Buffer.from(
      key === sheet ? assets.atlas : assets.small[Number.parseInt(key, 16)] ?? assets.small[0], 'base64') })
  })
  await page.locator('#flow-toggle').click()
  return { page, release, zoom: value => page.locator('#zoom-preset').selectOption(value, { force: true }) }
}

// Read the painted color ID and four edges independently of the layout model.
async function paintedCard(page, green) {
  return (await page.waitForFunction(green => {
    const canvas = document.querySelector('.variant-overview')
    if (!canvas) return
    const r = canvas.getBoundingClientRect(), w = canvas.width, h = canvas.height
    const xs = r.width / w, ys = r.height / h
    const pixels = canvas.getContext('2d').getImageData(0, 0, w, h).data
    for (let y = innerHeight / 2 - 200; y <= innerHeight / 2 + 200; y += 5) {
      for (let x = innerWidth / 2 - 200; x <= innerWidth / 2 + 200; x += 5) {
        const ix = Math.floor((x - r.x) / xs), iy = Math.floor((y - r.y) / ys)
        const offset = 4 * (iy * w + ix), id = pixels[offset]
        const match = (a, b) => {
          if (a < 0 || a >= w || b < 0 || b >= h) return false
          const j = 4 * (b * w + a)
          return pixels[j] === id && pixels[j + 1] === green && pixels[j + 2] === 211 && pixels[j + 3] === 255
        }
        if (!match(ix, iy)) continue
        let l = ix, t = iy, rr = ix + 1, bb = iy + 1
        while (match(l - 1, iy)) l--
        while (match(rr, iy)) rr++
        while (match(ix, t - 1)) t--
        while (match(ix, bb)) bb++
        if (!l || !t || rr === w || bb === h) continue
        return { id, x, y, edges: [r.x + l * xs, r.y + t * ys, r.x + rr * xs, r.y + bb * ys] }
      }
    }
  }, green, { timeout: 5000 })).jsonValue()
}

for (const tier of ['fit', '0.1']) {
  test(tier + ' painted pixels open the identified noted card at its painted bounds', async t => {
    const { page, zoom, release } = await board(t)
    await zoom('fit')
    if (tier !== 'fit') await zoom(tier)
    let point = await paintedCard(page, 55)
    assert.equal(await page.locator('.linked-frame').count(), 0)
    release()
    if (tier !== 'fit') point = await paintedCard(page, 177)
    await page.mouse.click(point.x, point.y)
    const frame = page.locator('[data-variant="sample-' + point.id + '"]')
    await frame.locator('iframe:not([inert])').waitFor()
    const rect = await frame.boundingBox()
    const edges = [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height]
    assert.ok(edges.every((edge, i) => Math.abs(edge - point.edges[i]) <= 1),
      JSON.stringify({ edges, painted: point.edges }))
    assert.match(await frame.locator('.frame-review').innerText(), /Review line/)
  })
}

test('32 saved variants use the painter and promote and release their notes at reading zoom', async t => {
  const { page, zoom, release } = await board(t, 32)
  release()
  await zoom('fit')
  const painter = page.locator('.variant-overview')
  await painter.waitFor()
  await zoom('0.1')
  const point = await paintedCard(page, 177)
  const map = page.locator('#map')
  const camera = () => map.evaluate(el => {
    const r = el.getBoundingClientRect()
    return { x: r.left, y: r.top, scale: new DOMMatrix(getComputedStyle(el).transform).a }
  })
  const before = await camera()
  await zoom('0.25')
  await painter.waitFor({ state: 'detached' })
  const frame = page.locator('[data-variant="sample-' + point.id + '"]')
  const note = frame.locator('.frame-review')
  await note.waitFor()
  const after = await camera(), rect = await frame.boundingBox()
  const edges = [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height]
  for (const [i, edge] of point.edges.entries()) {
    const axis = i % 2 ? 'y' : 'x'
    const expected = after[axis] + (edge - before[axis]) * after.scale / before.scale
    assert.ok(Math.abs(expected - edges[i]) <= 1, 'reading edge ' + edges[i] + ' vs projected ' + expected)
  }
  const inside = await note.evaluate(el => {
    const section = el.closest('.variant-section').firstElementChild.getBoundingClientRect()
    const caption = el.parentElement.firstElementChild.getBoundingClientRect()
    return el.getBoundingClientRect().bottom <= section.bottom && caption.top >= section.top
  })
  assert.equal(inside, true)
  await zoom('0.1')
  await painter.waitFor()
  assert.equal(await page.locator('.linked-frame').count(), 0)
})

test('Tab stays bounded and indexed find jumps between unmounted notes and the original', async t => {
  const { page, zoom, release } = await board(t)
  release()
  await zoom('fit')
  await page.keyboard.press('Tab')
  assert.equal(await page.locator('[data-read-all-sections]').count(), 0)
  await page.keyboard.press('Control+f')
  const input = page.getByRole('searchbox', { name: 'Find in canvas' })
  await input.fill('needle')
  const selected = page.locator('.linked-frame[data-paint-selected]')
  await page.waitForSelector('[data-variant="sample-0"][data-paint-selected]')
  assert.equal(await selected.count(), 1)
  await input.press('Meta+g')
  await page.waitForSelector('[data-variant="sample-1"][data-paint-selected]')
  await input.press('Shift+Meta+g')
  await page.waitForSelector('[data-variant="sample-0"][data-paint-selected]')
  assert.equal(await page.locator('.linked-frame').count(), 1)
  await input.fill('Fixture')
  await page.locator('.flow-frame[data-frame="first"][aria-pressed="true"]').waitFor()
  await input.press('Escape')
  assert.equal(await input.count(), 0)
  const native = await page.evaluate(() => {
    const edit = document.body.appendChild(document.createElement('textarea'))
    edit.focus()
    return edit.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, cancelable: true, bubbles: true }))
  })
  assert.equal(native, true)
})
