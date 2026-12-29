# Board JSON Format (Draft)

This is the draft schema for a Mori board document — the clean, lossless **native vector format** we store (see `data-layer.md` for how import/export adapters build on top of it).

This is a working draft for design review. The machine-readable JSON Schema is published with the app at `/schemas/board-v1.json` (source: `client/public/schemas/board-v1.json`) and validated against real boards in the Playwright suite.

## Envelope

```json
{
  "$schema": "/schemas/board-v1.json",
  "type": "mori.board",
  "version": 1,
  "id": "018f0000-0000-7000-8000-000000000000",
  "title": "Untitled",
  "createdAt": "2026-12-08T09:00:00Z",
  "updatedAt": "2026-12-08T09:30:00Z",
  "elements": [],
  "groups": []
}
```

| Field | Type | Required | Notes |
|---|---|---|---|
| `$schema` | string | yes | JSON Schema reference |
| `type` | string | yes | Always `"mori.board"` |
| `version` | integer | yes | Board format version (`1`) |
| `id` | string | yes | Stable board id (UUID) |
| `title` | string | no | Display title, defaults to `"Untitled"` |
| `createdAt` | string | yes | ISO 8601 UTC timestamp |
| `updatedAt` | string | yes | ISO 8601 UTC timestamp |
| `elements` | array | yes | Ordered array of elements (z-order = array order) |
| `groups` | array | no | Group definitions (see Grouping and z-order) |

## Styles

Reusable style objects keep elements compact and make export mapping simpler.

```json
{
  "stroke": { "color": "#000000", "width": 2, "opacity": 1 },
  "fill":   { "color": "transparent", "opacity": 1 }
}
```

- `stroke`: stroke color (`#RRGGBB` or `#RRGGBBAA`), `width` (px), `opacity` (0–1). `null` means no stroke.
- `fill`: fill color, `opacity` (0–1). A `color` of `"transparent"` or `fill: null` means no fill.

> **Colors are canonical, not appearance-dependent.** The stored palette is the light-mode palette and the document is byte-identical regardless of client settings. A dark canvas is a render-time transformation (fills darkened, strokes/text lightened) applied by the client — see `client-technology.md`. Exporters snapshot the current appearance; nothing in the file records which theme was active.

## Element types

All elements share a base shape:

- `id` — unique stable id within the board (string).
- `type` — one of the discriminators below.
- `rotation` — degrees, clockwise (default `0`). Rotation is about the
  element's own bounding-box centre and applies to `rectangle`, `ellipse` and
  `text`. A `line` has no own `rotation` field; its geometry is its `points`, so
  it is never rotated on its own, and a connector bound to a rotated shape
  resolves its endpoint against the rotated outline so the attached end stays on
  the shape. When a line/free connector is selected as part of a rotated
  multi-selection, its `points` move with the rigid group (the line itself still
  carries no rotation). Rotation is presentation over local geometry:
  `x`/`y`/`width`/`height` remain the unrotated box, which keeps resizing and
  labels working in the element's own frame. Multi-selection rotation is applied
  by the client as a rigid transform: each element's centre orbits the
  selection's bounds centre and its `x`/`y` (or line `points`) move while
  `rotation` accumulates the same delta, so the stored format needs no group
  transform.
- `stroke`, `fill` — style objects above.
- `text` — optional embedded label (see Text below) or `null`.
- `groupId` — optional group membership (see Grouping and z-order).
- `meta` — optional JSON object owned by **client extensions**. Mori never
  interprets it; the server stores and returns it verbatim. By convention
  `meta.extension` names the extension that owns the element's appearance (an
  extension can render such elements itself). Keep it small: it is part of every
  stored element and every broadcast edit. A document without `meta` is
  unchanged, so this is additive within format v1.

```json
{
  "id": "a1b2c3",
  "type": "rectangle",
  "rotation": 0,
  "stroke": { "color": "#000000", "width": 2, "opacity": 1 },
  "fill":   { "color": "transparent" },
  "groupId": null,
  "text": null
}
```

### `rectangle` and `ellipse`

Bounding-box geometry: `x`, `y` (top-left), `width`, `height`.

```json
{ "type": "rectangle", "x": 100, "y": 120, "width": 240, "height": 120 }
{ "type": "ellipse",   "x": 100, "y": 120, "width": 240, "height": 120 }
```

### `line` (connector)

A single element type for **connectors** between two points. Rather than a separate `arrow` type, arrowheads are **optional styling on either endpoint**, so a connector may be plain, have one arrowhead, or have arrowheads at both ends.

```json
{
  "type": "line",
  "points": [{ "x": 0, "y": 0 }, { "x": 300, "y": 200 }],
  "startArrowhead": "none",
  "endArrowhead": "solid",
  "endBinding": { "elementId": "r1", "side": "top" }
}
```

- `points` — exactly two `{ x, y }` objects: the start and end of the connector.
- `startBinding` / `endBinding` — optional. Present when the endpoint is **attached to another element**: `{ "elementId": "<id>" }`, with an optional `side`. Omitted for a free end.
- `startArrowhead` / `endArrowhead` — optional, default `"none"`. See Arrowheads.

#### Attached endpoints

- `points` stays **authoritative**: the stored point is always a usable coordinate, so consumers that do not understand bindings (older clients, exporters, agents) still draw a sensible connector.
- A binding is created either by **drawing** a line/arrow from or onto an element (the end snaps to the boundary, and the preview shows it while drawing) or by **dragging** an existing endpoint onto one. Two ends on the same element stay free, so a short line drawn inside a shape is not collapsed.
- `side` pins the attachment: `"top"`, `"right"`, `"bottom"` or `"left"` put the endpoint exactly at the **midpoint of that edge** — the spot where the on-canvas anchor handle is drawn — and it stays there as the target moves or resizes. `"center"` means "aim at the middle": the endpoint is the outline point on the line between the target's center and the other end, so it stays on the shape. Absent means the same dynamic rule as `center` (**auto**).
- `anchor` pins an **exact spot**, normalized to the element's bounds (`{ "x": 0..1, "y": 0..1 }`). It takes precedence over `side` and is set when the endpoint is dropped near the outline but not on one of the four handles; `side` is recorded alongside it as the coarse edge. Because it is normalized, the spot keeps its relative position when the element moves or is resized (including ellipse outlines, where the anchor stays on the curve).
- Release on one of the four edge handles to pin that edge midpoint; release anywhere else near the outline to pin an exact spot; release inside the element to keep auto anchoring; release outside to detach.
- A binding makes the endpoint **derived**: when the target moves, resizes or is restored, the client re-resolves the point. Because geometry is a deterministic function of the target and the side, **every client resolves the same point**: the mover persists reflowed connectors, and peers recompute on the incoming edit, so no extra messages are needed.
- Only non-connector elements are valid targets. A binding whose target disappeared, or that points at another connector, is dropped by the client and the stored point is left in place.
- Copy/paste remaps bindings to the copied elements when the target was copied too; otherwise the binding keeps pointing at the original.

#### Arrowheads

Arrowhead styles are an **enumerable set** shared by both endpoints:

| Style | Description |
|---|---|
| `"none"` | No arrowhead (default) |
| `"solid"` | Filled triangular arrowhead |
| `"open"` | Unfilled (V-shaped) arrowhead |
| `"diamond"` | Filled diamond |
| `"circle"` | Filled circle / dot |

Optional `startArrowhead`/`endArrowhead` fields default to `"none"`, so a plain line is simply `"startArrowhead": "none", "endArrowhead": "none"` (equivalently, omitting both). Future styles extend this enum additively (a new string value, not a new element type).

### `text`

Text is a **first-class, first-phase element type**. The drawing above any shape may also carry an optional embedded `text` label (see **Text fields** below — embedded labels use the same fields, relative to the shape's own bounding box).

```json
{
  "type": "text",
  "x": 100,
  "y": 120,
  "width": 160,
  "height": 32,
  "baseline": 24,
  "text": "Hello",
  "fontFamily": "sans-serif",
  "fontSize": 20,
  "fontWeight": "normal",
  "horizontalAlign": "left",
  "verticalAlign": "top"
}
```

Text fields:

| Field | Type | Required | Notes |
|---|---|---|---|
| `x`, `y` | number | yes | Top-left corner of the bounding box |
| `width`, `height` | number | no | Bounding-box size (measured when laid out) |
| `baseline` | number | no | Offset (px) from the box top to the first baseline |
| `text` | string | yes | Plain text content |
| `fontFamily` | string | no | Family name; the client default is `"Comic Relief"` (`"Patrick Hand"` from earlier releases resolves to the default) |
| `fontSize` | number | no | Pixel size, default `20` |
| `fontWeight` | string | no | `"normal"` (default) or `"bold"` |
| `horizontalAlign` | string | no | `"left"` (default), `"center"`, `"right"` |
| `verticalAlign` | string | no | `"top"` (default), `"middle"`, `"bottom"` |

**Anchoring model.** Text is positioned by a **bounding box** (`x`, `y`, `width`, `height`) as the source of truth — this keeps text shape-like (alignable, resizable, combinable with a background fill). The **`baseline`** field records the measured offset from the box top to the first glyph baseline, captured once when the text is laid out.

- Editing and layout operate against the box; the stored `baseline` avoids re-measuring the font on every draw.
- **Excalidraw export** (deferred post-1.0 — see `../../BACKLOG.md`) will pass box + `baseline` through directly (Excalidraw has the same fields).
- **draw.io export** converts to a baseline anchor with `baselineY = y + baseline` (already measured, so no per-font heuristic is needed).

> Rich text (bold runs, inline styling) is explicitly out of scope for v1; plain single-style text keeps the client, protocol, and exporters simple.
>
> **Embedded labels auto-fit their container.** A label on a rectangle/ellipse wraps to the shape's interior and the rendered font size shrinks (to a floor) as the text grows. `fontSize` records the preferred/maximum size; the fitted size is derived at render time and is not serialized, so the text grows back if the container is enlarged. Standalone text elements preserve explicit `\n` line breaks; connector labels remain single-line, centered on the line.

### `freehand` (deferred)

Freehand strokes are **deferred to a later phase**. They are documented here only so the format reserves the discriminator and the schema does not break when they are added.

```json
{
  "type": "freehand",
  "points": [{ "x": 0, "y": 0 }, { "x": 2, "y": 1 }, { "x": 5, "y": 3 }],
  "smooth": true
}
```

- `points` — two or more `{ x, y }` entries.
- `smooth` — boolean (default `true`) to apply quadratic/Catmull-Rom smoothing.

Adding `freehand` later is a purely additive change to the `type` enum and the element set, so it does not require a format version bump.

## Grouping and z-order

### Z-order

- The `elements` array is the **single source of z-order**: earlier elements render behind later ones, and "move up" / "move down" simply reorders elements within the array.
- A client command to move an element up/down (or to front/back) is translated into an array reorder in the stored document.

### Grouping

- An optional top-level `groups` array on the board lists groups, matching the `groupId` field on each element.
- Grouping is **non-hierarchical and non-destructive**: any number of elements reference a group, and an element belongs to at most one group (`groupId` is `null` for ungrouped elements).
- Removing a group (ungroup) only clears the members' `groupId`; it never deletes elements.

```json
{
  "groups": [
    { "id": "g1", "label": null }
  ],
  "elements": [
    { "id": "a1", "type": "rectangle", "groupId": "g1", "x": 0, "y": 0, "width": 100, "height": 50 },
    { "id": "t1", "type": "text", "groupId": "g1", "x": 0, "y": 60, "text": "Group A" }
  ]
}
```

> Additional group properties (a label, custom z-position, nested groups) can be added to the `groups` entries later without disrupting the flat `groupId` model.

Rendering note: z-order is still resolved from `elements` order; `groups` do not introduce a second stacking layer. A group is a selection/convenience concept, not a render primitive.

## Full element example

```json
{
  "id": "018f0000-0000-7000-8000-000000000001",
  "type": "rectangle",
  "x": 100,
  "y": 120,
  "width": 240,
  "height": 120,
  "rotation": 0,
  "stroke": { "color": "#1e1e1e", "width": 2, "opacity": 1 },
  "fill": { "color": "#fff3bf" },
  "groupId": "g1",
  "text": {
    "text": "Q3 plan",
    "fontFamily": "sans-serif",
    "fontSize": 20,
    "fontWeight": "normal",
    "baseline": 24,
    "horizontalAlign": "center",
    "verticalAlign": "middle"
  }
}
```

## Export mapping notes

- **Excalidraw** (`export`; **deferred post-1.0** — see `../../BACKLOG.md`): planned mapping — rectangle/ellipse → `rectangle`/`ellipse` elements; connectors → Excalidraw `line`/`arrow` elements with `points` and arrowheads mapped from `startArrowhead`/`endArrowhead`; standalone text → a `text` element; an **embedded label (on a shape or connector) → a separate `text` element bound to its container** via `containerId` + `boundElements`; groups → Excalidraw `groupIds`; rotation → `angle`; `stroke`/`fill` → `strokeColor`/`strokeWidth`/`opacity`/`backgroundColor`; plus Excalidraw's required defaults (`roughness`, `seed`, `fillStyle`, `strokeStyle`, `version`, `versionNonce`, `isDeleted`, `boundElements`, `updated`, `link`, `locked`). (`freehand` is not part of v1 and has no exporter mapping yet.)
- **draw.io** (export): each element becomes an `mxCell` under a `<mxGraphModel>`; connectors map to `mxCell` edges with arrowhead styles mapped to `startArrow`/`endArrow` (solid → classic, open, diamond, circle → oval); shapes map to geometries with an **embedded label → the cell's `value`**, and connectors map their **label → the edge cell's `value`** (draw.io's native label model). **Attached endpoints become real connections**: the edge cell gets `source`/`target` cell references plus `exitX/exitY/exitPerimeter` (and `entryX/entryY`) — a pinned side or spot is exported as that exact normalized point, while auto anchoring is exported as the center with `perimeter=1`, so diagrams.net projects onto the outline toward the other end, exactly as Mori does. Groups are flattened and labels use draw.io's own wrapping, so the result is editable rather than pixel-identical. Freehand is dropped.
- **PNG** (export): a camera-independent raster snapshot rendered client-side from the native model at up to 2× with a white background; not a lossless interchange format.

## Resolved, deferred, and out of scope for v1

- **Resolved:** the board JSON Schema is published at `/schemas/board-v1.json` (source `client/public/schemas/board-v1.json`) and a Playwright contract test validates a real board against it.
- **Deferred post-1.0:** freehand smoothing is part of the freehand backlog item (`../../BACKLOG.md`); Excalidraw export is deferred post-1.0 (`../../BACKLOG.md`).
- **Out of scope for v1:** nested groups (groups of groups) — the flat `groupId` model is the extensible base.
