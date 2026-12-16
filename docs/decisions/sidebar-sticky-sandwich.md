# With several flows, Layers drills into one flow between two pinned flow lists

**Decision.** Layers starts as an overview of one-line flow rows (no status dots or ages). Choosing a flow drills into it: one `role="tree"` holds three native scrollers (`tabindex="-1"`, `overscroll-behavior: none`): earlier flows up to the open one resting at their end (64px, 32px under a 256px Layers area), the open flow's layers, and later flows plus sketches resting at their start. No `position: sticky` and no wheel forwarding. Only the middle rows are virtualized past 80. The tree and scrollers persist across repaints, and top, middle (per flow) and bottom positions are restored after the panel detaches on a screen switch. The open flow is effective as Flows-menu preview, then Command-hover, then the chosen flow; `outline.flowKey` alone never drills in. The choice is not saved. One flow, a section filter and Design System layers keep the single tree. Continuation rows carry `continues` and rejoin their flow in the sidebar.

**Incident.** Fifty mapped flows of 40 screens listed 250 expanded flow rows and thousands of screens in one scroller, so the user lost the outer flow list while working in one flow.

**What breaks if reversed.** Rebuilding the scrollers on paint resets scroll on every app mutation. Splitting keys on `~` breaks URLs that contain it. Inferring the open flow from `outline.flowKey` drills into the first flow on load. Counting all rows for virtualization breaks index conversion and keyboard order. A second tabbable row breaks the single Tab stop.

**Files**
- `scripts/flow/workspace-layer-sandwich.mjs`
- `scripts/flow/workspace-layers.mjs`
- `scripts/flow/workspace-layers.css`
- `scripts/flow/flow-rows.mjs`
- `scripts/flow/workspace.mjs`

**Guarding tests**
- `tests/browser/sidebar-sticky-sandwich.test.mjs`
- `tests/browser/flow-canvas.test.mjs`
