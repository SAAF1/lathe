# How Lathe Works

Lathe brings a Figma-style visual design inspector, flow canvas, and design-system review surface directly onto a **running local web app**—without requiring you to rebuild your UI in a separate design tool or send code to a cloud service.

Everything runs locally on `127.0.0.1` (`localhost`).

---

## High-Level Architecture

```mermaid
flowchart LR
  subgraph Browser["Chrome Browser (localhost)"]
    App["Running Web App"]
    UI["Lathe Inspector & Canvas UI\n(Command-click, properties, Undo, Before/After)"]
  end

  subgraph LocalHost["Local Machine (127.0.0.1 only)"]
    Entry["npm run open\n(scripts/flow/open.mjs)"]
    Proxy["Loopback Proxy Host\n(scripts/flow/proxy-host.mjs)"]
    Canvas["Vite Flow Canvas Server\n(scripts/flow/serve.mjs)"]
    Helper["Local Helper & Journal Server\n(local-helper.mjs)"]
    DevServer["Your Existing Dev Server\n(Parcel / Webpack / Next.js / Vite)"]
    Disk["Local State & Canvas Files\n(~/.localhost-inspector/ + canvas dir)"]
    Source["Your App Source Code\n(optional handoff / direct apply)"]
  end

  Entry --> Proxy
  Entry --> Canvas
  Proxy <-->|"HTTP + WebSocket HMR"| DevServer
  Proxy <-->|"Bearer pairing key (server-side)"| Helper
  Browser <--> Proxy
  Browser <--> Canvas
  Helper --> Disk
  Helper -.->|"Opt-in direct apply / agent handoff"| Source
```

---

## Three Ways to Attach to an App

Lathe supports three attachment paths depending on your stack and workstation rules:

| Mode | Command | Best for | Chrome extension needed? |
|---|---|---|---|
| **1. Universal Loopback Proxy** *(recommended)* | `npm run open -- http://localhost:<port>` | Parcel, Webpack, Next.js, Vite, or any local HTTP dev server—especially on managed work laptops. | **No** |
| **2. Vite Source Canvas** | `npm run open -- <vite-app-dir>` | Vite apps where you want the full multi-screen Flow Canvas, Design System Sheet, and live component specimens. | **No** |
| **3. Unpacked Chrome Extension** | `extension/` + `local-helper.mjs` | Direct tab attachment when you already run `local-helper.mjs` manually and unpacked Chrome extensions are allowed. | Yes (`chrome://extensions`) |

---

## Core Pieces & File Map

| Area | Key files | Responsibility |
|---|---|---|
| **CLI Launcher & Health Check** | `scripts/flow/open.mjs`, `scripts/flow/open-proxy.mjs`, `scripts/flow/doctor.mjs` | Auto-detects the app bundler and working copy, starts the local helper + proxy or Vite canvas, and verifies live attachment in headless Chromium (`doctor`). |
| **Loopback Proxy Host** | `scripts/flow/proxy-host.mjs`, `scripts/flow/proxy-bridge.mjs` | Sits in front of your existing local dev server, passes through HTTP + WebSocket Fast Refresh/HMR, injects the Inspector UI bridge, and keeps the helper pairing key server-side. |
| **Local Helper & Durable Journal** | `local-helper.mjs`, `local-listener.mjs`, `journal-*.mjs` | Verifies which local working copy owns the dev port, validates every edit against browser rules, checks optimistic revisions so stale tabs cannot overwrite newer edits, and stores reversible journals atomically on disk. |
| **Inspector Runtime & UI** | `extension/inspector.js`, `extension/preview-recovery.js`, `extension/ui/*.js` | Runs inside an isolated Shadow DOM dock. Handles Command-click selection, Parent navigation, context-aware layout/spacing/typography/paint controls, Undo, Before/After comparison, and preview replay across reloads. |
| **Flow Canvas & Design System Sheet** | `scripts/flow/serve.mjs`, `scripts/flow/workspace.mjs`, `scripts/flow/live-residency.mjs`, `scripts/flow/design-system-*.mjs` | Renders multi-screen app flows on a pan/zoom 2D canvas with bounded live-iframe residency (evicting clean idle iframes back to snapshots), freehand sketches/marks, review threads, and a Design System audit canvas (supporting Vite specimens and Storybook). |
| **Source Inspection & Apply** | `source-direct-apply.mjs`, `source-prop-apply.mjs`, `source-snapshots.mjs`, `source-handoff.mjs`, `source-apply-worker.mjs` | Maps React 18 fiber / Vite source tags back to exact JSX files and lines using `@babel/parser` and `magic-string`, snapshots files before edits for surgical Undo, builds structured agent handoffs, and runs bounded local `claude` CLI fallback when direct writes cannot apply an edit (disable with `INSPECTOR_NO_AI=1`). |

---

## Lifecycle of a Design Edit

1. **Attach:** Start your app normally, then run `npm run open -- http://localhost:<port>` and open the printed `http://127.0.0.1:5485` URL in Chrome. Ordinary app clicks continue working as usual.
2. **Select:** Hold **Command** and click any element (or use **Parent** to step up to the layout container that owns gap/padding/alignment).
3. **Preview & Validate:** Every property change runs through the inspector's commit path (`extension/inspector.js`), which checks browser CSS support and records the prior inline value and priority before applying the preview.
4. **Durable Save:** The change is sent to `local-helper.mjs` with the current journal revision. If the save fails, the preview rolls back cleanly. If another tab has a newer revision, the stale write is rejected instead of clobbering newer work.
5. **Compare & Undo:** **Before/After** temporarily disables editing and restores original styles so you can judge changes honestly. **Undo** removes Lathe's inline edits while preserving unrelated app state.
6. **Promote to Source (Separate Step):** In default proxy mode, source files are never modified automatically. You hand the saved JSON journal (via `node local-helper.mjs <state> handoff <port>`) to a developer or coding agent, review the diff, and verify the finished app with previews off.

---

## Where Data Lives on Disk

- **Per-project journals & snapshots:** `~/.localhost-inspector/projects/<app-hash>/` (created with `0700` directory permissions and `0600` files for the pairing key, bindings, edit journals, and source snapshots).
- **Saved canvases (optional):** Stored in the canvas directory you pass via `--canvas` (or a temporary folder removed on exit if omitted). Contains `map.json`, `previews.json`, thumbnails, `sketches.json`, `design-system-verdicts.json`, and `variants/`.

For security boundaries, dependencies, and safe enterprise testing guidance, see [SECURITY.md](../SECURITY.md).
