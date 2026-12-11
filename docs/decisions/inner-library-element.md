# Inner library elements refuse (`inner-library-element`)

**Decision.** The React 19 locator climbs past a fiber only when its creator frame is library code, and never past another DOM host element. An inner part (a Button label `span`, a Switch thumb) refuses with `inner-library-element`. The refusal may carry `enclosingName` as a display hint; it never carries a call site.

**Incident.** Review finding P1-B: climbing from an inner `span` reached the enclosing `<Button>` call site and recorded it as the span's own `sourceLocation`. CSS edits and prop dropdowns then targeted the wrong element.

**What breaks if reversed.** Edits on inner parts are attributed to the component's root, so a saved journal or direct write changes the wrong element in source.

**Files**
- `source-locate.mjs`
- `extension/remote-source.js`
- `extension/inspector.js`

**Guarding tests**
- `tests/source-locate.test.mjs`
