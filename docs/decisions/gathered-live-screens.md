# Gathered screens move the one live app instead of copying it

**Decision.** `canvas.mjs gather` files already-mapped screens under a section as flow steps whose `sourceFrame` names the map screen. A gathered step has no `preview/` build, preview server, port or journal. At rest it shows the map's own desktop photo files (`file`, `midFile`, `rev`, plus `sharpFile` for Grid). Opening it moves the single existing `#app-preview` over the card (`liveStep` in `workspace.mjs`), set only after activation finishes. Regular clicks inside stay blocked by `lockAppClick`, exactly as on the map; Command-click selects an element and edits go to the real app's journal. Each card says "Live screen · edits real app", "Photo only" or "Screen no longer in this map". Hover never moves the live app off a gathered card. While live, the card's highlight marks float in `#live-step-marks` above `#app-preview` so boxes never disappear behind the iframe, clicking a mark wakes the live screen and syncs/scrolls the Feedback rail to its section and comment, and holding Command lets clicks pass through marks to inspect the underlying element. A drawing tool, the Grid lens, a collapsed or unfocused section, or removing the step returns the card to its photo. `gather` refuses unknown, recorded, pending, gap and component-matrix screens, more than 24 steps, and duplicate keys; `attach-source` refuses gathered flows. Refresh remaps every `sourceFrame` and keeps a vanished screen as kept history. A gathered photo's `rev` is a SHA-256 of its files' contents, so copying a canvas keeps marks fresh (marks saved before this change used inode/mtime and display as stale once until updated); a stale mark stays visible as "Photo changed — check this mark", never hidden. A gather box may name a `find` query instead of a `rect`; it resolves only against `positions/<frameId>.json` whose `photoHash` equals the SHA-256 of the screen's current desktop photo, and gather refuses a missing, stale, empty or ambiguous find rather than guess. Positions files stay local: never served by `serve.mjs`, never packed by an export.

**Incident.** Review of the plan to put several states of one route side by side: a rebuilt `preview/` copy per screen would start a server and journal for each, edits would land in an isolated copy that looks like the real app, and a second live iframe would double the app's network and socket traffic.

**What breaks if reversed.** Thousands of screens would start thousands of preview servers; edits on a gathered card would silently miss the real journal; unlocking clicks would let an opened screen press real app buttons; a photo-only edge state would claim to be live.

**Files**
- `scripts/flow/gathered-steps.mjs`
- `scripts/flow/canvas-gather.mjs`
- `scripts/flow/capture-positions.mjs`
- `scripts/flow/variant-review-marks.mjs`
- `scripts/flow/gathered-frame.mjs`
- `scripts/flow/workspace.mjs`
- `scripts/flow/canvas-preview.mjs`
- `scripts/flow/canvas-refresh.mjs`
- `scripts/flow/canvas-archive.py`

**Guarding tests**
- `tests/gathered-flow.test.mjs`
- `tests/capture-positions.test.mjs`
- `tests/browser/gathered-live.test.mjs`
