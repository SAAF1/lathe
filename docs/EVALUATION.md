# Evaluate Lathe

Use this guide to decide whether Lathe fits an existing web project and to run one representative design-to-source trial. Start with the [README Quick Start](../README.md#quick-start).

## Evaluate a specific revision

Record `git rev-parse --short HEAD` before testing. The tested development baseline described here is `19d0535` on `saaf1/local-host-inspector-overview`. Check the revision you installed before assuming a default-branch checkout or packaged release includes these features.

| Area | Available on the integrated baseline |
| --- | --- |
| Selection and editing | Command-click to select, Command-hover to preview the target, and Parent to move up the DOM. The Inspector exposes supported layout, sizing, padding, typography, fill and stroke controls according to the selection. |
| Reversible previews | Save to a local journal as you work. Undo, compare with the original, and revert the current route. Replay depends on target identity and a compatible CSS baseline. |
| Design-system values | Register named CSS colors and spacing values. Apply colors to supported Fill, Stroke and Text color targets. Bind spacing in eligible Gap and Padding fields. Apply, replace and detach a named text style as one undoable action. Create a pending style from one eligible text layer and reuse it on the same route. |
| Source handoff | A coding agent reads the journal and inspects the source, then proposes or makes the requested source change. Source verification happens separately with previews off. |
| Component experiment | An explicitly registered direct React Button can preview its public Size prop. The preview is session-scoped. General component discovery and automatic source writeback are outside this baseline. |

## Check whether your project fits

1. **Workstation.** The demonstrated setup uses macOS, Node.js 22.13 or newer, and desktop Chrome with unpacked Manifest V3 extensions permitted. Check your browser policy and whether the local Node helper can run.
2. **Development server.** Use an app served over HTTP at `127.0.0.1` and leave port `5188` free for the helper. The helper requires a single listening process. Its working directory must be the bound app directory or the repository root explicitly supplied at binding. For example, from a monorepo root, run `node local-helper.mjs "$state" bind 5173 apps/web --repo .`. Containers, reverse proxies, remote servers, and embedded app frames need their own qualification.
3. **Design-system source.** Trace the running app's stylesheet imports to the maintained source. The registration commands take an explicit list of names in a stylesheet. Paths start at the app directory and may reach shared packages inside the bound repository. For example, an app in `apps/web` can register `../../packages/ui/src/theme.css`. Direct source apply stays scoped to the app directory. Evaluate a package or generated output on its own evidence.
4. **Source ownership.** Pick a real task where you can identify the intended edit and a neighboring instance that should stay the same. Check whether the value belongs to this source use, a parent layout, a repeated template, or a shared component definition.

A useful evaluation report marks each check as passed, blocked, or still unknown, records the evidence, and names any extra steps the evaluator had to take.

### Edit an existing CSS grid

On a `grid` or `inline-grid` container, open the Grid tile to change the number of explicit columns or rows. An editable axis has 1–24 identical fractional tracks, optionally with a shared `minmax()` minimum. The Inspector preserves the track sizing when you change its count. A Custom axis shows its authored CSS when available. The quick picker saves each changed axis separately, so a two-axis change can be undone one axis at a time.

Use the Horizontal and Vertical gap fields on horizontal-writing grids. Normal uses a zero gap. Edit percentages and other unsupported units in source. The Grid alignment settings adjust how items sit in cells and how tracks sit in the container. Original view disables editing and shows the underlying app values. A saved count preview can replay only against a compatible authored template.

## Register an existing CSS source

Run these commands from the Inspector checkout after binding the app. Use the same state directory and port as the app connection. The stylesheet path is relative to the **connected app working copy**. The names below are synthetic. Substitute real declarations from your project.

```sh
state="$HOME/.localhost-inspector"
node local-helper.mjs "$state" register-colors 5173 src/styles/theme.css --surface --accent
node local-helper.mjs "$state" register-spacing 5173 src/styles/theme.css --space-2 --space-4
node local-helper.mjs "$state" register-text-styles 5173 src/styles/theme.css --text-body
```

A text-style prefix such as `--text-body` needs five declarations ending in `-font-family`, `-font-weight`, `-font-size`, `-line-height`, and `-letter-spacing`. The first implementation supports bounded CSS forms, including px and rem metrics, unitless line height, and normal line height or letter spacing. Use flat text elements or eligible groups of them. Direct type controls remain useful when a target contains separately styled inline text. Refresh after registration and confirm that the picker shows the expected names on a real target.

For creation, register a writable text-style stylesheet. Omit style names to start with an empty catalog. Select one text layer with no applied style and use **Typography → Text styles → +**. The helper records a pending definition and its grouped application for source handoff. The stylesheet changes only during that handoff.

Registration tells the Inspector which choices the project maintains. A matching rendered color or size alone cannot establish which token authored an existing value. Keep the project stylesheet or its maintained upstream source authoritative.

### Confirm token verdicts for the audit

Read the bound project's candidates, current verdicts, and revision with `node local-helper.mjs "$state" token-policy 5173`. The first read seeds the Allowed List from verified color, spacing, and text-style registrations. A category needs at least one confirmed `use` verdict before the audit rates it. A compiled literal matching an approved token can appear as **Unknown** when its origin cannot be proved in the browser.

With the helper running, submit a JSON file using `node local-helper.mjs "$state" token-policy 5173 verdicts.json`. Use the revision and token IDs from the read. Each update changes only the supplied verdicts.

```json
{
  "expectedRevision": "<revision from token-policy>",
  "tokens": [{ "id": "css:color:color:--color-surface", "verdict": "use" }]
}
```

Accepted verdicts are `use`, `phase-out`, `ignore`, and `decide-later`. A `phase-out` row may include a `replaceWith` token ID from the same category. The handoff includes the resolved policy and its revision for source guidance.

### Review components and tokens on a canvas

On a running canvas preview, fetch `GET /__inspector-flow/api/design-system`. Each section has a `sourceGroup` and an `items` array. Use those returned identifiers for decisions. The sheet also reports duplicate component names, icon usage, hand-built controls, and detected styling systems.

Send same-origin JSON to `POST /__inspector-flow/api/design-system/verdict` with `targetType` (`section` or `item`), `targetId`, and `bucket`. A phase-out decision can include `replaceWith`. An optional `note` adds a dated thread entry with a verdict badge. A section review records the current item IDs by default. Send `knownItems` to record the exact IDs the reviewer saw. New arrivals inherit the section verdict and carry `isNew: true`. Item verdicts take precedence.

Send `targetId`, `text`, and `author` to `POST /__inspector-flow/api/design-system/comment` to append feedback and receive the updated thread. The author can be `human`, `agent`, or an object with `role` and `name`. The full `review-context` response includes `designSystem.use`, `phaseOut`, and `decideLater`. Phase-out guidance carries the replacement and latest applicable human note. Decisions and threads persist in the canvas's `design-system-verdicts.json`.

Hand-built controls form a `Possible hand-built` section with `hand-built:` item IDs. Agent guidance includes a hand-built item only after it has a section or item verdict.

On a canvas served with an app directory, the Variables rail opens the Design System Sheet instead of the Variables inventory. The sidebar splits the source list from a Design System Layers tree (boards → sub-sections → families) with the same resizable divider as File mode; activating a tree row pans the canvas (or scrolls Grid mode) to that frame and leaves focus in the tree. The canvas places one board per source on a 2D plane: UI-kit and package boards nest their families in category sub-sections, app component folders nest by folder, token files show Colors (base ramps, a Base color → Semantic tokens card per mode, the chart palette), Typography, and Spacing, and icon libraries show one Icon Grid each. Families come from the server before any filter, primitives wrapped entirely by local components leave the canvas, and mixed primitives show direct uses. Frames show a name, use counts, a verdict, and a provenance chip (Storybook, Vite live, or No preview); Vite specimens size their frame to their measured content and compose standard compound shapes such as Card, Tabs, Alert, Table, and Select, while parts that need a parent fall back to No preview with part pills. Shelf widths are measured only when the visible frames change, so verdicts dim frames in place without moving them. One Filter button searches by name, category, and verdict; active filters appear as dismissible chips. Selecting a board, frame, or token opens its thread, verdict, and phase-out replacement in the Inspector's Feedback tab. Uses opens the scanned file locations in the sidebar; the scan records at most three locations per component. Storybook frames are cross-origin and keep a fixed height. Canvases without an app directory keep the Variables inventory.


## Follow a saved edit into source

The extension selects a live element and writes a reversible preview. The helper verifies the app binding and persists the journal with revision checks. Use the helper's `status` command to locate the journal. A record can include the route, target evidence, CSS property, prior value, requested value, observed value, and token identity. This example is an excerpt for reading the journal.

```json
{
  "route": "/example",
  "target": { "tag": "div", "id": null, "slot": null, "key": "example-item:summary" },
  "property": "gap",
  "before": "8px",
  "requested": "var(--space-4)",
  "observed": "16px",
  "spacingToken": { "source": "src/styles/theme.css", "name": "--space-4" },
  "restore": "unique",
  "intent": "selected occurrence only"
}
```

Use the journal as evidence of intent. Account for later edits that supersede earlier ones. Undo and Revert all remove the affected records from the active journal. Keep grouped text-style operations together. Verify the authored use, ownership, and scope in the repository before patching. Preserve the named reference in the project's usual source representation. If one source expression renders many rows, editing it can affect every row even when the journal uniquely identifies one rendered item. Surface that scope before making a shared change.

Run the app with the Inspector detached or in a fresh uninstrumented browser view. Verify the source-produced result, the neighboring instance, and any relevant theme. Treat an edit as promoted only after that check. Keep unresolved decisions available for review.

For preview replay, a stable, unique `data-inspector-target` on the actual editable element can identify a rendered occurrence across remounts. The Inspector also checks compatible target and style evidence. Missing, duplicate, or stale evidence can leave the edit saved without replaying it. Track how often an ordinary session requires extra target annotations or reselection.

## Synthetic data capture

Capture normally blocks service workers and lets the app's own same-origin GET and HEAD requests through. Only the person running the capture can set `data: "synthetic"` in the private project config or pass `--data synthetic`. A committed `inspector.config.json` that contains `data` or `scenarios` is rejected. With synthetic data on, capture allows service workers only when the app answers `GET /mockServiceWorker.js` with HTTP 200 JavaScript. Otherwise workers stay blocked. Writes stay blocked either way.

Synthetic capture reads the paths the dev server forwards to a backend from JSON configs: `.proxyrc.json`, `.proxyrc` when it is valid JSON, `package.json` `proxy`, and Vite's resolved `server.proxy`. A request on one of those paths that still reaches the network was not mocked. Capture blocks it and lists it in `map.json` under `stillMissing.unmockedApis`. Proxies configured in code (`.proxyrc.js`, `src/setupProxy.js`, a webpack `devServer.proxy`, or Next.js rewrites) cannot be read safely. For those apps, synthetic capture is refused unless the config has a non-empty `api` list. In synthetic mode only, the Vite canvas removes the project's `server.proxy`.

Next.js server-side fetches (Server Components, route handlers, `getServerSideProps`) run in the Next.js server, outside the browser. Capture cannot observe or block them, so synthetic data there is trust-only. Verify that the Next.js server points at synthetic data before running capture.

## Local data boundary

The extension runs on loopback HTTP pages. The helper listens on loopback, checks a pairing key, and writes into the state directory you choose. No hosted service is required. The journal can contain local working-copy paths, route paths, and element identifiers. Query values are replaced by a keyed digest so routes remain distinct. Selected text is omitted. An ID-based preview can retain a text fingerprint to reject a different element that reuses the ID. The helper rewrites an older journal when it first opens it. Existing copies and backups can still contain the original data. Keep the journal and pairing key in the approved environment. Check separately what the coding agent can read or transmit before giving it the journal or repository.

## Evidence and next checkpoint

All 73 browser regression tests passed on the tested development baseline. An installed-extension trial on a disposable copy of a React dashboard created and reapplied a text style. A separate coding agent carried the journal into source. A clean browser with previews off verified the heading and two unaffected comparisons. The unkeyed heading did not replay in a fresh browser session. The agent resolved the source occurrence using the route, the requested scope, and the source. Independent installation and managed-workstation fit remain open.

The installed Button proof verified a real Size change, Undo, neighboring app state, and a manual source handoff. It required an app-side development registration and a helper registration for the one authored occurrence. A full reload clears its runtime preview while preserving the journaled intent. Same-document navigation can require a reload to clear the runtime change. Wrapper, parent-controlled, and repeated cases can have identical markup and different source ownership.

For the next trial, use the installed extension on one ordinary screen. Check same-tab reload and navigation with an unkeyed target and a uniquely keyed counterpart. Record attachment, correct replay or explicit abstention, and the amount of wiring needed. Use the result to decide whether to improve recovery or proceed with a second component integration.

## Architecture checkpoints

| Before committing to | Required evidence |
| --- | --- |
| A new host or storage model | Prove selection, one CSS edit, and Undo in the proposed host. If it persists edits, prove the journal-to-source round trip and check its security boundary. |
| Broad component integration | Identify the rendered occurrence, property owner, and source scope for direct, wrapped, controlled, and repeated cases. Verify a supported prop change and Undo. Measure app setup. Leave ambiguous edits unavailable. |
| A live canvas host or frame lifecycle | Run two views of the same route with distinct state. Reordering must preserve unsaved input, and selection, edits, and Undo must stay scoped to their view. Check reload behavior before building around that lifecycle. |
| Variation isolation or promotion | Prove pending edits and runtime state remain separate. Check shared data effects with disposable data. Promote one variation, discard the other, and verify the source with previews off. |

Record the assumption, the cost of reversing the choice, and the result before building the dependent feature. A reversible experiment can supply that evidence.

**Recorded live-residency checkpoint:** Bounded clean-preview eviction (`softCap = 6` clean live iframes and helper HTTP preview listeners, with dirty/interacted/pending views pinned up to `hardPinnedCap = 16` before prompting) assumes clean snapshots demote safely while dirty views remain resident until explicitly closed. Reversing it requires only removing the `live-residency.mjs` eviction gate in `proposal-view.mjs` and the `release-preview-origin` handler in `serve.mjs`. Verified in `tests/browser/residency-proof.test.mjs` and `tests/browser/lean-residency.test.mjs` across two identical-route views with distinct unsaved inputs, a delayed save acknowledgment, 15 sequential opens, Undo isolation, and clean-snapshot reopening.

**Recorded loopback-proxy host checkpoint:** Mounting the existing extension-free `variant-runtime.mjs` bundle via a thin local loopback reverse proxy (`scripts/flow/proxy-host.mjs` + `scripts/flow/proxy-bridge.mjs`) assumes plain-HTTP localhost dev servers (Parcel/Webpack/Vite) can be proxied with WebSocket Fast Refresh intact while keeping the helper pairing key server-side and preserving `local-helper.mjs` upstream PID/CWD verification. Reversing it requires deleting `scripts/flow/proxy-host.mjs` and `scripts/flow/proxy-bridge.mjs` and their asset/test entries. Verified locally in `tests/browser/proxy-host.test.mjs` and `tests/browser/parcel-proxy-proof.test.mjs` against a disposable React 18.3.1 + Parcel 2.13.3 + Tailwind v4 app: proxied WebSocket HMR frames, Command-click selection, one app-owned Tailwind CSS change, preserved live toggle/input state, zero extra parent API fetches, zero document navigations, strict `Host`/`Origin`/allowlist/CSP enforcement, and clean Snapshot Undo. Corporate work-Mac SSO and managed-Chrome qualification remain separate.

**Proxy-Canvas host checkpoint.** The app can keep its own HTTP and WebSocket server while Lathe owns one public loopback origin. The Canvas and standalone view share a helper, an upstream binding, and revision checks. The proxy rewrites an exact public `Origin` to the upstream origin; in Canvas mode it relaxes frame denial to same-origin framing while preserving the app's script policy. Returning to single-page mode requires stopping the launcher and opening without a canvas binding. The upstream journal stays readable, and sketches and Feedback remain in the saved canvas. Verified in [tests/browser/proxy-canvas.test.mjs](../tests/browser/proxy-canvas.test.mjs) and [tests/browser/parcel-proxy-proof.test.mjs](../tests/browser/parcel-proxy-proof.test.mjs).

**Frozen non-Vite Variants.** A reviewed mock build must export a self-contained static site. Publication honors the original repo's command approval, builds inside a disposable draft copy, and stages the validated export in the existing per-Variant store. Removing the configured-build branch restores Vite-only source publication. Verified offline (with the upstream server stopped) in [tests/browser/non-vite-variant.test.mjs](../tests/browser/non-vite-variant.test.mjs) and on a real Parcel 2.13.3 trial, keeping the Variant journal isolated while the original journal stayed byte-identical. SSR outputs such as `.next` or exports missing a usable `index.html` cleanly decline into screenshot review.

**Direct component-prop checkpoint.** The helper edits verified local string-union and visual boolean props at a React 18 component’s root host. This assumes committed fiber coordinates identify one JSX call site and its local import or declaration resolves to one catalog definition. Each write checks the inspected file hash, reparses the edited JSX, and records a source snapshot. Removing the direct-prop handler and its Inspector controls reverses this integration. The Parcel proxy browser proof covers an aliased Badge tone change, insertion of an omitted Button boolean, removal of an authored Badge shorthand, and byte-exact Undo with live form state preserved and zero extra API requests or document navigations. Selecting the paragraph inside Card exposes no Card controls. Unit tests cover default-true booleans, shadowed bindings, package-name collisions, and conflicting manual edits. Third-party declaration parsing and work-Mac MUI qualification remain deferred.

**Live map streaming checkpoint.** `map.mjs --stream` (and `open.mjs --stream`) writes `map.json` before capture finishes. Each known route starts as a `pending` frame and becomes `captured`, dropped on non-auth redirect, or a `gap` with a reason. Writes are batched and replace the file atomically. An open Canvas for a map with `capturing: true` subscribes to `frame-events` and flips existing cards from "Capturing…" to 1× and then 2× in place with no blank frame and no page reload. Mapped frame IDs are deterministic (`frame-<12 digits>`, derived from route, clicks, theme, and state), and Pass 2 (`previews.json`, `component-previews.json`) and recapture merge under a shared lock. Verified in [tests/browser/live-capture-stream.test.mjs](../tests/browser/live-capture-stream.test.mjs) and [tests/browser/map-warm-tabs.test.mjs](../tests/browser/map-warm-tabs.test.mjs).

**Synthetic data checkpoint.** A private `data: "synthetic"` attestation plus a served `/mockServiceWorker.js` enables MSW during capture while request interception blocks unmocked forwarded paths and writes (`stillMissing.unmockedApis`, 0 backend hits verified in [tests/browser/msw-capture.test.mjs](../tests/browser/msw-capture.test.mjs)). Strict MSW and fetch-blocker shims bypass `/__inspector-flow/` via service-worker prepend and early native-fetch capture ([tests/browser/msw-canvas.test.mjs](../tests/browser/msw-canvas.test.mjs)). Empty and Error states rewrite responses in-page in throwaway contexts, and saved walkthroughs import ordered flows through `run-walkthrough.mjs` ([tests/browser/walkthrough-bridge.test.mjs](../tests/browser/walkthrough-bridge.test.mjs)).

For contributor checks, see [AGENTS.md](../AGENTS.md#checks-and-tests).
