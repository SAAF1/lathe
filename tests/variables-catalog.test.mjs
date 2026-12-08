import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { authoringStyles, discoverVariablesCatalog } from '../variables-catalog.mjs'

test('discovers public theme declarations around nested rules without promoting local colors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'variables-catalog-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'theme.css'), `
    @import "tailwindcss";
    @layer base {
      html, :root { --ink: black; }
    }
    @theme inline {
      --color-ink: var(--ink);
      @keyframes pulse {
        from { --color-animation: red; }
      }
      --spacing-panel: calc(4 * var(--spacing));
    }
    .component {
      color: #f06;
      --color-local: red;
      & :root { --color-nested: blue; }
    }
    :is(.compact, :root, .wide) { --color-selector-list: purple; }
    @scope (.feature) { :root { --color-scoped: green; } }
  `)

  const catalog = await discoverVariablesCatalog(root)
  assert.deepEqual(catalog.colorCatalog, { names: ['--ink'], source: 'theme.css', aliases: { '--ink': '--color-ink' } })
  assert.deepEqual(catalog.spacingCatalog, { names: ['--spacing-panel'], source: 'theme.css' })
})

test('partial registration preserves discovery and the registered category’s owner', async t => {
  const root = await mkdtemp(join(tmpdir(), 'variables-catalog-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const spacing = { source: 'layout.css', css: ':root { --space-sm: 4px; }', names: ['--space-sm'] }
  await writeFile(join(root, spacing.source), spacing.css)
  await writeFile(join(root, 'palette.css'), ':root { --color-ink: black; --space-foreign: 7px; }')
  const catalog = await discoverVariablesCatalog(root, { spacingCatalog: spacing })
  assert.deepEqual(catalog.colorCatalog, { names: ['--color-ink'], source: 'palette.css' })
  assert.deepEqual(catalog.spacingCatalog, { names: ['--space-sm'], source: 'layout.css' })
})

test('authoring returns the registered styles and the utility that binds the entire recipe', async t => {
  const root = await mkdtemp(join(tmpdir(), 'authoring-styles-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fields = ['font-family', 'font-size', 'font-weight', 'line-height', 'letter-spacing']
  await writeFile(join(root, 'theme.css'), ':root { --space-small: 8px; --space-extra: 7px; --color-ink: black;' +
    fields.map(field => '--text-body-' + field + ': initial;').join('') + ' }')
  await writeFile(join(root, 'type.css'), '@utility body-copy {' +
    fields.map(field => field + ': var(--text-body-' + field + ');').join('') + '}')
  const styles = await authoringStyles(root, { spacing: { source: 'theme.css', names: ['--space-small'] } })
  assert.deepEqual(styles.spacing[0].tokens, ['--space-small'])
  assert.deepEqual(styles.typography[0].utility, { className: 'body-copy', source: 'type.css' })
  assert.deepEqual(styles.colors[0].tokens, ['--color-ink'])
})

test('parses nested CSS blocks, @theme inline aliases, and atomic typography scales while excluding local vars', async t => {
  const root = await mkdtemp(join(tmpdir(), 'variables-nested-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'index.css'), `
    @layer base {
      :root {
        --background: oklch(99% 0 0);
        --primary: #112233;
        --z-modal: 50;
        @variant dark {
          --background: #000;
        }
      }
    }
    @theme {
      --font-sans: Inter, sans-serif;
    }
    @theme inline {
      --text-xs: 0.75rem;
      --text-xs--line-height: 1rem;
      --spacing-seam: 15px;
      --color-primary: var(--primary);
      --color-border: var(--contrast-border);
      --color-override: var(--primary);
      --color-override: #445566;
      @keyframes pulse { from { opacity: 1; } to { opacity: 0; } }
    }
    @layer base {
      @theme { --color-nested-theme: red; }
    }
    @layer-private base {
      :root { --color-fake-layer: red; }
    }
    .escaped\\{ { --color-bad: red; }
    .foo\\, :root { --color-escaped-comma: red; }
    :root[data-theme="dark"] {
      --accent-dark: var(--missing, rgb(1 2 3));
      --color-bad name: red;
    }
    .widget { --color-rogue: #ff0000; --space-rogue: 99px; }
  `)
  const catalog = await discoverVariablesCatalog(root)
  assert.deepEqual(catalog.colorCatalog.names, ['--accent-dark', '--background', '--color-border', '--color-override', '--primary'])
  assert.deepEqual(catalog.colorCatalog.aliases, { '--primary': '--color-primary', '--color-border': '--contrast-border' })
  assert.deepEqual(catalog.spacingCatalog.names, ['--spacing-seam'])
  assert.deepEqual(catalog.typographyScale, {
    families: ['--font-sans'],
    sizes: [{ name: '--text-xs', lineHeight: '--text-xs--line-height' }],
  })
})

test('registering one role excludes its sibling and the sibling’s public alias', async t => {
  const root = await mkdtemp(join(tmpdir(), 'explicit-roles-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const css = ':root { --brand: blue; --experiment: red } @theme inline { --color-experiment: var(--experiment) }'
  await writeFile(join(root, 'theme.css'), css)
  const { colorCatalog } = await discoverVariablesCatalog(root, { colorCatalog: { source: 'theme.css', names: ['--brand'], css } })
  assert.deepEqual(colorCatalog, { source: 'theme.css', names: ['--brand'] })
})
