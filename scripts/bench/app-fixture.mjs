// Realistic built app template and paired 2x/1x/small WebP + atlas generator.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const digestOf = bytes => createHash('sha256').update(bytes).digest('hex')

// Generates a realistic multi-route SPA with ~500-900 DOM nodes, CSS custom
// properties, interactive controls, and real visual structure so live iframe
// mounts, Layers tree scans, and Variables audits are not artificially free.
export async function writeRealisticApp(directory, { routes, domBlocks = 60, variantSeed = 0 }) {
  await mkdir(directory, { recursive: true })
  const accentHue = (210 + variantSeed * 37) % 360
  const css = `:root {
  --surface-canvas: #f7f8fa;
  --surface-card: #ffffff;
  --surface-muted: #eef1f5;
  --ink-primary: #14181f;
  --ink-secondary: #566070;
  --accent-primary: hsl(${accentHue} 78% 46%);
  --border-subtle: #dde2ea;
  --space-2: 8px;
  --space-4: 16px;
  --space-6: 24px;
  --radius-md: 10px;
}
* { box-sizing: border-box; }
body {
  margin: 0; font: 14px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  background: var(--surface-canvas); color: var(--ink-primary);
}
.shell { display: grid; grid-template-columns: 220px 1fr; min-height: 100vh; }
.nav { background: var(--surface-card); border-right: 1px solid var(--border-subtle); padding: var(--space-4); display: flex; flex-direction: column; gap: 6px; }
.nav a { color: var(--ink-secondary); text-decoration: none; padding: 8px 10px; border-radius: 6px; font-weight: 500; }
.nav a[aria-current="page"] { background: var(--surface-muted); color: var(--ink-primary); }
.main { padding: var(--space-6); display: flex; flex-direction: column; gap: var(--space-4); }
.topbar { display: flex; justify-content: space-between; align-items: center; gap: var(--space-4); }
.cta { background: var(--accent-primary); color: #fff; border: 0; border-radius: var(--radius-md); padding: 10px 16px; font-weight: 600; cursor: pointer; }
.kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-4); }
.card { background: var(--surface-card); border: 1px solid var(--border-subtle); border-radius: var(--radius-md); padding: var(--space-4); }
.card h3 { margin: 0 0 6px; font-size: 12px; color: var(--ink-secondary); text-transform: uppercase; letter-spacing: .04em; }
.metric { font-size: 24px; font-weight: 700; }
.grid-list { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
.row-item { background: var(--surface-card); border: 1px solid var(--border-subtle); border-radius: 8px; padding: 12px; display: flex; flex-direction: column; gap: 6px; }
.row-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.pill { background: var(--surface-muted); color: var(--ink-secondary); border-radius: 999px; padding: 2px 8px; font-size: 11px; }
.meta { display: flex; gap: 10px; color: var(--ink-secondary); font-size: 12px; }
`
  const routeList = JSON.stringify(routes.slice(0, 12))
  const js = `const ROUTES = ${routeList};
const BLOCKS = ${domBlocks};
const SEED = ${variantSeed};
function render() {
  const path = location.pathname || '/';
  const title = path === '/' ? 'Overview' : path.replace(/^\\//, '').replaceAll('-', ' ').replace(/\\b\\w/g, c => c.toUpperCase());
  const root = document.getElementById('app');
  const nav = ROUTES.map(r => '<a href="' + r.route + '"' + (r.route === path ? ' aria-current="page"' : '') + '>' + r.label + '</a>').join('');
  const kpis = ['Throughput', 'Latency', 'Error budget', 'Active nodes'].map((name, i) =>
    '<article class="card"><h3>' + name + '</h3><div class="metric">' + (120 + ((SEED + i * 19 + path.length * 7) % 880)) + '</div><div class="meta"><span>+' + (2 + i) + '.4%</span><span>7d window</span></div></article>'
  ).join('');
  let items = '';
  for (let i = 0; i < BLOCKS; i++) {
    const score = (SEED * 13 + i * 29 + path.length * 11) % 100;
    items += '<article class="row-item" data-inspector-target="item-' + i + '"><div class="row-head"><strong>' + title + ' module ' + (i + 1) + '</strong><span class="pill">' + (score > 50 ? 'Healthy' : 'Review') + '</span></div><p style="margin:0;color:var(--ink-secondary)">Synthetic surface block #' + (i + 1) + ' for ' + path + '.</p><div class="meta"><span>Score ' + score + '</span><span>Rev ' + (SEED + 1) + '</span><span>v' + ((i % 4) + 1) + '</span></div></article>';
  }
  root.innerHTML = '<div class="shell"><nav class="nav" aria-label="Primary">' + nav + '</nav><main class="main"><header class="topbar"><div><h1 id="page-heading" style="margin:0">' + title + '</h1><p style="margin:4px 0 0;color:var(--ink-secondary)">Workspace route ' + path + '</p></div><button id="primary-action" class="cta" data-inspector-target="primary-cta" type="button">Promote change</button></header><section class="kpis">' + kpis + '</section><section class="grid-list">' + items + '</section></main></div>';
}
window.addEventListener('popstate', render);
document.addEventListener('click', event => {
  const link = event.target.closest('a[href]');
  if (!link) return;
  event.preventDefault();
  history.pushState({}, '', link.getAttribute('href'));
  render();
});
render();
`
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bench App</title>
<link rel="stylesheet" href="/app.css">
</head>
<body>
<div id="app"></div>
<script type="module" src="/app.js"></script>
</body>
</html>
`
  await Promise.all([
    writeFile(join(directory, 'index.html'), html),
    writeFile(join(directory, 'app.css'), css),
    writeFile(join(directory, 'app.js'), js),
  ])
}

// Draws one scene at full sharp (2x DPR) resolution and downsamples all lower
// tiers from that exact canvas so every tier matches visually and exercises
// production-scale 2x decode/raster pixel counts.
async function renderMultiTierInPage(page, specs, tiers) {
  return page.evaluate(({ specs, tiers }) => {
    const canvases = tiers.map(({ width, height }) => {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      ctx.imageSmoothingQuality = 'high'
      return { canvas, ctx, width, height }
    })
    const [master, ...derived] = canvases
    const rand = seed => {
      let s = (seed | 0) + 0x6d2b79f5
      return () => {
        s = Math.imul(s ^ (s >>> 15), s | 1)
        s ^= s + Math.imul(s ^ (s >>> 7), s | 61)
        return ((s ^ (s >>> 14)) >>> 0) / 4294967296
      }
    }
    return specs.map(({ seed, title }) => {
      const { canvas, ctx, width, height } = master
      const next = rand(seed)
      const hue = Math.floor(next() * 360)
      const dark = seed % 5 === 0
      const bg = dark ? '#111622' : '#f6f8fb'
      const card = dark ? '#1b2232' : '#ffffff'
      const ink = dark ? '#eef2ff' : '#182030'
      const muted = dark ? '#64748b' : '#8b95a7'
      const accent = `hsl(${hue} 74% ${dark ? 58 : 46}%)`
      const sx = width / 1280
      const sy = height / 800
      ctx.fillStyle = bg
      ctx.fillRect(0, 0, width, height)
      ctx.fillStyle = card
      ctx.fillRect(0, 0, 210 * sx, height)
      ctx.fillStyle = accent
      ctx.fillRect(18 * sx, 22 * sy, 120 * sx, 24 * sy)
      for (let i = 0; i < 9; i++) {
        ctx.fillStyle = i === seed % 9 ? accent : muted
        ctx.fillRect(18 * sx, (72 + i * 38) * sy, (70 + next() * 90) * sx, 12 * sy)
      }
      ctx.fillStyle = ink
      ctx.font = `600 ${Math.max(12, Math.round(22 * sy))}px sans-serif`
      ctx.fillText(title, 240 * sx, 44 * sy)
      ctx.fillStyle = accent
      ctx.fillRect(1080 * sx, 20 * sy, 160 * sx, 34 * sy)
      for (let i = 0; i < 4; i++) {
        const x = (240 + i * 255) * sx
        ctx.fillStyle = card
        ctx.fillRect(x, 82 * sy, 235 * sx, 108 * sy)
        ctx.fillStyle = accent
        ctx.fillRect(x + 16 * sx, 100 * sy, (50 + next() * 110) * sx, 10 * sy)
        ctx.fillStyle = ink
        ctx.fillRect(x + 16 * sx, 126 * sy, (80 + next() * 90) * sx, 26 * sy)
        ctx.fillStyle = muted
        ctx.fillRect(x + 16 * sx, 164 * sy, (110 + next() * 80) * sx, 10 * sy)
      }
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 3; c++) {
          const x = (240 + c * 340) * sx
          const y = (218 + r * 138) * sy
          ctx.fillStyle = card
          ctx.fillRect(x, y, 320 * sx, 120 * sy)
          ctx.fillStyle = `hsl(${(hue + Math.floor(next() * 90)) % 360} 68% ${dark ? 54 : 50}%)`
          ctx.fillRect(x + 14 * sx, y + 14 * sy, 36 * sx, 36 * sy)
          ctx.fillStyle = ink
          ctx.fillRect(x + 64 * sx, y + 18 * sy, (90 + next() * 140) * sx, 12 * sy)
          ctx.fillStyle = muted
          ctx.fillRect(x + 64 * sx, y + 38 * sy, (70 + next() * 130) * sx, 9 * sy)
          for (let b = 0; b < 12; b++) {
            const bh = (8 + next() * 38) * sy
            ctx.fillStyle = b % 3 === 0 ? accent : muted
            ctx.fillRect(x + (16 + b * 24) * sx, y + 106 * sy - bh, 14 * sx, bh)
          }
        }
      }
      const out = { [tiers[0].name]: canvas.toDataURL('image/webp', tiers[0].quality).split(',')[1] }
      for (let t = 0; t < derived.length; t++) {
        const target = derived[t]
        target.ctx.drawImage(canvas, 0, 0, target.width, target.height)
        out[tiers[t + 1].name] = target.canvas.toDataURL('image/webp', tiers[t + 1].quality).split(',')[1]
      }
      return out
    })
  }, { specs, tiers })
}

export async function generatePairedPools(browser, { count, prefix, identical, tiers, workers = 4 }) {
  const uniqueCount = identical ? 1 : count
  if (uniqueCount <= 0) return []
  const workerCount = Math.min(workers, uniqueCount)
  const pages = await Promise.all(Array.from({ length: workerCount }, () => browser.newPage()))
  const results = new Array(uniqueCount)
  const batchSize = tiers[0].width > 1600 ? 6 : 16
  let cursor = 0
  try {
    await Promise.all(pages.map(async page => {
      while (cursor < uniqueCount) {
        const start = cursor
        const end = Math.min(uniqueCount, start + batchSize)
        cursor = end
        const specs = []
        for (let i = start; i < end; i++) specs.push({ seed: i + 1, title: `${prefix} ${i + 1}` })
        const encodedBatch = await renderMultiTierInPage(page, specs, tiers)
        for (let i = 0; i < encodedBatch.length; i++) {
          const item = {}
          for (const { name } of tiers) {
            const bytes = Buffer.from(encodedBatch[i][name], 'base64')
            item[name] = { bytes, digest: digestOf(bytes) }
          }
          results[start + i] = item
        }
      }
    }))
  } finally {
    await Promise.all(pages.map(page => page.close()))
  }
  return results
}

export async function buildOverviewAtlas(browser, assetsDir, smallDigests) {
  const unique = [...new Set(smallDigests)]
  const columns = 16
  const rows = 16
  const slot = 64
  const perSheet = columns * rows
  const manifest = { version: 1, columns, rows, slot, sheets: [], images: {} }
  const page = await browser.newPage()
  try {
    for (let first = 0; first < unique.length; first += perSheet) {
      const slice = unique.slice(first, first + perSheet)
      const payloads = await Promise.all(slice.map(async digest => (await readFile(join(assetsDir, digest + '.webp'))).toString('base64')))
      const encoded = await page.evaluate(async ({ payloads, columns, rows, slot }) => {
        const canvas = document.createElement('canvas')
        canvas.width = columns * slot
        canvas.height = rows * slot
        const ctx = canvas.getContext('2d')
        ctx.imageSmoothingQuality = 'high'
        for (let i = 0; i < payloads.length; i++) {
          const img = new Image()
          img.src = 'data:image/webp;base64,' + payloads[i]
          await img.decode()
          ctx.drawImage(img, (i % columns) * slot, Math.floor(i / columns) * slot, slot, slot)
        }
        return canvas.toDataURL('image/webp', 0.92).split(',')[1]
      }, { payloads, columns, rows, slot })
      const bytes = Buffer.from(encoded, 'base64')
      const sheetDigest = digestOf(bytes)
      await writeFile(join(assetsDir, sheetDigest + '.webp'), bytes)
      const sheetIndex = manifest.sheets.push(sheetDigest) - 1
      for (let i = 0; i < slice.length; i++) manifest.images[slice[i]] = [sheetIndex, i]
    }
  } finally {
    await page.close()
  }
  await writeFile(join(assetsDir, 'overview.json'), JSON.stringify(manifest))
  return manifest
}
