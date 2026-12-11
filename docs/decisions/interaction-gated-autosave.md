# Auto-save waits for completed interactions and manual clicks queue

**Decision.** Auto-save groups consecutive tweaks to the same element and property family as one interaction, waits until the Inspector is idle (`atRest()`) before starting a source write, and stays disabled under `--manual-save`. Clicking **Save now** while an edit is still saving queues the save until `atRest()` instead of dropping the click.

**Incident.** Editing Effects fields (X/Y/Blur/Spread/Color) generated 5+ rapid saves inside one open popover, firing a background source write mid-edit and causing HMR churn. Conversely, gating `startApply()` on `atRest()` without queuing manual clicks silently dropped **Save now** under `--manual-save`.

**What breaks if reversed.** Mid-edit source writes disrupt focused inputs and popovers, or manual **Save now** clicks silently do nothing while a preview write is in flight.

**Files**
- `extension/source-apply.js`
- `journal-edits.mjs`

**Guarding tests**
- `tests/browser/effects-reliability.test.mjs`
- `tests/browser/source-apply.test.mjs`
