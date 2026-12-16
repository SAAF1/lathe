# Shared screens and states belong to the best-ranked route

**Decision.** When several routes reach the same base screen or opened state, the kept frame goes to the best-ranked route: the start route, then routes in code-point order (`routeRank`). Probe batches start in rank order, and before claiming an unowned state a route waits until every better-ranked route listing the same top-level control has finished it (`createProbeGate`). A better-ranked base screen that arrives late takes over within its batch, and the replaced frame is removed. Tier-2 overlays are accepted only after a settle window with no ARIA surface, and replay scans for them only when a checkpoint names one.

**Crawl rules.** One control lookup (`observePage` `control`, wrapped by `findTrigger`/`clickTrigger`) serves the mapper, Pass 2, recapture, the workbench and the Canvas. `routePattern` turns record-like query values into `:id` (2 examples) except screen keys (`tab`, `step`, `view`, `section`, `panel`, `mode`, `modal`, `dialog`, `drawer`), and a page keeps at most 8 query URLs. Every visible, enabled button and tab is a candidate (no verb list): ARIA triggers, then ordinary buttons, then destructive-sounding ones; sign-out only with sandbox or synthetic data. What a destructive-sounding step opens is captured, never clicked inside. After any depth-1 state, controls that newly appeared are follow-ups (popups, tabs, buttons; 8 slots). Same-label repeats ignore classes. Differently named controls in one slot of 3+ rows or cards open two and stop when both opened alike (same roles and half their words, nothing, or one route pattern). Every frame records `writeCount`, with `liveAllowed: false` above 0; sandbox stubs still answer writes.

**Incident.** The first parallel tab to reach a shared state owned it, so the sidebar's Errors menu and the user menu moved between `/` and `/chats` from run to run, changing their frame IDs and every saved anchor on them. A prototype that accepted a non-ARIA backdrop on the first poll could capture it instead of the dialog mounting just after. Later, the mapper's role locator and the Canvas's lookup disagreed on uppercase labels, hidden shortcut hints and disabled first rows; an English verb list and surface-only follow-ups found 2 of Inner Lathe's 9 states; and `?page=2..56` spent the route budget.

**What breaks if reversed.** Frame IDs, `alsoOn` lists and connections drift between identical runs, so canvases, variants and recapture lose their anchors. Without the settle guard a backdrop can win over its dialog; without the lazy scan every Canvas checkpoint poll reads computed styles for the whole page. Two lookups let a saved step replay a different element; clicking inside a confirmation can submit it; uncapped queries or repeats exhaust the budgets before real screens.

**Files**
- `scripts/flow/map-probe.mjs`
- `scripts/flow/map.mjs`
- `scripts/flow/map-writes.mjs`
- `scripts/flow/page-state.mjs`
- `scripts/flow/route-queue.mjs`
- `scripts/flow/replay.mjs`

**Guarding tests**
- `tests/map-ownership.test.mjs`
- `tests/capture-identity.test.mjs`
- `tests/browser/map-addressing.test.mjs`
- `tests/browser/universal-crawler.test.mjs`
