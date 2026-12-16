# Frames replay live only where a write cannot reach real data

**Decision.** Every mapped frame, not only a recipe, is write-gated: one whose capture saw a write (`writeCount > 0`, a recipe's non-GET requests, an unreadable count) or that is marked `liveAllowed: false` replays live in the Canvas only in declarative sandbox mode (`sandboxActive` in map.json), where each session writes to its own disposable stub store. On real data and on a non-sandbox synthetic backend (`syntheticData`, possibly a stateful local fake DB) it stays a screenshot with a plain notice. Beyond that gate, a recipe (a frame that fills, selects or checks, starts on another route, or came from the gap compiler) replays live only under synthetic or sandbox data, or after its guarded verification sent no write and no non-hot-reload WebSocket message (including a 2.5 s autosave settle window); a sign-in recipe without synthetic data and any recipe whose step loads a new document stay screenshots. Hover, Command-hover and fill-canvas hover included, may stage a frame's route but never run its steps, before or after the Inspector attaches; steps run only on a click. Recipes never use the live-page SPA reuse path; focus returns to the Canvas after every step and real input stops the replay. A dev-server reload mid-replay is retried once, only with synthetic/sandbox data. Capture helpers treat a GraphQL POST as a read only when every operation parses as a query (a mutation, subscription or unreadable body is a write), block same-origin post-click GETs to sign-out or destructive paths, and pass only bundler hot-reload sockets. Capture keeps counting writes for up to 2.5 s after a click (stopping on the first write) and keys ignored load-time writes by method, path, query and body. Known limits: writes delayed beyond 2.5 s and WebSocket clients that wait for a server reply before sending (such as socket.io) still record 0 during capture. The compiler sees only Lathe-chosen app source (no env files, dotfiles, seeds, tests, fixtures or mocks), receives its prompt over stdin with route IDs scrubbed, runs only with `--recipes` under synthetic or sandbox data, and never under `INSPECTOR_NO_AI=1`; committed recipes need the same one-time approval as committed commands.

**Incident.** Gate-1 review of the Stage 3 plan: a write-capable recipe that fell back from SPA reuse to a fresh replay could submit a real "Create" twice; hover warm-up replayed steps; a recipe with an empty checkpoint matched its plain base page; an app's own `focus()` inside the inert hidden iframe moved the Canvas's keyboard focus. Later audit: the gate covered recipes only, so an ordinary mapped "Delete" card replayed live on any click, and Command-hover before the Inspector attached (and plain hover over a card filling the canvas) ran its click, sending a real `DELETE` to a real backend.

**What breaks if reversed.** Opening or hovering a card can create, delete or sign out real records, or consume a local fake-data record; typing lands in a hidden app; recipe frames mislabel the base screen; prompts leak secrets or fake seed data, or appear in the process list.

**Files**
- `scripts/flow/replay.mjs`
- `scripts/flow/workspace.mjs`
- `scripts/flow/serve.mjs`
- `scripts/flow/capture-context.mjs`
- `scripts/flow/map-writes.mjs`
- `scripts/flow/recipe-compiler.mjs`
- `scripts/flow/recipe-runner.mjs`

**Guarding tests**
- `tests/crawler-safety-helpers.test.mjs`
- `tests/recipe-compiler.test.mjs`
- `tests/browser/crawler-safety-gate.test.mjs`
- `tests/browser/recipe-replay.test.mjs`
