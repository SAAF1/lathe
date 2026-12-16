# Gathered screens move the one live app instead of copying it

**Decision.** `canvas.mjs gather` files already-mapped screens under a section as flow steps whose `sourceFrame` names the map screen. A gathered step has no `preview/` build, preview server, port or journal. At rest it shows the map's own desktop photo files (`file`, `midFile`, `rev`, plus `sharpFile` for Grid). Opening it moves the single existing `#app-preview` over the card (`liveStep` in `workspace.mjs`), set only after activation finishes. Regular clicks inside stay blocked by `lockAppClick`, exactly as on the map; Command-click selects an element and edits go to the real app's journal. Each card says "Live screen · edits real app", "Photo only" or "Screen no longer in this map". Hover never moves the live app off a gathered card. A drawing tool, a mark selection, the Grid lens, a collapsed or unfocused section, or removing the step returns the card to its photo. `gather` refuses unknown, recorded, pending, gap and component-matrix screens, more than 24 steps, and duplicate keys; `attach-source` refuses gathered flows. Refresh remaps every `sourceFrame` and keeps a vanished screen as kept history.

**Incident.** Review of the plan to put several states of one route side by side: a rebuilt `preview/` copy per screen would start a server and journal for each, edits would land in an isolated copy that looks like the real app, and a second live iframe would double the app's network and socket traffic.

**What breaks if reversed.** Thousands of screens would start thousands of preview servers; edits on a gathered card would silently miss the real journal; unlocking clicks would let an opened screen press real app buttons; a photo-only edge state would claim to be live.

**Files**
- `scripts/flow/gathered-steps.mjs`
- `scripts/flow/canvas-gather.mjs`
- `scripts/flow/gathered-frame.mjs`
- `scripts/flow/workspace.mjs`
- `scripts/flow/canvas-preview.mjs`
- `scripts/flow/canvas-refresh.mjs`
- `scripts/flow/canvas-archive.py`

**Guarding tests**
- `tests/gathered-flow.test.mjs`
- `tests/browser/gathered-live.test.mjs`
