# Sandbox mode answers from declarative stubs and refuses everything else

**Decision.** Private `sandbox: "declarative"` (rejected in `inspector.config.json`) makes the Proxy-Canvas answer page API calls from a validated JSON stub file in private state: fixed operators only (static reply, path templates, echo, in-memory collection, GraphQL `operationName`), nothing executed. Every unstubbed non-GET/HEAD request, every unstubbed page API read and every WebSocket upgrade gets 403. `Cookie`/`Authorization` never go upstream; `Set-Cookie` never comes back. App HTML and workspace pages get a same-origin CSP (`script-src 'self' 'unsafe-inline' 'unsafe-eval'`, no nonce so inline scripts cannot propagate nonces to remote ES module imports). A page fetch is a static file only for an allowlisted extension outside `/trpc` and `/graphql`. Writes need a server-issued per-frame tag; frame stores are evicted least-recently-used (64). Apps with MSW or a service worker are refused, and the frame script removes a worker left registered by an earlier run before app code runs. Headless capture fetches allowed GETs itself without cookies and follows redirects itself, deciding every hop; capture sign-in and the component matrix are refused. Every GraphQL stub names its `operationName`. AI discovery sees source files only (no seed, test, snapshot or env file), is anchored to `prefix + optional version + one resource`, and saved stubs are pruned to verified routes.

**Incident.** Fable Gate-1 review found four leaks in the first draft: unstubbed writes outside the listed `api` prefixes (`POST /auth/login`, `POST /graphql`, `DELETE /trpc/...`) were forwarded; `/api/v1/me` admitted the whole `/api/v1` resource; sessions were evicted by age, dropping an active frame's records; untagged writes shared an anonymous store and the CSP allowed cross-host images and forms. Playwright `route.continue()` sends context cookies upstream. Fable Gate-2 review then found: a fulfilled 3xx let Playwright's unrouted follow-up hop carry context cookies; remote `<script src>` and ES module `import` bypassed nonce CSP; a stale service worker kept answering and sibling frames stayed blank; `/trpc/user.list` passed as a file; capture sign-in and the matrix skipped the sandbox; `seeders/`, `testing/` and `env.local.js` reached the AI; a catch-all `POST /graphql` was accepted; a 3 MB page upload stalled.

**What breaks if reversed.** Real backends receive writes and credentials from a sandboxed canvas; guessed AI routes answer calls nobody verified; frames silently lose or share fake records; pages can post data to other hosts.

**Files**
- `scripts/flow/sandbox-stubs.mjs`
- `scripts/flow/sandbox-guard.mjs`
- `scripts/flow/sandbox-frame.js`
- `scripts/flow/sandbox-synthesize.mjs`
- `scripts/flow/http-passthrough.mjs`
- `scripts/flow/capture-context.mjs`

**Guarding tests**
- `tests/sandbox-stubs.test.mjs`
- `tests/sandbox-proxy.test.mjs`
- `tests/sandbox-synthesize.test.mjs`
- `tests/browser/sandbox-unseen-app.test.mjs`
- `tests/browser/sandbox-canvas.test.mjs`
- `tests/browser/sandbox-hardening.test.mjs`
- `tests/sandbox-refusals.test.mjs`
