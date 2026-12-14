---
name: inspector-repo-onboarding
description: Use when onboarding a web app repository into a Localhost Inspector (Lathe) canvas — especially when the app needs startup configuration, hits a login wall, renders empty or errored screens without backend data, or has no Storybook for the Design System Sheet. Finds the smallest local-only setup required to render real screens with synthetic data and zero real user data.
---

Onboard a web app into a live canvas using the smallest local-only setup that makes real screens render cleanly. Never rebuild a full backend, never invent mock data an app already has, and never edit tracked production source when a simpler step works.

Run commands below from the Localhost Inspector (Lathe) repository unless noted otherwise.

## Non-negotiable safety rules

- **Zero real user data:** Never capture against a live production or staging backend or a real signed-in account. Attest synthetic data (`--data synthetic` or `config-cli.mjs <repo> set data synthetic`) only after confirming the app serves purely fake or local data and real backend calls are blocked.
- **Keep private settings out of git:** Store machine-specific slots (`data`, `api`, `scenarios`, `signIn`, local overrides) via `node scripts/flow/config-cli.mjs <repo> set <slot> <value>`. Never put them or any credential, token, cookie, or password into a committed `inspector.config.json`.
- **Never commit local auth bypasses or mock scaffolding:** Keep any generated files or local mock overrides untracked and hidden in `.git/info/exclude` (or on an explicitly local throwaway branch the user asked for). Leave `git status` clean when done unless the user asked for a committed sandbox mode.
- **Verify real commands first:** Read the target repo’s `package.json`, dev config, and README before guessing startup flags or mock scripts.

## The minimum-first ladder

Climb these rungs in strict order. **Stop at the first rung where the app’s real screens render cleanly.**

### Rung 0 — Readiness check and direct launch (zero code changes)

1. Run the readiness checklist first:
   ```sh
   node scripts/flow/open.mjs "<repo>" --check
   ```
   Use `--json` when you need structured output.
2. Fill only the slots marked `Needed` using `config-cli.mjs` (for example `app` in a monorepo, `start` + `upstream` for a non-Vite app, or `storybook` if Storybook is already running).
3. Launch and stream the canvas:
   ```sh
   npm run open -- "<repo>" --stream
   ```
   If the app’s dev server is already running on loopback, attach directly instead:
   ```sh
   npm run open -- "http://localhost:<port>" --app "<app-dir>" --stream
   ```
4. Inspect `map.json` (`frames`, `gaps`, `healthWarning`, `stillMissing.unmockedApis`) and glance at the rendered frames.
   - **If the main screens rendered with realistic UI, stop here.**

### Rung 1 — Existing demo login, seed script, or mock mode (no new mock code)

Before writing any mock code, check what the repo already ships:
- Look in `package.json` scripts for mock, demo, sandbox, seed, or Storybook commands (`dev:mock`, `mock`, `seed`, `demo`).
- Check for an existing browser mock worker (`public/mockServiceWorker.js`, `src/mocks/`, fixture directories), pre-filled demo credentials on the login page, or `.env.example` flags that disable external services locally.
- If the app has a working fake-data or demo mode:
  1. Start the app in that mode and attest synthetic data:
     ```sh
     node scripts/flow/config-cli.mjs "<repo>" set data synthetic
     ```
     If the dev server configures a backend proxy in JS code (such as `.proxyrc.js`, `webpack.config`, or Next.js rewrites), also record the forwarded prefixes with `config-cli.mjs "<repo>" set api '["/api"]'` so synthetic capture can block unmocked calls cleanly.
  2. If `healthWarning` reports routes landing on a sign-in wall, sign in **once** to save a local synthetic session:
     ```sh
     npm run open -- "<repo>" --sign-in "http://localhost:<port>/<login-path>" --data synthetic
     ```
     Add `--headless` only when the app signs in automatically without user input.
  3. Re-run capture. **If the logged-in screens now render cleanly, stop here.**

### Rung 2 — Minimum read-only browser mocks (only when no mock mode exists)

Use this rung only when Rung 1 found no built-in mock mode and screens either redirect to login or render empty/error states because HTTP API calls fail. Do **not** guess endpoints across the whole codebase; let the app and Lathe tell you the exact minimum set:

1. **Isolate the single auth gate:** Find where the frontend decides whether a user is signed in (for example a session/current-user request, a client auth context, or a local token check). Add the smallest local-only dev mock that returns one clearly fake demo user (never weakening production builds).
2. **Let Lathe list what is still missing:** Start the app with real backend traffic blocked and run a capture with `--data synthetic`. Read `stillMissing.unmockedApis` in `map.json` (plus any failed requests or error states visible on captured screens).
3. **Mock only the failing read endpoints (`GET` / read queries):**
   - Read the app’s own TypeScript types, GraphQL schemas, or component prop definitions to match exact field names and shapes.
   - Return 3–5 realistic synthetic records per list endpoint and one realistic synthetic record per detail endpoint.
   - Skip write mutations, complex filtering, permissions math, and background polling unless a screen crashes without them.
   - Prefer standard browser-level request interception (such as MSW serving `mockServiceWorker.js` in dev/mock mode) so Lathe’s synthetic request guard and automatic Empty/Error state capture work out of the box.
4. **Verify and stop:** Re-run capture. Confirm real layouts render across the main routes, `stillMissing.unmockedApis` is empty (or non-blocking), and zero requests reach a real backend. **Stop as soon as core screens look realistic.**

### Rung 3 — Non-HTTP transports and server-side data (last resort)

Use this rung only when browser HTTP interception cannot reach the app’s data path — for example:
- Apps driven by **WebSocket, RPC, or local-daemon IPC** rather than standard HTTP requests.
- **Server-rendered pages / Server Components / server route handlers** that query a database or external auth service directly on the server (browser service workers cannot see server-side fetches).

Choose the smallest reversible lever:
- **Disposable local seed data:** If the app already runs a local server or local database, start it against a throwaway temporary directory/database seeded with a handful of fake records (for example 2–3 fake projects, items, or threads) — never the user’s real workspace or database.
- **Single client-boundary stub:** Otherwise, wrap only the app’s single client transport or auth provider behind an explicit local-only dev flag (for example `LOCAL_MOCK=1`) that returns minimal typed synthetic fixtures when enabled.

Verify that real user data cannot be touched, that `git status` stays clean (or the single opt-in local flag is clearly isolated and reversible), and re-run capture.

## Optional finish — Component sheet without Storybook

After screens capture cleanly, check the `Components` line of `open.mjs "<repo>" --check`:
- If Storybook is detected or configured, leave it as the primary live component source.
- If there is no Storybook and the app serves a standard `index.html` entry, offer or run the git-excluded component sheet generator:
  ```sh
  node scripts/flow/kitchen-sink.mjs "<repo>" [--app "<dir>"]
  ```
  If the bundler requires naming extra HTML entries on its dev command, include `lathe-kitchen-sink.html` in the start command; Proxy-Canvas auto-detects the sheet once served.
- If the app has no `index.html` (for example SSR frameworks) or wraps primitives in custom runtime providers, keep the default 2× captured screen photos or point `componentsUrl` at a dedicated local showcase route if the user wants one.
- **Voice feedback (optional):** If the user wants spoken Claude review prompts pinned onto the canvas automatically, run `npm run voice:setup` once, restart Claude sessions, and bind a saved canvas (see `docs/VOICE-FEEDBACK.md`).

## Completion bar

Do not call onboarding complete until you have verified and reported:

1. **Readiness:** `node scripts/flow/open.mjs "<repo>" --check` has no remaining `Needed` blockers (or the exact single command to launch is verified working).
2. **Rendered screens:** Real app screens appear on the canvas (no silent login-wall loop, no mass 500s, zero real backend/user data).
3. **Clean repo boundary:** `git status` in the target repo is clean (or any intentional local-only files/flags are explicitly listed along with the exact command to remove them).
4. **Concise handoff:** Tell the user in plain English which rung succeeded, which private config slots were set, what (if anything) was mocked locally, and any screens or interactive states that still need attention.

## Symptom-to-fix by code

| Code | Means | Fix |
| --- | --- | --- |
| `PORT_IN_USE` | The fixed port (default 5485) is taken. Inspector never picks a random port, because that would lose the origin's sign-ins and storage. | Stop the other process, or pass `--port <free port>`. |
| `DIFFERENT_PROJECT_ON_PORT` | Another Inspector canvas is already running on that port. | Stop the other canvas server, or pass `--port <free port>`. |
| `PROXY_ALREADY_RUNNING` | Another proxy already owns the helper lock for that upstream port. | Reuse the running proxy URL, or stop the earlier `open` command first. |
| `DIRECT_WRITE_DISABLED` | A source write was attempted without opt-in. | Relaunch with `--allow-direct-write` only if the user wants direct source edits. |
| `unsupported-host` | The Vite canvas has no React 19 source lookup or component props. | Attach through a proxy: `npm run open -- http://localhost:<port> --app <dir>`. |
| `inner-library-element` | The selection is an inner part of a library component. | Select Parent (Shift+Enter) until the component's root element is selected. |
| `not-fast-refresh-safe` | The file mixes hook components with other exports, so a write would force a full reload. | Edit that file in code, or move the non-component exports out. |
| `STALE_JOURNAL` | Saved previews changed in another tab. | Reload the page and repeat the edit. |
