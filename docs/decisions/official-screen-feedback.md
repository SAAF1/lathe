# Official-screen feedback lives beside the map and is never dropped by refresh

**Decision.** Marks, reactions and comments on an official mapped screen use the target ID `screen:<frameId>` and live in `screens/<frameId>/marks.json`, the same document and limits as variant marks (128 KB file, 1,000-character comments, 220-character mark notes). The colon keeps the ID apart from every variant ID, so variant storage, IDs and `sketches.json` are unchanged. The store resolves a screen only while it is in `map.json`, or while its file carries a `detached` record. Callsigns are unique across variants, screens and sketches; a screen mark records its photo fingerprint and shows stale after a recapture. `canvas refresh` moves a screen's folder to its new stable ID, merges two old screens that share one identity, and marks a vanished screen `detached` with its old label, route and identity key; a later refresh that captures it again reattaches it. A detached screen refuses new marks but keeps comments, replies and deletes. Official screens have no verdict. Canvas archives pack `screens/`, `sketches.json` and only the pasted images it shows, with the server's own size limits.

**Incident.** Official screens had no feedback storage, so drawings on them were loose sketches that drifted when layout moved. Archive import also refused marks over 64 KB while the server saved up to 128 KB, so an export could succeed and its import fail, and archives left out sketches and pasted images.

**What breaks if reversed.** Keying screens by bare frame ID could collide with a variant ID. Deleting a vanished screen's folder on refresh silently loses user feedback. A tighter import limit than the writer's breaks round-trips again.

**Files**
- `scripts/flow/official-screen-marks.mjs`
- `scripts/flow/variant-marks-io.mjs`
- `scripts/flow/canvas-refresh.mjs`
- `scripts/flow/canvas-archive.py`

**Guarding tests**
- `tests/official-screen-feedback.test.mjs`
