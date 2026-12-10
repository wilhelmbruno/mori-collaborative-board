# ADR-0011: Connector Anchoring

- **Status:** Accepted
- **Date:** 2026-12-10

## Context

Connectivity is what makes a whiteboard useful for diagrams: an arrow should stay attached to the shapes it connects when those shapes move. Today a connector is plain geometry — `points: [start, end]` in board coordinates — so it only stays put if the user re-draws it after every move.

Two things had to be decided: how attachments are **stored**, and **who keeps the geometry current** in a collaborative, server-authoritative system.

## Decision

**Storage — bindings are optional metadata on the connector, `points` stays authoritative.**

- `Line` gains optional `startBinding` / `endBinding`: `{ elementId, side?, anchor? }`. Absent means a free end.
- `points` remains required and is always a usable coordinate. The binding is a *constraint that resolves into* a point, not a replacement for it. This keeps older clients, the MCP adapter, exports and any consumer of the board JSON working unchanged.
- Only non-connector elements are valid targets (no connector-to-connector graphs for now).
- Phase 1 anchors are **auto**: the attached point is the target's boundary point lying on the line between the target's center and the other endpoint (ellipses use the ellipse's boundary).
- Phase 2 adds **pinned edges** on the binding: `side` is `top`, `right`, `bottom`, `left` or `center`. Edge sides put the endpoint exactly at that edge's **midpoint** — the spot where the handle is drawn — so the connector stays on the outline as the target moves or resizes. `center` means "aim at the middle": the point is where the line between the target's center and the other end crosses the outline, so it never buries the endpoint or arrowhead inside the shape.
- The side is chosen **in place**: while dragging an endpoint over an element — or drawing a connector from/onto one — the target is highlighted (bounds, translucent fill) and four anchor handles (the edge midpoints) appear; the handle under the pointer fills, and a ring marks where the endpoint will land. Releasing inside the shape keeps auto anchoring; releasing away from the handles but **near the outline** pins an exact spot instead.
- Phase 3 adds **continuous anchors**: `anchor` stores a point normalized to the target's bounds (`0..1` on each axis) and takes precedence over `side`. It is set by dropping the endpoint near (but not exactly on) the outline: rectangles and text project to the closest edge, ellipses project along the ray from the center so the point stays on the curve. Normalized coordinates mean the spot keeps its relative position when the target moves or scales.
- Attachment happens both when an existing endpoint is dragged and **when a connector is drawn**: starting or finishing a line/arrow drag over an element attaches that end and snaps the point to the boundary (the preview shows the snap while drawing). A connector drawn entirely inside a single element stays free rather than collapsing onto one point.

**Resolution — the client reflows; the geometry is a pure function of the target and the other endpoint.**

- A bound endpoint is recomputed whenever the board changes: during drags, when the gesture commits, after remote edits, when a snapshot arrives (`WELCOME`), and after undo/redo.
- The client that changes a shape **persists the reflowed connectors** in the same edit batch (`upsert_element`), so the server and any agent reading the JSON see truthful coordinates.
- Peers **recompute locally** when a remote edit arrives, without sending anything. Because resolution is deterministic, one target edit is enough for every client to agree — no fan-out, no new protocol message.
- A binding whose target is gone (deleted, or replaced by a connector) is **dropped**, and the stored point is left where it was, so the connector degrades to a free line instead of disappearing.
- Undo/redo already work: bindings and reflowed points are ordinary element fields, captured by the existing checkpoint/patch machinery. Deleting a shape detaches its connectors inside the same history entry, so undoing the delete restores the binding.
- Copy/paste remaps bindings to the pasted copies when the referenced element was copied too; otherwise the endpoint keeps pointing at the original element.

## Consequences

- **Collaborative by construction.** One `upsert_element` for a moved shape makes every client's attached connectors follow — the binding is element data, so it propagates through the normal authoritative edit path. Attach, detach and re-attach all propagate the same way.
- **No protocol change.** No new edit op, no schema version bump: the fields are additive and optional, and existing stored boards simply have no bindings.
- **Deployment ordering matters.** The Rust model must know `startBinding`/`endBinding` before clients send them; serde drops unknown fields on the round trip, so an older server silently erases attachments. Ship the server (or both) first.
- **Agents can attach and reflow too.** The MCP adapter resolves bindings with the same rules (exact anchor, edge midpoint, auto outline point) and, after moving or deleting geometry, re-resolves attached connectors and persists them — so agent-only boards keep truthful geometry. The rule is still implemented twice (canvas and adapter); moving it into `apply_edit` on the server is the follow-up that removes the duplication.
- **Attachments are resolved per client, not stored as outlines.** Two clients agreeing relies on the resolution function being identical; it lives in one place (`canvas.ts`) and must stay deterministic and side-effect free.
- **Dragging an endpoint re-resolves live.** The endpoint follows the pointer while it is over open space and snaps to a target as soon as it is over one, so the drag itself shows the result; releasing simply keeps the current state. Each gesture is one undo entry, like any other edit.
- **Group moves, resizes and label/font changes** all reflow, because they all change target geometry or measured bounds.
- **Draw.io export is connection-aware.** Bindings map onto `source`/`target` plus normalized `exit`/`entry` points, so an exported diagram keeps working when shapes are moved in diagrams.net. Pinned sides/spots use `perimeter=0`; auto uses the center with `perimeter=1`.
- **Pinned edges are literal.** A handle pins the edge midpoint, so the endpoint lands exactly on the visible handle and stays there when the target moves — no radial sliding. Two connectors on the same edge therefore share a point unless one of them uses a continuous anchor; dropping between handles is the escape hatch for that.
- **Not covered yet:** connector-to-connector bindings, and persistent attachment markers on the connector when nothing is being dragged.

See `../architecture/board-format.md` (Attached endpoints) and `../architecture/client-technology.md` (UX direction).
