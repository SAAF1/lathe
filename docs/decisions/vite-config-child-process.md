# Vite proxy config is read in a timed child process

**Decision.** `proxyConfigs` resolves the app's Vite config in a short-lived child (6 second limit, then `SIGKILL`). The child turns each `server.proxy` entry into literal destinations, or `null` when dynamic, before printing one JSON line and exiting. Any timeout, crash or odd output counts as a proxy configured in code.

**Incident.** Resolving the config runs the app's plugins. A plugin such as `vite-plugin-checker` left timers and workers running, so `open --check`, `serve.mjs` and capture never exited. Plain JSON would also drop functions such as `bypass`, `router` and `configure`, which would make a dynamic proxy look like a safe loopback target.

**What breaks if reversed.** Readiness checks and launches can hang on real apps, and synthetic data could let a request reach a remote backend.

**Files**
- `scripts/flow/proxy-paths.mjs`
- `scripts/flow/vite-proxy-probe.mjs`

**Guarding tests**
- `tests/synthetic-data.test.mjs`
