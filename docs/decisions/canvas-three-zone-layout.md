# The Canvas reads in three zones: task rows, explorations under each row, cross-screen audits at the bottom

**Decision.** Official rows hold only mapped screens. A URL group over 8 screens splits on observed arrows only: a screen with 3 or more direct observed children starts its own row, themed, empty, error and scenario copies follow their base screen and never count, and every row wraps at 8 screens. Maps with no observed arrows, recorded journeys and groups of 8 or fewer stay as they were. Row keys come from stable frame IDs (`path`, `path>hub`, `~2` for a continuation). Rows never split while capture is in flight; they split once when the stream reports capture settled. A split row shows a `From <parent>` link because arrows only join screens in one row. Explorations anchored to one screen sit in a lane right under that screen's row; a section whose gathered screens name 2 or more distinct `sourceFrame` IDs goes to the bottom audit zone. Only the paired proposal comparison stays beside its screen. Sections keep their expand/collapse state; nothing collapses by default. Sketches saved on a shifted board record `anchorFrame` (a screen ID or `null`) with coordinates against the reference layout so Undo and reload never guess the wrong screen; legacy sketches without `anchorFrame` map from the pre-split layout. Clearing a filter opens the focused card's collapsed sections and keeps it at the same place on screen.

**Incident.** On Lathe-in-Lathe all 31 screens stretched into one ribbon at 3% Fit zoom, and audit sections sat between official screens. Fixed-coordinate sketches stranded or jumped across Undo and reload whenever rows split or lanes expanded.

**What breaks if reversed.** Counting descendants or state copies makes false hubs and one-screen rows. Splitting mid-stream reshuffles rows under the user. Dropping `anchorFrame` makes Undo and reload guess the nearest screen and jump free sketches into lanes or neighboring rows. Moving single-anchor sections to the bottom detaches them from their screen.

**Files**
- `scripts/flow/flow-rows.mjs`
- `scripts/flow/render-frames.mjs`
- `scripts/flow/workspace.mjs`
- `scripts/flow/sketch-anchors.mjs`
- `scripts/flow/sketch-store.mjs`
- `scripts/flow/recorded-test-assets.mjs`

**Guarding tests**
- `tests/browser/canvas-three-zone-layout.test.mjs`
- `tests/browser/canvas-section-summary.test.mjs`
- `tests/browser/workbench-deep-map.test.mjs`
