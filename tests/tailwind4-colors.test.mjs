import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { extractCssTokens } from '../css-tokens.mjs'
import { scanTokens } from '../scripts/flow/token-inventory.mjs'

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'li-tailwind4-colors-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(file)), { recursive: true })
    writeFileSync(join(root, file), content)
  }
  return root
}

// A synthetic subset of the installed tailwindcss/theme.css, including colors the app never references.
const theme = `@theme default {
  --font-sans: ui-sans-serif, system-ui, sans-serif;
  --color-red-500: oklch(0.637 0.237 25.331);
  --color-pink-500: oklch(0.656 0.241 354.308);
  --color-amber-500: oklch(0.769 0.188 70.08);
  --color-emerald-500: oklch(0.696 0.17 162.48);
  --color-blue-500: oklch(0.623 0.214 259.815);
  --color-blue-700: oklch(0.488 0.243 264.376);
  --color-zinc-200: oklch(0.92 0.004 286.32);
  --color-zinc-950: oklch(0.141 0.005 285.823);
  --color-black: #000;
  --color-white: #fff;
}
@theme default inline reference { --color-ghost: #123456; }`

const appCss = `@import "tailwindcss";
@theme { --color-zinc-25: #fcfcfc; }
@theme inline {
  --color-error: var(--error); --color-destructive: var(--destructive); --color-success: var(--success);
  --color-warning: var(--warning); --color-info: var(--info); --color-border: var(--border);
  --color-background: var(--background); --color-primary: var(--primary); --color-secondary: var(--secondary);
  --color-error-surface: var(--error-surface); --color-mystery: var(--mystery);
}
:root {
  --error: var(--color-red-500); --destructive: var(--error);
  --success: var(--color-emerald-500); --warning: var(--color-amber-500); --info: var(--color-blue-500);
  --border: var(--color-zinc-200); --background: var(--color-zinc-25); --primary: var(--color-zinc-950);
  --secondary: var(--color-zinc-25);
  --error-surface: color-mix(in srgb, var(--error) 8%, transparent);
  --mystery: var(--not-defined);
}
@variant dark {
  --background: #000; --primary: oklch(0.571 0.21 264); --secondary: --alpha(var(--color-white) / 3%);
}`

const app = (extra = {}) => ({
  'package.json': '{"dependencies":{"tailwindcss":"^4.1.0"}}',
  'src/index.css': appCss,
  'node_modules/tailwindcss/package.json': '{"name":"tailwindcss","version":"4.1.0","exports":{"./package.json":"./package.json","./theme.css":"./theme.css"}}',
  'node_modules/tailwindcss/theme.css': theme,
  ...extra,
})

const colorTokens = root => new Map(scanTokens(root).tokens.filter(t => t.category === 'color').map(t => [t.name, t]))

test('Tailwind v4 semantic tokens resolve through the installed built-in palette', t => {
  const colors = colorTokens(fixture(t, app()))
  const value = name => colors.get(name).values
  assert.equal(value('--color-destructive').light, 'oklch(0.637 0.237 25.331)')
  assert.equal(colors.get('--color-destructive').aliasOf, '--destructive')
  assert.equal(value('--color-error').light, 'oklch(0.637 0.237 25.331)')
  assert.equal(value('--color-success').light, 'oklch(0.696 0.17 162.48)')
  assert.equal(value('--color-warning').light, 'oklch(0.769 0.188 70.08)')
  assert.equal(value('--color-info').light, 'oklch(0.623 0.214 259.815)')
  assert.equal(value('--color-border').light, 'oklch(0.92 0.004 286.32)')
  // Static expressions compute; @variant dark at the top level supplies dark values.
  assert.equal(value('--color-error-surface').light, 'color-mix(in srgb, oklch(0.637 0.237 25.331) 8%, transparent)')
  assert.deepEqual({ ...value('--color-background') }, { light: '#fcfcfc', dark: '#000' })
  assert.deepEqual({ ...value('--color-primary') }, { light: 'oklch(0.141 0.005 285.823)', dark: 'oklch(0.571 0.21 264)' })
  assert.equal(value('--color-secondary').dark, 'color-mix(in oklab, #fff 3%, transparent)')
  // An unknown variable stays visibly unresolved instead of borrowing another token's color.
  assert.equal(value('--color-mystery').light, 'var(--not-defined)')
})

test('only built-in colors the app references are added, and app definitions win', t => {
  const colors = colorTokens(fixture(t, app()))
  const builtins = [...colors.values()].filter(token => token.builtin)
  assert.deepEqual(builtins.map(token => token.name).sort(), ['--color-amber-500', '--color-blue-500', '--color-emerald-500',
    '--color-red-500', '--color-white', '--color-zinc-200', '--color-zinc-950'])
  assert.ok(builtins.every(token => token.file === 'tailwindcss/theme.css'))
  assert.ok(!colors.has('--color-pink-500') && !colors.has('--color-blue-700') && !colors.has('--color-ghost'))
  assert.equal(colors.get('--color-zinc-25').file, 'src/index.css')

  const overridden = colorTokens(fixture(t, app({ 'src/index.css': appCss.replace('--color-zinc-25: #fcfcfc;',
    '--color-zinc-25: #fcfcfc; --color-red-500: #ff0000;') })))
  assert.equal(overridden.get('--color-red-500').builtin, undefined)
  assert.equal(overridden.get('--color-destructive').values.light, '#ff0000')
})

test('without Tailwind installed, built-in references stay unresolved and the scan still succeeds', t => {
  const files = app()
  delete files['node_modules/tailwindcss/package.json']
  delete files['node_modules/tailwindcss/theme.css']
  const colors = colorTokens(fixture(t, files))
  assert.equal(colors.get('--color-destructive').values.light, 'var(--color-red-500)')
  assert.equal(colors.get('--color-error-surface').values.light, 'color-mix(in srgb, var(--error) 8%, transparent)')
  assert.ok(![...colors.values()].some(token => token.builtin))
})

test('CSS catalog counts --alpha() values and top-level @variant dark declarations as colors', () => {
  const { colorCatalog } = extractCssTokens(`:root { --error: var(--color-red-500); }
    @variant dark { --secondary: --alpha(var(--color-white) / 3%); --surface: #111; }`)
  assert.deepEqual(colorCatalog, ['--error', '--secondary', '--surface'])
})

// The sheet's swatch reader: a canvas ignores fill values it cannot parse and keeps the previous one.
function fakeDom() {
  const node = () => ({ dataset: {}, style: {}, children: [], textContent: '', append(...kids) { this.children.push(...kids) },
    setAttribute() {} })
  let fill = '#000000'
  const context = {
    get fillStyle() { return fill },
    set fillStyle(value) { if (/^#[0-9a-f]{6}$/i.test(value)) fill = value.toLowerCase() },
    clearRect() {}, fillRect() {},
    getImageData: () => ({ data: [1, 3, 5].map(i => parseInt(fill.slice(i, i + 2), 16)).concat(255) }),
  }
  globalThis.window = { LocalhostInspector: { element: (tag, className = '', text) =>
    Object.assign(node(), { tag, className, textContent: text ?? '' }) } }
  globalThis.document = { createElement: () => ({ getContext: () => context }) }
  globalThis.CSS = { supports: () => true }
}

test('an unresolved semantic token never joins an unrelated base swatch row', async () => {
  fakeDom()
  const { colorCards, hexOf } = await import('../scripts/flow/design-system-colors.mjs')
  assert.equal(hexOf('#fcfcfc'), '#fcfcfc')
  assert.equal(hexOf('var(--color-red-500)'), null)
  assert.equal(hexOf('oklch(0.637 0.237 25.331)'), null, 'unparseable for this fake canvas, so not the last swatch')
  const token = (name, values, extra = {}) => ({ id: name, name, type: 'token', category: 'color', values, ...extra })
  const items = [
    token('--color-zinc-25', { light: '#fcfcfc' }),
    token('--color-background', { light: '#fcfcfc' }, { aliasOf: '--background' }),
    token('--color-destructive', { light: 'var(--color-red-500)' }, { aliasOf: '--destructive' }),
    token('--color-success', { light: 'var(--color-emerald-500)' }, { aliasOf: '--success' }),
  ]
  const [, light] = colorCards(items, { selectedId: null, onSelect() {} }, ['light'])
  const rows = light.children.filter(child => child.className === 'ds-color-row').map(row => {
    const [base, pills] = row.children
    return { name: base.children[1].children[0].textContent, value: base.children[1].children[1].textContent,
      tokens: pills.children.map(pill => pill.textContent), unresolved: 'unresolved' in row.dataset }
  })
  assert.deepEqual(rows.find(row => row.name === 'zinc-25').tokens, ['background'])
  assert.deepEqual(rows.find(row => row.tokens.includes('destructive')),
    { name: 'var(--color-red-500)', value: 'Unresolved', tokens: ['destructive'], unresolved: true })
  assert.ok(rows.find(row => row.tokens.includes('success')).unresolved)
})


test('ignores ancestor node_modules outside the workspace and rewrites decimal --alpha()', t => {
  const outer = mkdtempSync(join(tmpdir(), 'tw4-contain-'))
  t.after(() => rmSync(outer, { recursive: true, force: true }))
  mkdirSync(join(outer, 'node_modules/tailwindcss'), { recursive: true })
  writeFileSync(join(outer, 'node_modules/tailwindcss/package.json'), '{"name":"tailwindcss","version":"4.1.0"}')
  writeFileSync(join(outer, 'node_modules/tailwindcss/theme.css'), '@theme { --color-red-500: oklch(63.7% 0.237 25.331); }\n')
  const app = join(outer, 'child-app')
  mkdirSync(join(app, 'src'), { recursive: true })
  writeFileSync(join(app, 'package.json'), '{"name":"child","dependencies":{"tailwindcss":"^4.1.0"}}')
  writeFileSync(join(app, 'src/index.css'), '@import "tailwindcss";\n@theme inline { --color-danger: var(--danger); --color-veil: var(--veil); }\n:root { --danger: var(--color-red-500); --veil: --alpha(#fff / 0.05); }\n')
  const inv = scanTokens(app)
  assert.equal(inv.tokens.some(tk => tk.file === 'tailwindcss/theme.css'), false, 'never reads Tailwind outside workspace boundary')
  assert.equal(inv.tokens.find(tk => tk.name === '--color-danger')?.values?.light, 'var(--color-red-500)')
  assert.equal(inv.tokens.find(tk => tk.name === '--color-veil')?.values?.light, 'color-mix(in oklab, #fff 5%, transparent)')
})

test('a color-mix() token computes every mode its inner variables define', t => {
  const root = fixture(t, {
    'package.json': '{"dependencies":{"tailwindcss":"^4.1.0"}}',
    'src/index.css': `@import "tailwindcss";
@theme inline { --color-hover: var(--hover); --color-ring: color-mix(in oklab, var(--brand) 50%, transparent); }
:root { --brand: #112233; --hover: color-mix(in srgb, var(--brand) 80%, black); }
.dark { --brand: #ddeeff; }`,
  })
  const colors = colorTokens(root)
  assert.deepEqual({ ...colors.get('--color-hover').values }, {
    light: 'color-mix(in srgb, #112233 80%, black)', dark: 'color-mix(in srgb, #ddeeff 80%, black)' })
  assert.deepEqual({ ...colors.get('--color-ring').values }, {
    light: 'color-mix(in oklab, #112233 50%, transparent)', dark: 'color-mix(in oklab, #ddeeff 50%, transparent)' })
})
