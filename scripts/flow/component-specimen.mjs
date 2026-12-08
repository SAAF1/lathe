// One component's variants as a small live page, served by the project's own Vite server.
// The Design System Sheet shows it in a component card; the full matrix shares the same runtime.
import { specimenPage } from './component-specimen-page.mjs'

export const SPECIMEN_PATH = '/__inspector-components/specimen'
export const SPECIMEN_ENTRY = '/__inspector-components/specimen.js'

// parts: true composes the family's standard shape from the parts the file exports (Card > CardHeader…).
export function specimenUrl(source, name, { parts = false } = {}) {
  return SPECIMEN_PATH + '?source=' + encodeURIComponent(source) + '&name=' + encodeURIComponent(name) + (parts ? '&parts=1' : '')
}

// Browser code shared by the matrix and specimen entries: error isolation, compound roots and one case.
export const specimenRuntime = `
class CardBoundary extends Component {
  constructor(props) { super(props); this.state = { error: null, triedRoot: false }; }
  static getDerivedStateFromError(error) { return { error: String(error?.message || error) }; }
  componentDidCatch() {
    if (!this.state.triedRoot && this.props.Root && !this.props.quiet) {
      this.setState({ error: null, triedRoot: true });
    }
  }
  render() {
    // A quiet boundary (the sheet's specimens) renders nothing, so the card falls back to No preview.
    if (this.state.error && this.props.quiet) return null;
    if (this.state.error) {
      return React.createElement('span', {
        'data-li-matrix-context': 'true',
        title: this.state.error,
        style: { fontSize: 11, color: '#6b7280', background: 'rgba(128,128,128,0.08)', border: '1px dashed rgba(128,128,128,0.3)', borderRadius: 6, padding: '4px 8px' },
      }, 'Requires parent context');
    }
    if (this.state.triedRoot && this.props.Root) {
      return React.createElement(this.props.Root, { defaultOpen: true }, this.props.children);
    }
    return this.props.children;
  }
}

function isComponent(value) {
  return typeof value === 'function' || Boolean(value && typeof value === 'object' && '$$typeof' in value);
}

function findGroupRoot(comp, mod) {
  if (!mod) return null;
  const candidates = Object.keys(mod).filter(k => k !== comp.name && /^[A-Z]/.test(k) && comp.name.startsWith(k));
  candidates.sort((a, b) => b.length - a.length);
  for (const key of candidates) if (isComponent(mod[key])) return mod[key];
  return null;
}

function renderCase(comp, Target, Root, item, text) {
  const props = { ...item.props };
  const child = text ?? (comp.hasChildren || /Button|Badge|Label|Alert|Chip|Tab|Link/i.test(comp.name) ? (item.label === 'default' ? comp.name : item.label) : undefined);
  return React.createElement(CardBoundary, { Root },
    child !== undefined ? React.createElement(Target, props, child) : React.createElement(Target, props));
}
`

export function specimenEntryCode(spec) {
  const cssImports = spec.styleSheets.map(sheet => `import ${JSON.stringify('/' + sheet.replace(/^\/+/, ''))};`).join('\n')
  // Only listed components can be requested; the page never imports an arbitrary path.
  const components = spec.groups.flatMap(group => group.components.map(comp => ({
    name: comp.name, source: comp.source, hasChildren: comp.hasChildren, cases: comp.specimenCases ?? comp.cases,
  })))
  return `
import React, { Component, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
${cssImports}

const COMPONENTS = ${JSON.stringify(components)};
${specimenRuntime}
${specimenPage}`
}
