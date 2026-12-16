---
name: inspector-variant-feedback
description: Use when a designer gives feedback on screens or variants in a Localhost Inspector canvas, including requests to combine parts of several alternatives. Records which variants the designer responded to in Activity.
---

Resolve the designer’s references against the current Inspector canvas before changing it. Run the bundled helper relative to this skill’s directory. Supply the canvas directory or its linked app project root.

```sh
scripts/activity list "/path/to/app-or-canvas"
```

For feedback or a pasted voice transcript, read the review trail and look up the current sections, variants and marks. Run these commands from the Localhost Inspector repository. Use a stable variant or flow-step ID from the context list for the marks lookup.

```sh
node scripts/flow/canvas.mjs marks trail "/path/to/app-or-canvas"
node scripts/flow/canvas.mjs marks transcripts "/path/to/app-or-canvas"
node scripts/flow/canvas.mjs context list "/path/to/app-or-canvas"
node scripts/flow/canvas.mjs section list "/path/to/app-or-canvas"
node scripts/flow/canvas.mjs marks list "/path/to/app-or-canvas" VARIANT_ID
```

Look up spoken callsigns such as Amber or Cedar in both the screen’s marks (`marks.json`) and the canvas’s `sketches.json`. For an untimed transcript, follow the trail in order. A `focus` event identifies the screen, `select_element` describes the selected control, and `add` identifies a screen mark. Follow `sketch_add`, `sketch_update` and `sketch_delete` by sketch ID to identify drawings, including ones that have since disappeared. If the trail is truncated, use `--limit 500` to read more history. For automatic voice-feedback capture setup or saved raw transcripts, see `docs/VOICE-FEEDBACK.md`.

Match those events to the designer’s words and the section context. For a comment about a piece of a screen, use the containing variant. If two targets still fit, name both and ask which the designer meant before recording a response. Opening a screen, asking what is available or listing work leaves the inbox alone.

When the designer expresses a preference, gives feedback, or asks for a revision, record the addressed IDs together. For example, a request to combine the header from one alternative with the body from another addresses both. Acknowledge the response when received, even if building the revision takes longer.

```sh
scripts/activity respond "/path/to/app-or-canvas" variant-a variant-b
```

Check the command result. Addressed variants move to Recent. New variants produced in response enter Inbox through ordinary canvas registration.

When a reply belongs on the canvas, use `node scripts/flow/canvas.mjs marks comment CANVAS VARIANT_ID --body "Reply" --parent COMMENT_ID` to answer the existing thread. Use `--mark MARK_ID` to start a thread anchored to a screen mark.

## Starter Packet

Before editing, fill in the mapped anchor and starting URL, the pin IDs addressed by the revision, actual paths to the router, screen and component examples, semantic token roles and names, and app data types with their import paths. Read a nearby component call site to confirm its props. For a new screen or tab, use a mapped sibling as the anchor and identify the router and nav insertion points once.

Use the Good Sandbox pattern. Write a production component that takes props typed with the app’s imported data types. A thin staging mount supplies typed fixtures and selects the starting state from the URL. Use ordinary imports in authored components so they also build outside Vite. Keep `import.meta.glob` out of those components.

Give new sandbox states distinct paths such as `/__sandbox/compact/error` so jump-to-edit can open each page and query parameters stay available for in-page filters, while existing app screens can still use query-string routes.

## One shared build

For 10 directions × 4 states, or 3–5 parallel authors, work in one workspace copy. The coordinator owns the staging mount, nav and shared typed fixtures. Assign each direction a folder. Build the assembled workspace once and publish one manifest with a top-level `section` and ordered `steps`. Give each step a unique key, a label, a directly reopenable URL and a `sectionPath` such as `["Compact"]`. Open each URL to verify its starting state.

```json
{
  "section": "Feature Exploration",
  "steps": [
    { "key": "compact-default", "label": "Compact · Default", "route": "/__sandbox/compact/default", "sectionPath": ["Compact"], "note": "Short note on what this direction explores." }
  ]
}
```

If the app auto-generates route files during build, let the build (or `add-flow --from-source`) run before running a standalone typecheck so new routes are already registered.

For Vite, let add-flow build from the editable workspace.

```sh
canvas add-flow CANVAS FLOW_ID ANCHOR --from-source APP_ROOT MANIFEST_JSON [VITE_CONFIG]
```

For Parcel or another prebuilt app, supply the shared build output and editable source.

```sh
canvas add-flow CANVAS FLOW_ID ANCHOR BUILT_PREVIEW MANIFEST_JSON EDITABLE_SOURCE
```

Publish revisions under fresh owner IDs so prior versions and their editable source remain available. Promote only the winning component and dependencies it requires. Whole-draft proposal acceptance would include the losing directions.

## Gather mapped screens

To file screens that are already on the map (for an audit or a review section) without building anything, gather them. Each step names a map frame ID from `map.json`; the label defaults to that screen's label. Gathered cards edit the real app, not a copy.

```json
{ "section": "Audit", "steps": [{ "key": "settings-dialog", "frameId": "FRAME_ID", "note": "Optional note." }] }
```

```sh
node scripts/flow/canvas.mjs gather CANVAS SECTION_ID ANCHOR_FRAME_ID MANIFEST_JSON
```

Gather at most 24 screens per section. Recorded, still-capturing, failed and component-matrix screens are refused. Use the returned `SECTION_ID~KEY` IDs for marks and context.
