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

To file screens that are already on the map (for an audit or a review section) without building anything, gather them. Two steps, no browser:

1. **Find** the screens and check what is visible. Each captured screen keeps a local record of where things sit in its photo. Search every screen, or list one:

   ```sh
   node scripts/flow/canvas.mjs find CANVAS_OR_APP --role textbox --text search      # every screen with a search field
   node scripts/flow/canvas.mjs find CANVAS_OR_APP FRAME_ID [--role ROLE] [--kind KIND] # one screen
   ```

   Filters: `--text` (contains, any case), `--role`, `--cls`, `--region` (`left-sidebar`, `right-panel`, `top-right`, ...), `--kind` (`control`, `surface`, `heading`, `icon`, `text`, `block`), `--limit N` (default 50). Results give each match's exact `text` and normalized `rect`, plus `truncated` and the screens `skipped` because their photo changed or has no record. A skipped screen must be recaptured before you mark it.
2. **Gather** the section in one command, pointing each box at what `find` showed.

Each step names a map frame ID from `map.json`; the label defaults to that screen's label. Gathered cards edit the real app, not a copy.

Build a whole section in one command: its summary, the screens, any sub-groups, and the boxes with their comments.

```json
{
  "section": "Menus",
  "summary": "Three menus do the same job; suggested: merge into the dark menu.",
  "steps": [
    { "key": "home-menu", "frameId": "FRAME_ID", "sectionPath": ["Account menus"], "note": "Optional note.",
      "marks": [
        { "find": { "role": "button", "text": "Account" }, "comment": "Suggested: merge into dark menu" },
        { "rect": [0.62, 0.08, 0.3, 0.4], "comment": "Same options as the Settings menu" }
      ] }
  ]
}
```

```sh
node scripts/flow/canvas.mjs gather CANVAS SECTION_ID ANCHOR_FRAME_ID MANIFEST_JSON
```

- `summary` (optional): one line, at most 200 characters, saved as the section's summary. If the section already has a different summary, gather refuses; leave `summary` out or change it with `section set`. The section is saved first; if the summary then fails, the output says so (`summary.saved: false`) and the command exits with an error.
- `sectionPath` (optional, per step): up to 8 sub-group names that file the screen inside the section.
- `marks` (optional, per step): up to 5 boxes. Each needs a `comment` and exactly one of `rect` (`[x, y, w, h]`, fractions of the screen photo from 0 to 1) or `find`. `find` takes `text` (the exact text `find` reported, or `{ "contains": "part" }`), `role`, `cls`, `region`, `kind`, and `index` (0-based, to pick one of several matches); or `group`: 2–8 such queries boxed together with a little padding. A find with no match, more than one match and no `index`, or a screen whose photo changed or has no record refuses the whole gather. Gather saves each as an agent box with a canvas-unique callsign and the comment attached to it. Every box on every step is checked before anything is written.

Writing rules for audit sections:

- Write in everyday English a designer would say out loud. No ticket IDs, file names or code terms.
- Keep `summary` to one clear sentence.
- Suggest, never rule: "Suggested: merge into dark menu", not "Must be removed" or "Approved".
- Aim for 1–2 boxes per screen so callsigns stay easy to say by voice.
- If more screens match than fit (24), say "Showing 24 of N matches" in the summary.
- Before gathering, check the screen's photo actually shows what the box points at. A box drawn on an older photo stays visible and is labeled "Photo changed — check this box".

Gather at most 24 screens per section. Recorded, still-capturing, failed and component-matrix screens are refused. Use the returned `SECTION_ID~KEY` IDs for marks and context.
