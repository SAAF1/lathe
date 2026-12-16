# Comment (C) attaches feedback to a screen; R, T and the shape tools draw on the canvas

**Decision.** `C` (toolbar Comment, Canvas and Grid) is the only tool that creates feedback on an official mapped screen (`.flow-frame`, target `screen:<frameId>`). On variant and gathered cards (`.linked-frame`) it joins the existing mark tools. A click saves a `pin` (a point stored as a 0.01 rect), a drag saves a box; both carry `intent: "comment"` and use the normalized `[0..1]` rect, held in an anchor at the card's photo (or in `#live-step-marks` over the live official screen) so a relayout moves them with 0 px drift. Nothing is posted until a reaction or Enter: Escape, the ×, or a click away with an empty field discards the draft with no request. Enter saves the mark, posts the text through the 1,000-character `comment` action (never the 220-character `note`), and collapses the box to the callsign tag; the full text lives in the Feedback rail, which also takes replies on a selected mark. R, T and the shape tools keep drawing free sketches beside or over `.flow-frame` cards and keep their reaction strip on `.linked-frame` marks. Recorded journeys ignore `C`; detached screens show their marks in the rail with replies, reactions and deletes but take no new marks; an unreadable `marks.json` shows a quiet note.

**Incident.** Feedback on official screens had a backend but no way to place it: R drew a loose sketch that drifted when rows split or lanes expanded, and an R box on a variant saved instantly, so starting a comment and changing your mind left an orphan mark.

**What breaks if reversed.** Letting R/T create screen marks breaks free drawing over screens and the sketch tests. Posting on pointer-up leaves orphan marks for every cancelled comment. Storing text as `note` cuts comments at 220 characters. Positioning screen marks in screen pixels instead of card-relative fractions makes them drift on relayout.

**Files**
- `scripts/flow/variant-review-comment-box.mjs`
- `scripts/flow/variant-review-marks.mjs`
- `scripts/flow/canvas-screen-marks.mjs`
- `scripts/flow/sketch-toolbar.mjs`
- `scripts/flow/sketch.mjs`
- `scripts/flow/workspace.mjs`
- `scripts/flow/variant-marks-io.mjs`

**Guarding tests**
- `tests/browser/official-screen-comments.test.mjs`
- `tests/browser/variant-review-v3.test.mjs`
