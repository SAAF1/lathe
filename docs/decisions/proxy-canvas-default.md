# A bare proxy URL opens the workspace

**Decision.** `open <url>` with no saved canvas and no `--page-only` starts Proxy-Canvas on a temporary, empty initialized canvas. The ready line says `temporary: true` and gives `pageUrl`. The app page stays at `/`. `--page-only` opens the standalone page.

**Incident.** Bare proxy launches opened only the standalone page, so users missed the workspace (layers, sketches, Feedback). Seeding a temporary canvas with route discovery left cards on "Capturing…" forever, so the default canvas starts empty.

**What breaks if reversed.** Users land on the page view with no workspace. Removing `/` would break sign-in pages that refuse to load in a frame.

**Files**
- `scripts/flow/open-proxy.mjs`
- `scripts/flow/stream-canvas.mjs`

**Guarding tests**
- `tests/browser/open-proxy.test.mjs`
- `tests/browser/proxy-canvas.test.mjs`
