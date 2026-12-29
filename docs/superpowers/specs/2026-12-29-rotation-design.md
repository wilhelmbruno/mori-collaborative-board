# Rotation Improvements — Design

- **Date:** 2026-12-29
- **Status:** Approved direction (pivot = selection bounding-box centre); scope calls below are proposals to review with the plan

## Intent

Make multi-selection rotation behave like rotating a rigid group, and fix the
rotation bugs found when reviewing the feature. Today `applyRotate` measures
the pointer angle around the selection's bounding-box centre, but only changes
each element's own `rotation`, so every selected element spins in place.
The product owner chose the **selection bounding-box centre** as the pivot.

## Goals

- **Rigid group rotation:** every selected element keeps its relative position
  and orientation when rotated about the selection's bounding-box centre:
  - rectangles, ellipses and text: their centre orbits the pivot and their own
    `rotation` increases by the same delta;
  - free connectors (`line`) and freehand points selected with the group rotate
    their points around the pivot;
  - connectors bound to rotated targets reflow and stay attached;
  - a single selected element behaves exactly as today (its own centre is the
    selection centre);
  - `Alt/Option` + `Q` duplicates the group then rotates the clones; one undo
    step restores every element.
- **Absolute Shift snapping:** Shift snaps the clicked anchor element's
  resulting rotation to the nearest 15° (including 0°), while the same delta is
  applied to the whole selection so relative angles are preserved. This also
  makes it possible to straighten an off-grid element (e.g. 37° → 0°) and get
  its resize handles back.
- **draw.io export keeps rotation:** shapes and text include the element's
  rotation in their mxGraph style instead of exporting upright.
- **Rotated inline editors:** double-click editing a rotated shape label or
  standalone text shows the textarea rotated around the same centre as the
  element, matching its orientation.
- Tests for the above, plus README/architecture/CHANGELOG updates.

## Non-goals

- A visible rotation handle or a dedicated "reset rotation" command/keyboard
  shortcut (absolute Shift snapping now lets you straighten to 0°; a one-key
  reset can be a later UX addition).
- Changing board format, protocol, server, or MCP (all geometry stays in the
  existing `x`/`y`/`rotation`/`points` fields).
- Rotation of connectors on their own (a lone line still moves on `Q`+drag;
  lines inside a rotated multi-selection rotate rigidly).
- Resizing rotated elements (resize handles stay hidden until rotation is 0°).

## Approaches

1. **Compose the rigid transform in the client's rotation step (chosen).**
   Add a pure `rotateElementAbout(element, pivot, radians)` helper and use it
   in `applyRotate` for every element in `dragOrigin`; `finishRotate` persists
   all changed selected elements plus reflowed connectors. No model or schema
   changes; undo snapshots already capture geometry.
2. **Add a group-level transform/rotation field to the board format** —
   requires protocol/model/server/migration changes and affects every
   renderer/exporter; rejected (not needed — geometry can be written directly).
3. **Rotate positions without updating own rotation** — wrong visuals for
   elements that also need to spin; rejected.

## Design details

- **Geometry helper:** `rotateElementAbout` uses the element's existing centre
  (`elementCentre`), moves its centre via `rotatePoint(centre, pivot, rad)`,
  shifts `x`/`y` by the centre delta (rect/ellipse/text), adds the delta to
  `rotation` (normalised), and maps `points` through `rotatePoint` for lines /
  freehand. Then `reflowConnectors()` resolves bound ends.
- **Pivot:** `centre` of `unionBounds(selectedElements())`, unchanged from
  today's angle measurement.
- **Alt duplicate:** `duplicateSelection` clones the originals before geometry
  is applied; the same pivot and delta are applied to the clones. The anchor
  rotation for snap comes from the original clicked element (clones keep it).
- **Snap:** `onSelectDown` passes the clicked hit element to `beginRotate`,
  which stores its starting rotation. In `applyRotate(constrain)`, instead of
  rounding the delta to 15°, compute `desired = anchorStart + deltaDegrees`,
  snap `desired` to the nearest 15°, then derive the delta from the difference;
  apply that delta to all selected elements.
- **draw.io:** add `rotation=<degrees>` to shape and text styles when nonzero.
- **Inline editor:** extend `startInlineEdit` options with an optional
  `{ radians, origin }` rotation; set CSS `transform: rotate(...)` with a
  `transform-origin` at the element's centre in screen coordinates (recomputed
  when the editor recentres/resizes). Pass it from `editLabel` (rect/ellipse)
  and `editTextElement`.

## What is left to the builder

Exact test cases, files, and step order are pinned in the implementation plan.
