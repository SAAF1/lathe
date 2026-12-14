# Local AI is enabled by default (`INSPECTOR_NO_AI=1` opt-out)

**Decision.** `npm run open`, `serve.mjs`, `local-helper.mjs`, and voice feedback enable the local `claude` CLI by default without an `--allow-ai` flag. `INSPECTOR_NO_AI=1` (and `--no-ai`) remain as a quiet kill switch for automated tests and opt-out environments. Direct source writes in proxy mode stay gated separately by `--allow-direct-write`.

**Incident.** Requiring `--allow-ai` broke voice feedback silently (`raw-saved-ai-disabled`), conflicted with `local-helper.mjs` already defaulting to AI on, and failed silently when reusing a running Vite server.

**What breaks if reversed.** Normal launches silently drop voice notes and force users to pass a flag for a core workflow; removing `INSPECTOR_NO_AI=1` would let automated browser tests invoke the real `claude` CLI on developer machines.

**Files**
- `scripts/flow/open.mjs`
- `scripts/flow/serve.mjs`
- `scripts/flow/prompt-decipher.mjs`

**Guarding tests**
- `tests/source-apply-safety.test.mjs`
- `tests/browser/open-proxy.test.mjs`
