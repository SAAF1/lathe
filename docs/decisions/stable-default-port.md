# Stable default port (`PORT_IN_USE` / `DIFFERENT_PROJECT_ON_PORT`)

**Decision.** `open` listens on port 5485 unless `--port` or the configured `url` names another. When that port is taken it refuses with `PORT_IN_USE` (or `DIFFERENT_PROJECT_ON_PORT` when another canvas already answers on that port) and never picks a free port by itself.

**Incident.** A browser keys cookies, sign-ins, localStorage and service workers to the origin, port included. A launch that silently moves to a random port opens a signed-out app with empty storage, which looks like a broken app or lost work.

**What breaks if reversed.** Every relaunch on a busy machine lands on a new origin: saved sign-ins, app state and Proxy-Canvas sessions disappear, and an agent cannot predict the URL to open.

**Files**
- `scripts/flow/open-proxy.mjs`
- `scripts/flow/open.mjs`

**Guarding tests**
- `tests/browser/open-proxy.test.mjs`
