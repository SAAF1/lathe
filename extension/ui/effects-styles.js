(() => {
  const ui = window.LocalhostInspector
  ui.effectsStyles = `
    .li-effects-section > h2 { height: 40px; }
    .li-effects-section[data-effects-empty] > h2 { color: var(--li-muted); }
    .li-effects-section .li-body { gap: var(--li-gap); }
    .li-effect-row {
      display: grid; grid-template-columns: 24px minmax(0, 128px) 24px 24px;
      column-gap: 4px; align-items: center; height: var(--li-field-height); max-width: 216px;
    }
    .li-effect-row > .li-select {
      width: 100%; padding-inline: 7px 5px; color: var(--li-text);
    }
    .li-effect-row > .li-select > .li-icon { width: 12px; flex-basis: 12px; color: var(--li-muted); }
    .li-effect-row > .li-select:focus-within { outline: none; }
    .li-effect-row > .li-select:focus-visible { outline: 1px solid var(--li-active); outline-offset: 1px; }
    .li-effect-row button > .li-icon { pointer-events: none; }
    .li-effect-visibility { transform: translateX(4px); }
    .li-effect-row > :last-child { transform: translateX(4px); }
    .li-effect-row[data-effect-hidden] > :is(.li-effect-settings, .li-select) { color: var(--li-muted); }
    .li-effect-row > :is(.li-effect-settings, .li-select)[aria-expanded="true"] {
      background: var(--li-control-selected-surface); color: var(--li-control-selected-icon);
      border-color: var(--li-active);
    }
    .li-effect-row > :is(.li-effect-settings, .li-select):disabled { color: var(--li-disabled); }
    .li-effect-menu { width: 192px; max-width: calc(100vw - 16px); min-width: 0; }
    .li-effect-menu .li-menu-check { margin-inline-start: auto; }
    .li-effect-menu .li-menu-option:disabled:hover { background: transparent; }
    .li-effect-hidden-label { color: var(--li-muted); font-size: 11px; line-height: 15px; margin-bottom: -4px; }
    .li-effect-notice {
      max-width: 216px; padding: 7px 8px; border-radius: var(--li-radius);
      background: var(--li-field); color: var(--li-muted); overflow-wrap: anywhere;
    }
    .li-effect-notice strong { color: var(--li-text); font-weight: 600; }
    .li-effect-notice code { display: block; font-size: 10px; line-height: 15px; color: var(--li-text); }
    .li-effects-popup {
      width: var(--li-panel-width); max-width: calc(100vw - 16px); padding: 0;
      box-shadow: 0 8px 20px var(--li-shadow), 0 2px 6px var(--li-shadow);
    }
    .li-effect-popup-header {
      height: 40px; border-bottom: 1px solid var(--li-border); padding: 0 var(--li-gap) 0 var(--li-inset);
      display: flex; justify-content: space-between; align-items: center;
    }
    .li-effect-popup-header > .li-select {
      width: auto; padding: 0 4px 0 0; border: 0; color: inherit; background: transparent; font-weight: 600;
    }
    .li-effect-popup-header > .li-select:hover { background: var(--li-field); }
    .li-effect-popup-header > .li-select:focus:not(:focus-visible) { outline: none; }
    .li-effect-form {
      display: grid; grid-template-columns: 72px minmax(0, 1fr); row-gap: var(--li-gap);
      align-items: center; padding: var(--li-inset);
    }
    .li-effect-form > span, .li-effect-percent { color: var(--li-muted); }
    .li-effect-form .li-field { width: 100%; min-width: 0; }
    .li-effect-form .li-field.li-effect-color { padding: 0; gap: 0; }
    .li-effect-color .li-swatch {
      background-image: linear-gradient(90deg, var(--li-effect-swatch-solid) 50%, transparent 50%),
        linear-gradient(var(--li-effect-swatch-alpha), var(--li-effect-swatch-alpha)),
        repeating-conic-gradient(var(--li-surface) 0 25%, var(--li-swatch) 0 50%);
      background-size: auto, auto, 6px 6px;
    }
    .li-effect-color .li-color-swatch-trigger:focus-visible { outline-offset: -1px; }
    .li-effect-color input#control-effect-opacity {
      width: 22px; flex: none; text-align: right; border-inline-start: 1px solid var(--li-surface);
    }
    .li-effect-percent { flex: 0 0 16px; padding-left: 2px; }
    .li-effects-popup > .li-solid-color { border-top: 1px solid var(--li-border); }
  `
})()
