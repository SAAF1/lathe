# Fast Refresh safe files only (`not-fast-refresh-safe`)

**Decision.** A direct prop write refuses with `not-fast-refresh-safe` when the file mounts a root (`createRoot`, `ReactDOM.render`) or exports anything other than components, such as hooks or constants.

**Incident.** React Fast Refresh keeps state only for modules that export components alone. Writing to a mixed-export file forces a full page reload, which throws away live form input and app state the user was inspecting.

**What breaks if reversed.** Instant writes reload the whole page, losing state and making Before/After and Undo comparisons unreliable.

**Files**
- `source-prop-apply.mjs`
- `source-direct-apply.mjs`

**Guarding tests**
- `tests/source-prop-refusals.test.mjs`
