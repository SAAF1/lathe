# Voice Feedback Setup (Claude Drop-Box)

Talk through a canvas review in Claude while drawing boxes, arrows, reactions, or selecting elements on screen. A lightweight hook drops your prompt into a local inbox; the running canvas pairs your words with the recent canvas gestures and posts first-person notes into the **Feedback** panel automatically.

## Prerequisites

- **macOS** with **Node.js 22.13+** (`npm ci` already run in this repo).
- **Claude Code CLI (`claude`)** installed and signed in.
- A client that runs Claude's `UserPromptSubmit` hook: **Claude Code CLI**, **Claude Desktop (Code)**, or **T3 Code using a Claude provider**. Prompts sent to Codex, Gemini, or Cursor do not fire this hook.

## One-time setup on a new Mac

```sh
npm run voice:setup
```

This runs two commands in sequence:

1. `node scripts/flow/canvas.mjs hook install` — writes `~/.localhost-inspector/prompt-inbox/hook.sh` and merges a non-blocking `UserPromptSubmit` entry into `~/.claude/settings.json` (preserving existing settings and hooks).
2. `node scripts/flow/canvas.mjs hook check` — confirms the hook is installed and sends one fixed synthetic JSON probe through `claude -p` to verify the binary, login, flags, and model before you start reviewing.

**Restart any open Claude Code, Claude Desktop, or T3 Code sessions after installing.** Claude loads hooks when a session starts.

## Running a review session

Launch a **saved, bound canvas** normally:

```sh
npm run open -- <app-dir>
```

Important details:

- **AI is on by default** (set `INSPECTOR_NO_AI=1` or pass `--no-ai` only if you want to disable local `claude` calls; when disabled, prompts are saved raw to `<canvas>/voice-transcripts/` as `raw-saved-ai-disabled`).
- **Bind a saved canvas** (`node scripts/flow/canvas.mjs init <canvas-dir> <map-dir> <app-dir>` or `bind <canvas-dir> <app-dir>`) if you want notes to persist. Temporary canvases still capture during the session, but their notes and transcripts are deleted when you press `Ctrl-C`. Canvas bindings are stored under `~/.localhost-inspector/canvases/` keyed by absolute path, so re-bind when moving to a new Mac.
- Watch stderr at startup for the one-line `[lathe] Voice feedback: ...` status readout.

## Privacy and local storage

- **All-prompt capture while a canvas is open:** While a canvas server has a fresh heartbeat in `~/.localhost-inspector/prompt-inbox/active/`, the hook copies every Claude prompt submitted on this machine — from any project — to an owner-only (`0600`) file in `~/.localhost-inspector/prompt-inbox/pending/`.
- **Retention:** Prompts from other repos are ignored and deleted after up to 2 hours while a watcher runs (or on the next canvas launch if the server stopped). When no canvas is running, the hook exits immediately and writes nothing.
- **Matched transcripts:** Verbatim speech for matched canvas prompts is saved in `<canvas>/voice-transcripts/` alongside an automatic `*` `.gitignore`. Inspect recent records with `node scripts/flow/canvas.mjs marks transcripts <app-or-canvas>`.

## Work-Mac overrides and uninstall

Short reviews default to Claude's `haiku` alias (~3–5s); long (>1,500 words) or gesture-dense (>15 gestures) reviews step up to `sonnet`.

| Env var | Purpose |
|---|---|
| `INSPECTOR_FAST_MODEL` | Override the fast model (for example a corporate Bedrock/Vertex model ID). Setting only this pins all reviews to it. |
| `INSPECTOR_DEEP_MODEL` | Override the escalation model used for long or gesture-dense reviews (works alongside `INSPECTOR_FAST_MODEL`). |
| `INSPECTOR_CLI_BIN` | Explicit path to the `claude` binary if it is not in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, or `PATH`. |
| `CLAUDE_CONFIG_DIR` / `LATHE_CLAUDE_SETTINGS` | Override where `settings.json` is read/written (default `~/.claude/settings.json`). |
| `INSPECTOR_STATE_DIR` | Override `~/.localhost-inspector`. Use the same value for `voice:setup` and `npm run open`, because `hook.sh` bakes in the inbox paths at install time. |

Check or remove the hook at any time:

```sh
node scripts/flow/canvas.mjs hook status
node scripts/flow/canvas.mjs hook check
node scripts/flow/canvas.mjs hook uninstall
```

## Nothing happened? Quick checklist

1. **Check the startup line** on stderr: `[lathe] Voice feedback: ready.` confirms the hook is installed, AI is active, and the canvas is saved.
2. **Did you restart Claude** after running `npm run voice:setup`? Open sessions do not pick up newly added hooks.
3. **Are you talking to a Claude session?** Only Claude Code, Claude Desktop (Code), and T3 Code using a Claude provider trigger `~/.claude/settings.json` hooks.
4. **Run `node scripts/flow/canvas.mjs hook check`** to catch missing login, unsupported CLI flags, or a corporate Bedrock/Vertex model rejection (and check if an enterprise policy restricts Claude Code to managed hooks only).
5. **Inspect saved transcripts** with `node scripts/flow/canvas.mjs marks transcripts <app-or-canvas>` to see whether the prompt landed as `raw-saved-ai-disabled`, `decipher-failed`, or `ignored`.
