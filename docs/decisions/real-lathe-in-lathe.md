# Real Lathe-in-Lathe runs Outer Lathe on its own path

**Decision.** `npm run workbench` runs real Inner Lathe (`serve.mjs --source designs/shadcn-admin` on a disposable copy of `designs/canvas`) inside Outer Lathe's Proxy-Canvas. Outer alone sets `INSPECTOR_FLOW_PATH=/__lathe-outer/`, so Inner's `/__inspector-flow/` passes through the proxy. Outer's served copies rename the path, `LocalhostInspector`, `localhost-inspector` ids and its storage keys; every rewrite throws if its source text stops matching. Inner alone sets `LATHE_INNER_OPEN_SHADOW=1` with the exact `LATHE_INNER_PUBLIC_ORIGIN` the launcher pins (never a request header): its served panel shadow root opens and its panel host is marked `data-lathe-inner` (the only `#localhost-inspector` that `page-state.mjs` and `replay-actions.mjs` search inside), its map origin is Outer's, its Inspector starts closed on each load, `/__inspector-flow` redirects to the slash path, and it restores its launch working directory after listening. Unset variables leave every served asset byte-identical. `renderedText` reads one loaded same-origin child frame only when a page has no text of its own. In `--map`, a crawled state or workbench recipe is marked write-free (live in Outer's Canvas) only after two live replays through Outer's origin left Inner's disposable journal revision unchanged; the crawler's request count is not used there, because Inner's helper reads are POSTs.

**Incident.** The stub workbench served fake copies of the Canvas, panel and sheet, so it missed real states and drifted from the product. Sharing one origin, the two Lathes collided on `window.LocalhostInspector`, chrome ids that Outer skips, and storage keys. A remembered open Inspector hid the Open Inspector step, so Outer's click-only states failed after the first Inspector visit.

**What breaks if reversed.** One shared flow path sends Inner's requests to Outer. Unrenamed globals, ids or keys let Outer skip Inner's panel or overwrite Inner's preferences. A header-derived origin lets any loopback page choose Inner's frame origin. Without the iframe fallback, Outer never sees Inner's icon-only live view as ready. Trusting the crawler's count in `--map` leaves every crawled card a screenshot; skipping the journal check would let a card that saves into Inner's journal replay on every click.

**Files**
- `scripts/flow/flow-path.mjs`
- `scripts/flow/nested-assets.mjs`
- `scripts/flow/serve.mjs`
- `scripts/flow/page-state.mjs`
- `scripts/workbench/open.mjs`
- `scripts/workbench/map-workbench.mjs`

**Guarding tests**
- `tests/nested-mode.test.mjs`
- `tests/workbench-open.test.mjs`
- `tests/browser/workbench-proof.test.mjs`
- `tests/browser/workbench-deep-map.test.mjs`
