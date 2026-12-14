# Lathe

Lathe brings a Figma-style visual design inspector, flow canvas, and design-system review workspace directly to a running local web app. Command-click an element, adjust spacing, layout, typography, colors, or component props, and judge the result inside the real interactive app.

The workspace and servers run locally on `localhost` with no Lathe cloud service and no telemetry; voice notes and complex edit fallbacks invoke your configured `claude` CLI (disable with `INSPECTOR_NO_AI=1`).

- **How it works:** [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- **Voice feedback setup (Claude drop-box):** [docs/VOICE-FEEDBACK.md](docs/VOICE-FEEDBACK.md)
- **Security & dependencies overview:** [SECURITY.md](SECURITY.md)
- **Project fit & evaluation guide:** [docs/EVALUATION.md](docs/EVALUATION.md)
- **License & attributions:** [LICENSE](LICENSE) (MIT) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

---

## Quick Start

Requires **Node.js 22.13+** (macOS for automatic local-process port verification). Install dependencies once:

```sh
npm ci
```

### Attach to any running local web app (no Chrome extension needed)

Start your app as usual (Parcel, Webpack, Next.js, Vite, or a static server), then run:

```sh
npm run open -- http://localhost:<port>
```

Open the `http://127.0.0.1:5485` URL it prints in Chrome. Ordinary app clicks keep working; **Command-click** selects any element to inspect or tweak.

### Try the bundled interactive demo

The repo includes an optional MIT-licensed sample study (`designs/shadcn-admin`, not used by Lathe's runtime):

```sh
pnpm --dir designs/shadcn-admin install
npm run open -- designs/shadcn-admin
```

### All Quick Start commands

| Command | What it does |
|---|---|
| `npm run open -- http://localhost:<port> [--app <dir>] [--stream] [--page-only]` | Attaches to any running local HTTP app through an extension-free loopback proxy and opens the workspace at `/__inspector-flow/` (with the standalone app still at `/`). Pass `--app <dir>` if Lathe cannot auto-detect one app folder, `--repo <dir>` for monorepo roots, `--stream` to capture screens live, or `--page-only` for the page alone. |
| `npm run open -- <app-dir> [--stream]` | Opens a Vite app on the Flow Canvas (pass `--stream` to open immediately with `"Capturing…"` cards streaming in live) or launches a configured non-Vite proxy app (for example `npm run open -- designs/shadcn-admin`). |
| `npm run doctor -- <url> [--screenshot <path>]` | Verifies the live app, Inspector attachment, and Command-click selection in headless Chromium. Use `npm run --silent doctor -- <url>` for JSON output. |
| `npm run preview:study` | Rebuilds and serves the bundled `designs/shadcn-admin` study canvas. |
| `npm run dev:extension` | Launches the disposable Chrome extension development fixture on macOS. |

**Safe defaults:**
- `open` uses port `5485` by default (`--port` overrides it). Use `--canvas <dir>` to open an initialized saved canvas, or bind one once with `node scripts/flow/canvas.mjs bind <canvas-dir> <app-dir>`.
- A proxy with a bound canvas serves the multi-screen workspace at `/__inspector-flow/` and the standalone app at `/`, sharing one verified upstream journal and helper. A proxy without a canvas opens a temporary workspace (its ready line sets `temporary: true` and `pageUrl`); pass `--page-only` for the standalone app alone. A Vite directory without a canvas opens a temporary workspace.
- **Local AI is enabled by default.** Lathe uses your local `claude` CLI for voice feedback (see [docs/VOICE-FEEDBACK.md](docs/VOICE-FEEDBACK.md) and run `npm run voice:setup` once) and bounded source-edit fallbacks. Set `INSPECTOR_NO_AI=1` or pass `--no-ai` to disable local CLI calls.
- **Direct source writes are disabled by default in proxy mode.** Pass `--allow-direct-write` to enable direct component-prop edits (each write is snapshotted for Undo). Otherwise edits save to a local reversible JSON journal in the opened repo's private state folder under `~/.localhost-inspector/projects/`. Ready output lists `capabilities`, and intentional refusals such as `PORT_IN_USE` print one JSON line with `code` and `fix` on stderr.
- Use an upstream app port from `1024` to `65535` (other than the extension helper's default port `5188`). Press `Ctrl-C` to stop cleanly.

### Configure a repo once (`inspector.config.json`)

Run `npm run open -- <repo-dir>`. Slots resolve individually in strict order: **CLI flags → private repo config → committed `inspector.config.json` → app auto-detection.**

```json
{
  "app": "apps/web",
  "url": "http://localhost:1234",
  "upstream": 1235,
  "start": "npm run dev"
}
```

| Slot | Meaning |
| --- | --- |
| `app` | App directory relative to the opened repo. Omit for a detected single app. |
| `url` | Public HTTP proxy origin. Use the hostname and port the browser already uses for login. Default: `http://127.0.0.1:5485`. |
| `upstream` | Separate port for the real app and its HMR WebSocket. A positional app URL supplies this on attach. |
| `start` | Optional foreground command run in `app` when the upstream port is free. Lathe sets `PORT` and waits up to 45 seconds for the listener. |
| `storybook` | One local HTTP Storybook URL or an array of URLs for the Design System Sheet. |
| `build` | Static export for frozen non-Vite Variants, e.g. `{"command":"npm run build:mock","output":"dist"}` (`output` relative to `app`). |
| `api` | Private config only: same-origin path prefixes the dev server forwards to a backend, such as `["/api"]`. Accepts a string, array of strings, or object whose keys are prefixes. Synthetic capture requires it when the dev proxy is configured in code. |
| `data` | Private only. `"synthetic"` attests that the app serves mock data (for example with MSW). Rejected in `inspector.config.json`. |
| `scenarios` | Private only, with `data`. Named mock scenarios, each `{ "query": {...}, "localStorage": {...} }` with string values. |

Use `--app`, `--url`, `--upstream`, `--start`, `--storybook`, `--build`, `--stream`, or `--data synthetic` to override slots or stream capture on open (repeat `--storybook` for multiple URLs and quote JSON values). Private overrides live in `config.json` under `~/.localhost-inspector/projects/<repo-id>/` (`INSPECTOR_STATE_DIR` overrides the base directory). Keep committed paths relative, addresses on loopback, and omit credentials. Any committed `start` or `build` command requires one-time local approval (`--approve-commands`); approval binds to the command text and app directory (not later edits inside `package.json` scripts), and changing either requires fresh approval.

| Support tier | Boundary |
| --- | --- |
| Supported local host | macOS plain HTTP, a verified local listener, and Chromium. Vite has a native canvas; non-Vite proxies support HTTP/WebSocket forwarding, multi-screen Canvas editing, 2× component photos, sketches, and Feedback. |
| App-specific qualification | Verify the app's login flow, CSP script policy, and HMR client at the public URL. Direct source writes in proxy mode require `--allow-direct-write`. |
| Outside current support | Linux, Windows, HTTPS/Docker hosting, SSR-only static Variants (use screenshot review), and generalized React 19 component-prop editing on proxy apps. |

---

## Core Workflow

1. **Open** your running local app via `npm run open -- http://localhost:<port>`.
2. **Command-click** to select an element. Use **Parent** when the surrounding container owns spacing, gap, or alignment.
3. **Adjust** context-aware layout, sizing, padding, typography, color, stroke, or supported React component props. Use **Undo** to reverse edits and **Before/After** to compare against the untouched app.
4. **Hand off** the saved journal to a developer or coding agent (`node local-helper.mjs <state> handoff <port>`), review the source diff, and verify the result in a clean browser with previews off.

Edits save as you work. A preview can return after navigation or reload when Lathe can confidently identify its target (an optional dev-only `data-inspector-target` attribute gives stable identity across remounts). Stale Save/Undo/Reset requests are rejected so an older tab cannot overwrite newer decisions.

---

## Design Principles

- **Make scope visible.** Show what is selected and which element an edit affects while keeping ordinary app interactions working.
- **Show controls that fit the context.** Layout containers own spacing and alignment; sizing modes appear only where the browser can produce the expected result.
- **Keep previews reversible and saves durable.** Undo removes Lathe's inline edits while preserving unrelated app changes.
- **Verify against source.** Previews record design intent; source changes are verified separately with previews disabled.
- **Keep setup small.** Attach to an existing local dev server with no app plugin, build-tool migration, or hosted service.

---

## Optional: Chrome Extension Mode

If you prefer attaching directly to an app tab without the loopback proxy (requires macOS, Node 22.13+, and desktop Chrome with unpacked extensions permitted):

```sh
npm ci
state="$HOME/.localhost-inspector"
node local-helper.mjs "$state" bind 5173 "/absolute/path/to/working-copy"
node local-helper.mjs "$state" serve
```

In `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `extension/`. Open the extension's Options page and paste the pairing key from `$HOME/.localhost-inspector/pairing-key`. Then open your app URL and click **Attach Lathe Inspector** from Chrome's Extensions menu.

Run `node local-helper.mjs "$HOME/.localhost-inspector" status` in another terminal to locate the saved journal.

---

## Publishing Flows & Proposals on a Canvas

### Publish a source-backed screen proposal

```sh
npm run --silent proposal -- create APP NEW_PROPOSAL --canvas CANVAS ACTIVE_URL
npm run --silent proposal -- publish PROPOSAL "Results panel" "Import alternatives" "Shows exceptions beside the filtered task list."
```

### Publish a multi-step canvas flow

For a Vite app:

```sh
node scripts/flow/canvas.mjs add-flow CANVAS FLOW_ID ANCHOR --from-source APP_ROOT MANIFEST_JSON [VITE_CONFIG]
```

Or from an existing build:

```sh
node scripts/flow/canvas.mjs add-flow CANVAS FLOW_ID ANCHOR BUILT_PREVIEW MANIFEST_JSON [EDITABLE_SOURCE]
```

Example manifest:

```json
{
  "section": "Swap a ticket",
  "steps": [
    { "key": "draft", "label": "Original attachment", "route": "/chats?demo=draft" },
    { "key": "choose", "label": "Choose a replacement", "route": "/chats?demo=choose" },
    { "key": "updated", "label": "Updated attachment", "route": "/chats?demo=updated" }
  ]
}
```

Each step can include a short `note`, an optional `reviewNote` beneath its preview, and a `sectionPath` (such as `["Components", "Ticket attachment"]`) to group nested sections. All steps share one saved build and editable source while keeping isolated preview origins and Inspector journals.

To verify a published flow in headless Chromium:

```sh
npm run review:flow -- CANVAS_URL FLOW_ID OUTPUT_DIRECTORY
```

---

## Contributing & Checks

See [AGENTS.md](AGENTS.md) for architecture boundaries, edit-safety rules, and contributor checks:

```sh
npm run check
npm run test:browser
npm run build
```

Install Playwright's Chromium once before browser tests or `doctor`:

```sh
npx playwright install chromium
```

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
