# Filters keep their source screens and the camera still; a quiet pill lists a screen's explorations

**Decision.** A filter keeps its official source screens visible: the section's anchor plus every `sourceFrame` of its gathered steps get `data-focus-root`, stay mounted, keep their Comment marks, and still take `C`; every other screen stays hidden and refuses comments. The live app stays over a visible source screen when it is the active one, and is hidden otherwise unless a gathered card is live. Filtering never moves saved positions or `map.json`. One `holdCamera` helper keeps a chosen card at the same place on screen across a relayout (`changeView`, filter enter and clear). Filtering from a screen's pill, its popover icon, or a section focus icon keeps that card still (under 2 px) when at least one exploration is already in view, and fits the screen plus its explorations otherwise; filtering from the queue or Zoom Fit uses the same helper (an audit's sources span many rows, so they stay visible but are not fitted). Clearing anchors the selected or live card (variant or source screen), else the visible card nearest the middle, opening collapsed rows so it never hides; it never opens a live screen. Each official screen with lane explorations gets one `N versions` pill in a single layer on `#map` (never inside the `.flow-frame` button), counter-scaled with `--map-scale` and hidden below 10% zoom. Its popover lists only name and age (`2h`) under a muted `Variants` label with one icon-only `Filter in place` button: no dots, dividers, authors or footers, and a 240 px scrolling list. Clicking the pill filters to the screen's first lane section; a row filters in place, selects that exploration, and pans unless it already fits fully in view.

**Incident.** Filtering hid the very screen the explorations were made from, fitted the camera so the board jumped, and clearing jumped again; finding a screen's explorations meant scanning the lanes by eye.

**What breaks if reversed.** Hiding sources again loses the screen the explorations answer and its comments. Fitting on every filter or clear makes the board jump under the pointer. Nesting the pill inside `.flow-frame` puts a button in a button. A pill on every screen adds thousands of nodes to large boards.

**Files**
- `scripts/flow/screen-explorations.mjs`
- `scripts/flow/workspace.mjs`
- `scripts/flow/workspace.css`
- `scripts/flow/canvas-screen-marks.mjs`
- `scripts/flow/render-frames.mjs`

**Guarding tests**
- `tests/browser/filter-camera-popover.test.mjs`
- `tests/browser/canvas-three-zone-layout.test.mjs`
