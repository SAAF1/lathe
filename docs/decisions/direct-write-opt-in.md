# Direct source writes are opt-in (`DIRECT_WRITE_DISABLED`)

**Decision.** Component-prop writes, source applies and source-snapshot Undo need `--allow-direct-write` at launch. Without it the proxy refuses them with `DIRECT_WRITE_DISABLED`; previews and journal saves still work.

**Incident.** The Inspector runs inside the inspected page, so page scripts share its world and can send the same requests. Writing source by default would let any script on a local dev page edit the working copy. The product is previews-first: an edit is a reversible design decision until someone promotes it.

**What breaks if reversed.** Any page loaded through the proxy could change files, and users would see source changes they never asked for.

**Files**
- `scripts/flow/open-proxy.mjs`
- `scripts/flow/helper-client.mjs`
- `scripts/flow/open.mjs`

**Guarding tests**
- `tests/browser/proxy-host.test.mjs`
- `tests/browser/open-proxy.test.mjs`
