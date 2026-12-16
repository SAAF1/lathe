# Sketches keep their own storage and session Undo; Cmd+Z follows the side edited last

**Decision.** Canvas sketches stay in `sketches.json`, separate from the app edit journal that feeds code promotion. Sketch Undo is a session-only stack of whole-sketch snapshots recorded in `commit()`, so one user action is one step; each Undo saves a new revision through the normal save path with the original IDs and callsigns. Nothing is added to `sketches.json`. The dock's `data-undo-domain` records whether a sketch or an app edit was saved last, and Cmd+Z / Ctrl+Z on the canvas, in the Inspector panel or in the app follows it. An empty sketch history announces "Nothing left to undo on the sketch." and never runs app Undo; an app Undo never touches sketches. Text fields keep native Undo.

**Incident.** Panel Cmd+Z always clicked app Undo. After an app edit and a sketch Width change, Cmd+Z left the sketch alone and silently reverted the saved app edit.

**What breaks if reversed.** Merging sketches into the journal would send drawings into code promotion and its validation. Falling through when one side is empty reverts changes the user is not looking at. Storing history in `sketches.json` breaks its strict field check and older files.

**Files**
- `scripts/flow/sketch-history.mjs`
- `scripts/flow/sketch.mjs`
- `extension/shortcuts.js`
- `extension/inspector.js`

**Guarding tests**
- `tests/browser/sketch-undo.test.mjs`
- `tests/browser/layout-interactions.test.mjs`
