import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { detectStyling, resolveTokens, scanTokens } from '../scripts/flow/token-inventory.mjs'

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'li-token-inventory-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(file)), { recursive: true })
    writeFileSync(join(root, file), typeof content === 'string' ? content : JSON.stringify(content))
  }
  return root
}

const shadcn = fileURLToPath(new URL('../designs/shadcn-admin/', import.meta.url))
const cli = fileURLToPath(new URL('../scripts/flow/token-inventory.mjs', import.meta.url))

test('shadcn CSS graph preserves semantic bindings, recipes and only authored spacing steps', () => {
  const scan = scanTokens(shadcn)
  assert.deepEqual(scan.styling, { tailwind: { major: 4 }, mui: null, directApply: 'tailwind' })
  assert.deepEqual(scan.entries, ['src/styles/index.css'])
  assert.deepEqual(scan.cssFiles, ['src/styles/index.css', 'src/styles/theme.css'])
  const colors = scan.tokens.filter(t => t.category === 'color')
  assert.equal(colors.length, 31)
  assert.ok(colors.every(t => t.proof.alias === t.name && t.name.startsWith('--color-') && t.proof.var === t.name.replace('--color-', '--')))
  const primary = colors.find(t => t.name === '--color-primary')
  assert.equal(primary.values.light, 'oklch(0.208 0.042 265.755)')
  assert.equal(primary.values.dark, 'oklch(0.929 0.013 255.508)')
  assert.deepEqual(scan.tokens.filter(t => t.category === 'spacing').map(t => t.name),
    [1, 2, 3, 4, 6, 8].map(n => '--space-' + n))
  const recipes = scan.tokens.filter(t => t.kind === 'recipe')
  assert.deepEqual(recipes.map(t => t.name), ['--text-body', '--text-page-title'])
  assert.ok(recipes.every(t => Object.keys(t.fields).length === 5))
  assert.equal(scan.tokens.find(t => t.name === '--font-inter').proof, null)
  assert.deepEqual(scan.unresolved, [])
})

test('allowed list joins only confirmed decisions, including phase-out replacement', () => {
  const inventory = scanTokens(shadcn)
  const colors = inventory.tokens.filter(t => t.category === 'color')
  const tokens = ['use', 'phase-out', 'ignore'].map((verdict, i) => ({ id: colors[i].id, verdict,
    ...(i === 1 && { replaceWith: colors[0].id }) }))
  for (const list of [undefined, [], { confirmed: true, tokens: [] }, { confirmed: false, tokens }]) {
    const result = resolveTokens(inventory, list)
    assert.deepEqual(result.status, { color: 'not-set-up', spacing: 'not-set-up', typography: 'not-set-up' })
    assert.ok(result.tokens.every(t => t.verdict === 'decide-later'))
  }
  const result = resolveTokens(inventory, { confirmed: true, tokens })
  assert.deepEqual(result.status, { color: 'set-up', spacing: 'not-set-up', typography: 'not-set-up' })
  assert.deepEqual(result.tokens.slice(0, 4).map(t => t.verdict), ['use', 'phase-out', 'ignore', 'decide-later'])
  assert.equal(result.tokens[1].replaceWith, colors[0].id)
  assert.ok(inventory.tokens.every(t => !Object.hasOwn(t, 'verdict')))
})

test('Tailwind 3 config stays inert, reports dynamic branches, resolves bare channels per mode', t => {
  const root = fixture(t, {
    'package.json': { dependencies: { tailwindcss: '~3.4.0' } },
    'app.css': "@tailwind base; @tailwind utilities; @import './tokens.css';",
    'tokens.css': ":root { --brand: 120 50% 40%; --accent: 1 2 3 } [data-theme='dark'] { --brand: 60 40% 30% }",
    'tailwind.config.js': `process.exit(1); throw Error('executed');
      module.exports = {theme: {spacing: {gutter: '2rem'}, extend: {
        colors: {brand: 'hsl(var(--brand))', accent: 'rgb(var(--accent))', mystery: () => window.color, [unknown()]: 'red'},
        fontSize: {hero: ['2rem', {lineHeight: '1'}]} }}}`,
  })
  const first = execFileSync(process.execPath, [cli, root, '--json'])
  assert.deepEqual(first, execFileSync(process.execPath, [cli, root, '--json']))
  const scan = JSON.parse(first)
  assert.deepEqual(scan.styling, { tailwind: { major: 3 }, mui: null, directApply: 'tailwind' })
  const token = name => scan.tokens.find(t => t.name === name)
  assert.deepEqual(token('brand').values, { light: 'hsl(120 50% 40%)', dark: 'hsl(60 40% 30%)' })
  assert.deepEqual(token('accent').proof, { var: '--accent' })
  assert.equal(token('accent').values.light, 'rgb(1 2 3)')
  assert.deepEqual(token('hero').value, ['2rem', { lineHeight: '1' }])
  assert.equal(token('gutter').value, '2rem')
  assert.equal(token('mystery'), undefined)
  assert.equal(scan.unresolved.length, 2)
  const baseOnly = fixture(t, { 'package.json': { dependencies: { tailwindcss: '^3.4.0' } }, 'app.css': '@tailwind base;' })
  assert.equal(scanTokens(baseOnly).styling.directApply, null)
})

test('workspace MUI theme resolves through app aliases, local imports, spreads and CSS palette aliases', t => {
  const root = fixture(t, {
    'package.json': { workspaces: ['apps/*', 'packages/*'], dependencies: { '@mui/material': '^5.15.0', tailwindcss: '^3.4.0' } },
    'apps/demo/package.json': {},
    'apps/demo/tsconfig.json': { compilerOptions: { paths: { '@ui/*': ['../../packages/ui/*'] } } },
    'apps/demo/main.tsx': "import { theme } from '@ui/theme'; export default theme",
    'packages/ui/theme.tsx': `import { extendTheme as extend } from '@mui/material/styles';
      import { colors } from './colors'; throw Error('executed');
      export const theme = extend({cssVarPrefix:'demo', colorSchemes: { dark: {palette: {
        primary: {...colors, main: colors[400]}, background: {default: 'var(--demo-palette-primary-400)'} } } },
        spacing: 4, typography: {button: {fontWeight: 600}} } satisfies ThemeOptions)`,
    'packages/ui/colors.js': "export const colors = {400:'#678'} as const",
    'apps/demo/style.css': '/* @tailwind base; */ .card { content: "@import \'tailwindcss\'"; }',
    'packages/ui/other.css': '@tailwind utilities;',
  })
  const app = join(root, 'apps/demo')
  const scan = scanTokens(app)
  assert.deepEqual(detectStyling(app), { tailwind: { major: 3 }, mui: { major: 5, cssVariables: true }, directApply: null })
  assert.equal(scan.themes[0].cssVarPrefix, 'demo')
  assert.deepEqual(scan.ramps.map(r => r.name), ['colors'])
  const token = name => scan.tokens.find(t => t.name === name)
  for (const name of ['primary.main', 'background.default']) {
    assert.equal(token(name).modes.dark.aliasOf, 'colors.400')
    assert.equal(token(name).modes.dark.value, '#678')
  }
  assert.equal(token('primary.main').proof.var, '--demo-palette-primary-main')
  assert.deepEqual(token('button').fields, { fontWeight: 600 })
  assert.equal(token('spacing').value, 4)
  assert.deepEqual(scan.unresolved, [])
})

test('CSS entry, relative imports, semantic spacing and inline literal evidence stay scoped', t => {
  const root = fixture(t, {
    'package.json': { devDependencies: { tailwindcss: '^4' } },
    'components.json': { tailwind: { css: 'src/style.css' } },
    'src/style.css': "@import 'tailwindcss'; @import './vars.css'; @theme inline {--text-2xs: 0.6875rem}",
    'src/vars.css': `@import './style.css';
      @theme { --spacing: .25rem; --font-sans: Arial; }
      :root { --sidebar-content-inset: 1rem; --sidebar-control-gap: .5rem; --glass-blur: 3px;
        --workspace-topbar-height: 2rem; --z-sheet: 46; }
      [data-theme="compact"] {--sidebar-content-inset: .5rem}`,
    'unrelated.css': "@theme {--color-unrelated: red}",
  })
  const scan = scanTokens(root)
  assert.deepEqual(scan.cssFiles, ['src/style.css', 'src/vars.css'])
  assert.deepEqual(scan.tokens.filter(t => t.category === 'spacing').map(t => t.name),
    ['--spacing', '--sidebar-content-inset', '--sidebar-control-gap'])
  const inset = scan.tokens.find(t => t.name === '--sidebar-content-inset')
  assert.equal(inset.values.compact, '.5rem')
  assert.equal(scan.tokens.find(t => t.name === '--text-2xs').proof, null)
  assert.deepEqual(scan.tokens.find(t => t.name === '--font-sans').proof, { var: '--font-sans' })
})

test('MUI typography evaluates arithmetic and pxToRem and keeps base fields when a responsive spread is unresolved', t => {
  const root = fixture(t, {
    'package.json': { dependencies: { '@mui/material': '^7.0.0' } },
    'src/theme.ts': `import { createTheme } from '@mui/material/styles';
      import { pxToRem, responsiveFontSizes, unknownPalette } from 'helpers';
      export const theme = createTheme({
        palette: { primary: { main: '#111111' }, ...unknownPalette },
        typography: {
          h1: { fontWeight: 800, lineHeight: 80 / 64, fontSize: pxToRem(40), ...responsiveFontSizes({ lg: 64 }) },
          body2: { fontSize: pxToRem(14), lineHeight: 22 / 14 },
        },
      })`,
    'src/custom-rem.ts': `import { createTheme } from '@mui/material/styles';
      const pxToRem = (n: number) => n / 10 + 'rem';
      export const customTheme = createTheme({ typography: { h6: { fontSize: pxToRem(40) } } })`,
  })
  const scan = scanTokens(root)
  const h1 = scan.tokens.find(t => t.name === 'h1')
  const body2 = scan.tokens.find(t => t.name === 'body2')
  const h6 = scan.tokens.find(t => t.name === 'h6')
  assert.equal(scan.tokens.find(t => t.name === 'primary.main'), undefined, 'unresolved spread still clears non-typography objects')
  assert.deepEqual(h1.fields, { fontWeight: 800, lineHeight: 1.25, fontSize: '2.5rem' })
  assert.deepEqual(body2.fields, { fontSize: '0.875rem', lineHeight: 1.5714 })
  assert.deepEqual(h6.fields, {}, 'a locally shadowed pxToRem is not assumed to use a 16px base')
})
