# Workshop View and MCP Helpers — Design

- **Date:** 2026-12-30
- **Status:** Proposed (awaiting approval)

## Intent

A facilitator is running a workshop with ~20 people in a Teams call. The board
is split into four group sections where participants write post-it notes, then
the notes are moved to a central area and categorised. The original
collaborative-whiteboard use case remains the product's main use case: these
features are generic canvas and MCP capabilities, not a special workshop mode.

## Goals

- **Client-local zoom** (25%–400%) so participants can zoom into their section
  and fit the whole board, with no wire/protocol change.
- **Magnetic grid snapping**, toggled per user, that gently aligns elements
  without hard-quantising them or elevating any element type.
- **Generic MCP workshop helpers**: compose visual sections/buckets from
  ordinary elements, read the board for category suggestions, and apply a
  suggestion only on request using batch edits.

## Non-goals

- A first-class frame/container/bucket element, drop targets, or automatic
  group membership. Buckets are ordinary background rectangles with header
  text; the leader drags notes into them manually.
- Post-it-specific MCP tools or a post-it-only board model. Agents work on any
  suitable board element (post-its, text, shapes, connectors), using generic
  composition and arrangement tools.
- Board-wide/shared grid or viewport settings, "follow facilitator" view sync,
  or persisted zoom.
- Server, protocol, board-format, migration, CRDT, multi-replica, or
  single-writer changes. Existing per-board serialisation and agent rate
  limits remain as they are.
- A dedicated workshop toolbar/mode, or special snapping for rotation.
- Grid/zoom affecting exports: native JSON, PNG, and draw.io remain
  camera-independent document/appearance exports.

## Approaches

1. **Generic client capabilities + generic MCP helpers (chosen).** Add zoom and
   magnetic grid inside the existing canvas viewport/gesture model; add a small
   set of generic draw-mode MCP tools built on existing edits. No server,
   protocol, or document changes; keeps the whiteboard general.
2. **First-class workshop/container model.** Real section/bucket elements with
   drop semantics and post-it-aware layout tools. Richer behaviour, but touches
   the board format, hit-testing, selection, z-order, undo, and exports, and
   overfits the primary product to one event.
3. **MCP-only recipe.** Use existing draw primitives and agent prompting for
   setup/analysis, with no client features. Fastest, but leaves participants
   without zoom/grid and makes agent layout coordinate-heavy and fragile.

## Design details

### Zoom (client-local camera)

- Extend the client viewport from a pan offset `{x, y}` to `{x, y, zoom}` with
  `zoom` in `[0.25, 4]`, default `1`. Screen mapping is
  `screen = board * zoom + offset`; the wire/model always use board space.
  Each client keeps its own camera; it is not persisted and is reset on reload.
- Rendering applies `translate(viewport.x, viewport.y)` then `scale(zoom)`.
  Pointer input converts screen → board coordinates before hit-testing and
  gesture math, so all existing tools, modifiers, connectors, groups, and undo
  continue in board units.
- **Zoom controls:**
  - `Ctrl/Cmd + wheel` and trackpad pinch (`ctrlKey` wheel) zoom around the
    pointer, keeping the board point under the pointer fixed; plain wheel/
    two-finger scrolling still pans.
  - **Mac trackpad pinch:** Chrome/Firefox/Edge deliver it as `ctrlKey` wheel;
    Safari emits `gesturestart`/`gesturechange`/`gestureend` with a cumulative
    `scale`. Handle the gesture events too (zooming around the gesture point)
    so pinch works in Safari without also letting the browser zoom the page.
  - **Tablet touch pinch:** track two active touches on the canvas
    (`touchstart`/`touchmove`/`touchend`/`touchcancel`, with `touch-action:
    none` on the canvas so the browser does not zoom/scroll the page).
    Two-finger pinch zooms around the moving centroid and allows simultaneous
    two-finger pan; starting a two-finger pinch cancels any in-progress
    single-touch gesture and suppresses accidental drawing until fingers lift.
    Single-finger drawing/selection continues through the existing pointer
    path.
  - A compact zoom group in the toolbar: `−`, current percentage/reset-to-100%,
    `+` (zoom around viewport centre). The existing centre-view button/`0`
    becomes **Fit drawing**: fit all content with padding, capped at 100% and
    clamped to `MIN_ZOOM`; empty board resets to 100% at origin.
  - `Cmd/Ctrl + =` / `Cmd/Ctrl + -` zoom in/out; `Cmd/Ctrl + 0` fits drawing.
    Plain `+`/`-` keep their existing bring-to-front/send-to-back meaning.
    Update the Shortcuts dialog.
- **Screen-constant affordances:** selection outlines, resize and connector
  anchor handles, hit tolerances, and handle cursors stay a constant screen
  size (scale their drawing sizes and board-space hit radii by `1 / zoom`).
  Drag/resize deltas are computed in board space so the pointer stays on the
  grabbed point at every zoom.
- **Inline editors** must match the rendered element: screen position uses
  `board * zoom + offset`, font/width/height are multiplied by `zoom`, and the
  rotated-editor transform origin is computed from the zoomed centre.
- **Remote cursors** map board coordinates through the same camera and keep a
  constant screen size/label legibility (do not scale the cursor icon with
  zoom). Update on every viewport change.
- **Exports** snapshot the model/appearance, never the camera or grid.

### Magnetic grid

- A per-user app-menu item labelled **“Show/hide grid”** (in the hamburger
  menu, with a checked state), persisted in `localStorage` (default off).
  Turning it on shows a subtle theme-aware grid behind all elements and
  enables snapping; off hides both.
- Grid cells are `GRID_SIZE = 20` board units. Snapping is **magnetic**:
  `SNAP_RADIUS = 8` screen pixels (converted to `8 / zoom` board units). A
  candidate within that radius snaps to the nearest grid line; otherwise it
  stays free. There is no hard grid quantisation.
- **Snap points and gestures** (all generic, all values persisted once applied,
  so peers see the snapped geometry):
  - **Move:** snap the selection's bounds to grid lines independently on each
    axis (nearest edge; post-its at 160×120 land cleanly). If multiple edges are
    in range, choose the smallest adjustment.
  - **Draw (rectangle/ellipse/line/arrow):** snap start and end points/edges
    per axis when within the magnetic radius.
  - **Resize:** snap the moved edge(s)/handle point; Shift aspect/45°
    constraints apply first, then magnetic snapping if in range.
  - **Connector endpoints:** existing element/anchor attachment wins when the
    endpoint is over a target; magnetic grid applies only to a free endpoint
    near a grid line.
  - **Shift constraints win:** when Shift is held for an existing constraint
    (45° move, square/circle draw, 45° line, aspect-ratio resize), magnetic
    grid snapping is skipped for that step so snapping cannot break the
    constraint; releasing Shift re-enables magnetic snapping on the next move.
  - **Rotation** keeps its existing Shift 15° snap; no grid snapping.
- **Visual density:** draw grid lines at `GRID_SIZE` when their screen spacing
  is at least ~8 px; at lower zoom draw every 4th line (`80` board units) so
  the grid does not turn into noise. Snapping still uses the 20-unit grid.
- Grid lines are view chrome: never included in PNG/draw.io/native exports and
  never persisted. Undo/redo and collaboration are unchanged (they already
  operate on element geometry).
- The grid is a pure client layer: add snap helpers used by move/draw/resize
  gesture maths and a theme-aware render pass before elements.

### MCP workshop helpers (generic, adapter-only)

All additions live in the MCP adapter and map to existing `Edit` operations
(`upsert_element` / batch), so there are no server/protocol changes. Tools are
generic element tools; "sections" and "buckets" are merely labelled regions
made of ordinary rectangles + header text, with no special app behaviour.

- **Setup / visual regions:** add a draw-mode tool `create_regions` (generic
  labelled areas; used for group sections or categorisation buckets):
  - Input: `boardId` and one or more regions with `label`, `x`, `y`, `width`,
    `height`, optional styling/colour. It creates a background rectangle (box)
    and a standalone header text element just above the box's top-left edge,
    assigns a shared `groupId` so the box + header move together, and returns
    stable ids (`rectangleId`, `headerId`, `groupId`, box bounds/label).
  - **Z-order:** each region call is one batch that upserts the box + header
    (with the header above the box) and then moves both to the back of the
    board (`reorder` back, keeping box before header). Existing notes/content
    therefore stay above newly created buckets and remain selectable; headers
    stay visible above their boxes.
  - **Region metadata:** both box and header carry `meta.regionId` and
    `meta.regionLabel`. This is adapter metadata only — no app behaviour and no
    automatic membership for other elements.
  - One batch edit per call (one revision, one undo step). Ordinary elements
    can be freely placed inside/over the region; no notes are linked to it.
  - It is not post-it specific; any element can be used alongside/in regions.
- **Reading and suggestions:** use/extend the existing read-only `get_board`
  (summary/full JSON/resource) as the source for category analysis. Extend the
  summary with the region metadata fields (`regionId`/`regionLabel`) when
  present, alongside the existing id/type/label/bounds/groupId fields; agents
  infer which content lies inside a region from bounds, because membership is
  not linked. This works for all element types, not just post-its.
  The agent's **suggest-first** output is a text proposal (categories, bucket
  headers, element ids/assignments, optional suggested positions) and performs
  no mutations. Mutation tools are called only after the facilitator explicitly
  asks to apply the proposal.
- **Applying on request:** add a generic draw-mode `arrange_elements` tool:
  - Input: `boardId`, `ids` (placement order is the order given), `x`/`y`
    (top-left of the whole packed block), optional `columns` (default
    `ceil(sqrt(n))`), and optional `gapX`/`gapY` (default `20` board units).
  - Layout: uniform cells sized to the largest selected element's width and
    height, filled row-major left-to-right/top-to-bottom; each element is
    top-left aligned in its cell. Returns each placed element's final `x`/`y`
    and the overall bounds. The agent computes `columns` to fit a region (or
    passes an explicit count); no region id is needed.
  - It is one batch edit with connector reflow, returning final
    positions/bounds. Existing `move_element`/`update_element` remain available
    for individual touch-ups. The agent can create category buckets with
    `create_regions` and pack assigned elements with `arrange_elements`.
- **Agent guidance/docs:** update the draw-mode MCP instructions/README and
  `docs/architecture/agent-integration.md` to describe the suggest-first
  workshop workflow: read board → propose categories/buckets → wait for
  confirmation → apply region creation/arrangement as batches. Emphasise that
  regions/buckets are visual boxes only and all elements remain ordinary
  whiteboard objects.

### Testing and docs

- Playwright coverage for zoom bounds, pointer-anchored zoom, wheel/pinch and
  synthetic two-finger touch pinch (including centroid anchoring and cancelling
  an active gesture), Safari gesture events, pan, toolbar and keyboard
  zoom/fit, hit-testing/drag/resize/rotate/connectors/inline editing at
  non-100% zoom, remote-cursor positioning, app-menu grid toggle persistence,
  magnetic snap in/out of range, move/draw/resize and low-zoom grid density;
  exports unchanged when zoomed/grid on.
- MCP tests for `create_regions` (element/group creation, batch/undo, generic
  use), `arrange_elements` (packing, connectors, batch), and agent guidance;
  existing diagram-mode tools remain unchanged.
- Update README highlights, `docs/architecture/client-technology.md`,
  `docs/architecture/agent-integration.md`, `mcp/README.md`, and CHANGELOG
  (`[Unreleased]`).

## Calls made during builder review

- Region boxes/headers are inserted at the back of z-order (box then header)
  so buckets never cover existing notes; region identity uses `meta.regionId` /
  `meta.regionLabel`, with no computed containment or membership.
- `arrange_elements` uses a uniform-cell grid anchored at the block's top-left,
  with explicit `columns`/gaps and a deterministic default column count; the
  caller computes fitting columns from region bounds.
- When Shift is held for an existing constraint, magnetic snapping is skipped
  for that step so the constraint is never broken.

## What is left to the builder

Exact file placement, helper boundaries, test cases, and step order are pinned
in the implementation plan. Existing public tool contracts (diagram mode) and
the board's wire/format versions stay unchanged.
