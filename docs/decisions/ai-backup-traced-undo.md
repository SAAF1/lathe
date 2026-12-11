# Pre-run AI backups still require traced Undo verification

**Decision.** Pre-run source backups captured for non-hinted AI fallback files must always set an explicit boolean `workerVerified` from `replayWorkerWrites` (both in `finalizeFiles` and `recordAppliedSnapshot`). Never leave `workerVerified` undefined on new snapshots; untraced or mismatched files refuse Undo.

**Incident.** Capturing pre-run backups for call-site files edited without a source hint left `workerVerified` undefined in `recordAppliedSnapshot`, letting Undo fall into the legacy full-file restore path and silently erase a developer edit saved during the AI run.

**What breaks if reversed.** Undoing an AI fallback save to a non-hinted file can wipe unrelated developer edits written while the AI worker was running.

**Files**
- `source-snapshots.mjs`
- `source-apply-worker.mjs`

**Guarding tests**
- `tests/source-worker-result.test.mjs`
