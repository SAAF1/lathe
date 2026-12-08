import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { chromium } from 'playwright'
import { componentMatrixPlugin } from '../../scripts/flow/component-matrix.mjs'

test('componentMatrixPlugin serves virtual entry, renders variants, auto-wraps compound sub-parts in Root, and isolates context errors', async t => {
  const spec = {
    appRoot: '/tmp/demo',
    appRelative: '.',
    projectName: 'demo',
    styleSheets: ['src/theme.css'],
    officialDirs: ['src/components/ui'],
    groups: [
      {
        id: 'button',
        source: 'src/components/ui/button.js',
        components: [
          {
            name: 'Button',
            source: 'src/components/ui/button.js',
            fields: ['children', 'tone'],
            markers: ['button'],
            hasChildren: true,
            cases: [
              { label: 'tone=solid', props: { tone: 'solid' } },
              { label: 'tone=ghost', props: { tone: 'ghost' } },
            ],
          },
          {
            name: 'InternalOnly',
            source: 'src/components/ui/button.js',
            fields: [],
            markers: [],
            hasChildren: false,
            cases: [{ label: 'default', props: {} }],
          },
        ],
      },
      {
        id: 'panel',
        source: 'src/components/ui/panel.js',
        components: [
          {
            name: 'PanelContent',
            source: 'src/components/ui/panel.js',
            fields: ['children'],
            markers: ['panel-content'],
            hasChildren: true,
            cases: [{ label: 'default', props: {} }],
          },
          {
            name: 'BrokenPart',
            source: 'src/components/ui/panel.js',
            fields: [],
            markers: [],
            hasChildren: false,
            cases: [{ label: 'default', props: {} }],
          },
        ],
      },
    ],
  }
  const plugin = componentMatrixPlugin(spec)
  const entryCode = plugin.load(plugin.resolveId('/__inspector-components/entry.js'))
  assert.ok(entryCode.includes('/src/theme.css'))

  // Serve minimal React-compatible ESM shims so the virtual entry runs unmodified in headless Chromium.
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0]
    if (path === '/__inspector-components/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><html><head><script type="importmap">${JSON.stringify({
        imports: { react: '/__shim/react.js', 'react-dom/client': '/__shim/react-dom.js' },
      })}</script></head><body><div id="li-matrix-root"></div><script type="module" src="/__inspector-components/entry.js"></script></body></html>`)
      return
    }
    if (path === '/__inspector-components/entry.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(entryCode.replace("import \"/src/theme.css\";", ''))
      return
    }
    if (path === '/__shim/react.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(`
        let rerender = () => {};
        export function __setRerender(fn) { rerender = fn; }
        const states = []; let cursor = 0;
        export function __resetCursor() { cursor = 0; }
        export function useState(init) {
          const i = cursor++;
          if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
          return [states[i], val => { states[i] = typeof val === 'function' ? val(states[i]) : val; rerender(); }];
        }
        const effects = [];
        export function useEffect(fn, deps) {
          const i = cursor++;
          const prev = effects[i];
          if (!prev || !deps || deps.some((d, j) => d !== prev[j])) { effects[i] = deps; queueMicrotask(fn); }
        }
        export class Component {
          constructor(props) { this.props = props; this.state = {}; }
          setState(patch) { Object.assign(this.state, patch); rerender(); }
        }
        export function createElement(type, props, ...children) {
          return { $$type: type, props: { ...(props || {}), children: children.flat() } };
        }
        export default { Component, useState, useEffect, createElement };
      `)
      return
    }
    if (path === '/__shim/react-dom.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(`
        import { Component, __resetCursor, __setRerender } from 'react';
        const instances = new Map();
        function mount(node, path = '0') {
          if (node == null || typeof node === 'boolean') return document.createTextNode('');
          if (typeof node === 'string' || typeof node === 'number') return document.createTextNode(String(node));
          if (Array.isArray(node)) { const f = document.createDocumentFragment(); node.forEach((n, i) => f.append(mount(n, path + '.' + i))); return f; }
          const { $$type: type, props } = node;
          if (typeof type === 'string') {
            const el = document.createElement(type);
            for (const [k, v] of Object.entries(props)) {
              if (k === 'children' || v === undefined) continue;
              if (k === 'style') Object.assign(el.style, v);
              else if (k === 'className') el.className = v;
              else el.setAttribute(k, String(v));
            }
            (props.children || []).forEach((c, i) => el.append(mount(c, path + '.' + i)));
            return el;
          }
          if (type.prototype instanceof Component) {
            let inst = instances.get(path);
            if (!inst) { inst = new type(props); instances.set(path, inst); } else { inst.props = props; }
            try { return mount(inst.render(), path + '.b'); }
            catch (err) {
              Object.assign(inst.state, type.getDerivedStateFromError?.(err) || {});
              inst.componentDidCatch?.(err);
              try { return mount(inst.render(), path + '.r'); }
              catch (err2) { Object.assign(inst.state, type.getDerivedStateFromError?.(err2) || {}); return mount(inst.render(), path + '.e'); }
            }
          }
          if (type === Object(type) && type.__isContextRoot) {
            window.__inPanel = true;
            try { return mount(type(props), path + '.ctx'); }
            finally { window.__inPanel = false; }
          }
          return mount(type(props), path + '.f');
        }
        export function createRoot(container) {
          return {
            render(tree) {
              const draw = () => { __resetCursor(); container.innerHTML = ''; container.append(mount(tree)); };
              __setRerender(draw);
              draw();
            },
          };
        }
      `)
      return
    }
    if (path === '/src/components/ui/button.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(`
        import React from 'react';
        export function Button({ tone, children }) {
          return React.createElement('button', { 'data-slot': 'button', 'data-tone': tone }, children);
        }
      `)
      return
    }
    if (path === '/src/components/ui/panel.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(`
        import React from 'react';
        export function Panel({ children }) {
          return React.createElement('div', { 'data-panel-root': 'true' }, children);
        }
        Panel.__isContextRoot = true;
        export function PanelContent({ children }) {
          if (!window.__inPanel) throw new Error('PanelContext missing');
          return React.createElement('div', { 'data-slot': 'panel-content' }, children);
        }
        export function BrokenPart() { throw new Error('Needs global app store'); }
      `)
      return
    }
    res.writeHead(404).end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  const browser = await chromium.launch({ headless: true })
  t.after(() => browser.close())
  const page = await browser.newPage()
  await page.goto(origin + '/__inspector-components/?theme=dark', { waitUntil: 'domcontentloaded' })
  const ready = await page.waitForFunction(() => window.__liComponentMatrixReady, undefined, { timeout: 10000 }).then(h => h.jsonValue())
  const info = await page.evaluate(() => ({
    dark: document.documentElement.classList.contains('dark'),
    tones: [...document.querySelectorAll('[data-slot="button"]')].map(el => el.getAttribute('data-tone')),
    recovered: document.querySelectorAll('[data-panel-root] [data-slot="panel-content"]').length,
    isolated: document.querySelectorAll('[data-li-matrix-context]').length,
    skippedInternal: document.querySelectorAll('[data-li-specimen="InternalOnly"]').length,
  }))
  assert.equal(ready.theme, 'dark')
  assert.equal(info.dark, true)
  assert.deepEqual(info.tones, ['solid', 'ghost'])
  assert.equal(info.recovered, 1, 'compound PanelContent auto-recovered inside sibling Panel Root')
  assert.equal(info.isolated, 1, 'BrokenPart safely isolated in CardBoundary')
  assert.equal(info.skippedInternal, 0, 'non-exported helper omitted cleanly')
})
