# Security Overview

Lathe is a **local-only developer tool** for inspecting and previewing design changes on a web app running on `localhost`. This document summarizes Lathe's security posture for security and engineering reviewers.

## 1. Network & Data Boundary

- **Loopback-only listeners:** Every HTTP server in Lathe (`local-helper.mjs`, `scripts/flow/proxy-host.mjs`, `scripts/flow/serve.mjs`) binds strictly to loopback addresses (`127.0.0.1`, `localhost`, or `::1`). Nothing listens on `0.0.0.0` or LAN interfaces.
- **No Lathe backend & zero telemetry:** Lathe itself does not phone home, send analytics, or contact any Lathe-hosted service. Outbound network calls happen only through your locally configured `claude` CLI when AI features are enabled (disable with `INSPECTOR_NO_AI=1` or `--no-ai`).
- **No Lathe cloud account required:** All edits, journals, snapshots, and canvas files remain on the developer's local machine (under `~/.localhost-inspector/projects/` or the chosen canvas directory).
- **Local data hygiene:** Route query values are replaced with a keyed HMAC digest in saved edit journals so routes stay distinct without storing raw query parameters. Selected DOM text content is omitted from saved edit records.

## 2. Safe-by-Default Editing Posture

When launched with the recommended CLI (`npm run open -- http://localhost:<port>`):

- **Local AI uses your installed `claude` CLI by default.** Lathe invokes your configured `claude` CLI for voice feedback (sending voice transcripts to your Claude provider, up to 90s for long reviews) and bounded source-edit fallbacks (Read/Edit/Grep/Glob only, no shell access, snapshotted Undo, default 45s cap). Set `INSPECTOR_NO_AI=1` (or pass `--no-ai`) to hard-disable all AI calls across every code path.
- **Direct source writes are disabled by default in proxy mode.** Edits are recorded as reversible visual previews in a local JSON journal; promoting edits into source code stays a separate, human-reviewed step.
- **No Chrome extension required for proxy mode.** `npm run open -- http://localhost:<port>` attaches through a thin local loopback reverse proxy in ordinary Chrome, avoiding unpacked browser extensions on managed workstations.

## 3. Dependencies

Lathe has a minimal dependency tree (see [`package.json`](package.json)):

- **Runtime dependencies (2):**
  - `@babel/parser` (MIT) — parses JSX/TSX ASTs for safe, scoped component/style inspection and direct edits.
  - `magic-string` (MIT) — applies byte-exact source splices without reformatting unrelated lines.
- **Development & test dependencies (3):**
  - `@biomejs/biome` (MIT/Apache-2.0) — linting.
  - `playwright` (Apache-2.0) — automated browser tests, preview capture, and the optional `npm run doctor` verification CLI.
  - `vite` (MIT) — used only when opening a Vite app directly in `--source` mode or running Vite test fixtures.
- **Shipped Chrome extension (`extension/`):** Zero runtime npm dependencies and no bundler required. Host permissions are scoped exclusively to `http://127.0.0.1/*` and `http://localhost/*` (`extension/manifest.json`).
- **Optional demo fixture (`designs/shadcn-admin/`):** An isolated MIT-licensed sample app for local demos. It is not imported by Lathe's runtime and does not need to be installed to inspect another app.

## 4. Local OS Commands & File Access

- **Process verification on macOS (`local-listener.mjs`, `local-helper.mjs`):** When binding a local dev server port, Lathe runs `/usr/sbin/lsof` and `/bin/ps` via Node's `execFile` (fixed binary paths, argument arrays, no shell interpolation) strictly to verify that a single local process owns the bound port and matches the expected working directory.
- **Pairing key:** `local-helper.mjs` generates a random bearer pairing key stored with `0600` permissions inside the user's `0700` state directory, verified using constant-time comparison (`crypto.timingSafeEqual`) alongside strict `Host` header validation.
- **Canvas archive helper (`scripts/flow/canvas.mjs`):** Optional `export`/`import` commands invoke `python3` on `scripts/flow/canvas-archive.py` via `execFileSync` (not used during normal `open`, inspect, or proxy sessions).
- **Safe rendering:** UI overlays and panels render inspected app/user text via `textContent`, avoiding HTML interpolation.

## 5. Recommended Enterprise Testing Practices

- Run Lathe against a local development server backed by **fake/seed or mocked data only** (for example, MSW or a non-production dev environment)—never against live customer, patient, or production data.
- Keep `~/.localhost-inspector/` and any saved canvas screenshots inside approved workstations.
- Local `claude` CLI calls are enabled by default unless `INSPECTOR_NO_AI=1` (or `--no-ai`) is set; evaluate your Claude provider (Anthropic, Bedrock, or Vertex) under your organization's existing AI approval policy.

## 6. Reporting a Security Issue

Please report suspected vulnerabilities privately via GitHub Security Advisories on this repository rather than opening a public issue.
