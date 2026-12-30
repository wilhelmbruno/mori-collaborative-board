# Client Technology Recommendation

Status: **Accepted** (see `../decisions/` for the corresponding ADR).

## Recommendation

Use a **TypeScript single-page application** with:

- **Canvas rendering:** HTML `<canvas>` with the **Canvas 2D API**, kept as **vanilla, imperative TypeScript** for the initial phase (WebGL/WebGPU can be introduced later if rendering needs GPU acceleration). The drawing surface and real-time path stay outside React.
- **Tooling:** [**Vite 8**](https://vitejs.dev/) (Rolldown) for the dev server, bundling, and production build.
- **UI chrome:** **React 19 + Tailwind CSS 4 + [shadcn/ui](https://ui.shadcn.com/)** for toolbars, dialogs, panels, and settings (see ADR-0006). The theme is CSS-first (`@theme` in `index.css`, Tailwind's Vite plugin). React is confined to low-frequency chrome; it never re-renders during drawing.
- **Rendering the board model:** a typed in-memory scene graph that mirrors the wire protocol's objects 1:1, keeping client state predictable and cheap to reconcile.
- **Real-time transport:** native `WebSocket`, speaking the custom wire protocol directly (no heavy framework layer).

> **Hybrid boundary.** The canvas, board store, and WebSocket client are vanilla TS. React owns only DOM chrome. The two meet via a thin bridge (the `ToolController` for tool state, and a promise-based dialog bridge for modals). See ADR-0006.

## Why not something heavier?

| Alternative | Why it was passed over |
|---|---|
| React for the **canvas / hot path** | We use React for chrome, but deliberately *not* for the per-frame canvas work or the edit loop: per-frame reconciliation would add overhead and complexity for a scene graph we fully control. |
| A full whiteboard framework (tldraw, Excalidraw, etc.) | Imports a large surface area and a competing object/document model. We want a tight, bespoke protocol and board model, not a framework's own. |
| WebGL/WebGPU-first renderer | Fast, but adds complexity (shaders, batching) with little benefit at the small element counts we target. Canvas 2D is simpler and plenty fast for now. |
| Server-driven rendering | Highest reuse of server language, but poor interactive latency and more code to ship over the wire. |

## UX direction

The board is intentionally simple, in the spirit of [Excalidraw](https://excalidraw.com/): a blank infinite canvas with a compact tool palette and **shortcut keys to switch drawing tools**.

Initial tool set (each with a single-key shortcut):

| Tool | Shortcut (proposed) |
|---|---|
| Select / move / resize | `v` |
| Hand (pan) | `h` |
| Rectangle | `r` |
| Ellipse | `o` |
| Line | `l` |
| Arrow | `a` |
| Text | `t` |
| Eraser | `e` |

> The **Hand** tool pans the infinite canvas by dragging, and **two-finger trackpad scrolling** pans without switching tools; **Ctrl/Cmd+wheel** (trackpad pinch) and tablet **two-finger touch pinch** zoom around the pointer, clamped to 25%–100% (client-local, never persisted). A toolbar zoom group (−, percentage, +) zooms in/out around the viewport centre, and a **Fit drawing** toolbar button (or `0`, `Cmd/Ctrl+0`) fits the content with padding, capped at 100% (resetting to 100% at the origin when the board is empty). A per-user **Show/hide grid** menu item (persisted in `localStorage`) draws a subtle grid behind the board and gently snaps move/draw/resize gestures to the nearest 20-unit line within 8 screen pixels — magnetic, never hard quantisation; **Shift** constraints win, the magnetic radius scales with zoom, and the grid thins out at low zoom (every 4th line). Grid lines are view chrome and never exported. Board coordinates are unbounded, so content can live outside the initial viewport. Each client keeps its own pan offset and zoom; remote cursors are translated by the local camera. Select supports move, resize (box handles, or endpoint handles for a lone line), multi-selection scaling, **rotation**, and Delete/Backspace to remove. Dragging modifiers are live for the whole gesture: **Shift** constrains to 45° while held (releasing restores the free move); **Alt/Option** drags a copy while the originals stay at their start position (pressing it mid-drag switches to a copy, releasing cancels the copy and resumes the originals); **Q** switches an in-progress move into a rotation from the original position while held, and releasing Q returns to moving from that original position. The cursor signals the available modifier gesture: a rotation icon when Q is held over a rotatable selection (Q precedes Option) and the copy cursor when Option is held over an element; hover cursors update on key press, active gestures follow the held modifiers, and resize-handle cursors take precedence. **Hold Q and drag** to rotate the selection about the centre of its bounds: a multi-selection rotates rigidly as a group, keeping relative positions and angles (free connectors rotate their points with it and bound connectors reflow), while a single selection rotates about its own centre; **Shift** snaps the clicked element's own rotation to absolute 15° steps (including 0°; connectors use 0°), and **Alt/Option** duplicates while rotating. A rotated element shows a rotated selection frame and hides its resize handles until rotation is cleared (resizing works in the element's unrotated frame), picking follows the rotated outline, and attached connectors reflow to meet a rotated target. Rotated text and labels open an inline editor rotated with the element. **Connectors attach to elements**: drag a line/arrow endpoint onto a shape, or draw one starting or ending on a shape, and that end snaps to the shape and follows it when the shape moves or resizes. While attaching, the target is highlighted and four **anchor handles** (top, right, bottom, left midpoints) appear — release on one to pin that edge midpoint, between handles to pin that exact spot, or inside the shape for auto anchoring; dragging the endpoint off detaches (see ADR-0011). **Cmd/Ctrl+Z undoes and Cmd/Ctrl+Shift+Z redoes your own changes** — draw, move, resize, inline text, color, group, z-order, delete, cut and paste — replaying the edits through the server so collaborators converge; the history is per user and has no length cap, and a new action after an undo drops the redo branch (see ADR-0010). **Text and labels are edited inline** on the canvas (Enter commits, **Shift+Enter inserts a line break in text and shape labels**, Esc cancels): the Text tool creates text in place, **double-click** edits a text element or adds/edits a shape/connector label. **Cmd/Ctrl+Shift+.** and **Cmd/Ctrl+Shift+,** step the font size of the selection's text (standalone text or shape/line labels) up and down a fixed ladder (6–128 px), as one undoable action per press. **Clearing all letters removes a shape/connector label** and deletes a standalone text element. With a selection: press `g` to toggle grouping, `+` to bring to front, `-` to send to back, **Cmd/Ctrl+C** copy, **Cmd/Ctrl+X** cut, **Cmd/Ctrl+V** paste (offset, with fresh ids and remapped groups), and **right-click** to open a color palette (outline and fill). Connectors support optional **arrowheads** on either end (see `board-format.md`); the Arrow tool creates a line with a solid end arrowhead. **Freehand/brush is deferred** to a later phase.

## Key requirements driving this choice

1. **Small, fast, versioned wire protocol** (see `protocol.md`). A thin client that maps messages directly onto a scene graph keeps this tight and avoids a translation layer.
2. **Single container image.** A static, build-once client bundle is trivial to serve from the Rust backend's asset handler — no separate frontend server.
3. **OIDC browser flow.** OAuth/OIDC authorization-code-with-PKCE is a natural fit for a browser SPA with a confidential server backend to exchange the code.
4. **Personal-by-default collaboration.** The client only needs a lightweight access model (render what the server tells it you may see); authorization itself lives server-side.

## Outline of the client architecture

```mermaid
flowchart TB
    WS["WebSocket client"] --> Codec["Protocol codec (encode/decode)"]
    Codec --> Store["Board store / scene graph"]
    Store --> Render["Canvas renderer"]
    Input["Pointer / tools input"] --> Store
    Store --> Optimistic["Optimistic local edits"]
    Optimistic --> WS
```

- **Codec:** a small, generated or hand-written layer that (de)serializes wire messages; versioned per `protocol.md`.
- **Board store:** an observable scene graph. Local edits mutate it optimistically; server echoes reconcile it.
- **Renderer:** a `requestAnimationFrame` loop that draws dirty objects; dirty-rect or full redraw is acceptable at target scale.
- **UI chrome (React):** a top-left **hamburger menu** (Drawings, New, Rename, Export, Invite link, Agent token, Appearance, Show/hide grid, Shortcuts) and a horizontal, **icon-based tool bar** with tooltips that show the hotkey — rendered by React + shadcn/ui (DropdownMenu, Tooltip, Dialog), fed by the imperative `ToolController` and the dialog bridge. Kept off the per-frame path. **Drawings** opens a board list for opening or deleting your boards (owner-only delete; deleting the current board closes its room and opens another). **Export opens a dialog** for native JSON, a 2× PNG raster, or editable draw.io XML; the invite dialog mints/copies/resets a signed collaboration link (see ADR-0009); the Agent token dialog mints/revokes API tokens for the MCP adapter. **Shortcuts** (also `?`) opens a keymap dialog grouped by area — tools (read from the registry, so extension tools are included), drawing, selection and objects (group/ungroup, z-order), clipboard and history, and view.
- **Fonts:** drawing text (and shape labels) uses **Comic Relief**, self-hosted via `@fontsource/comic-relief` so the single container image stays self-contained (no runtime CDN dependency). The canvas redraws once the webfont is loaded. The family is resolved from `--mori-drawing-font`, so a customer stylesheet can rebrand it; text saved by earlier releases with `Patrick Hand` follows the current default.

## Theming and appearance

The client has **two independent appearance settings**, both persisted in `localStorage` and both defaulting to **`system`** (i.e. follow `prefers-color-scheme` live):

| Setting | Key | Controls |
|---|---|---|
| App theme | `mori.theme.app` | UI chrome: menus, dialogs, tool bar, presence badges (`html.dark` + shadcn CSS variables). |
| Canvas appearance | `mori.theme.canvas` | The drawing surface: paper color, shape fills/strokes, text, selection chrome, remote cursor colors. |

A user on a dark-mode system therefore gets a dark app **and** a dark canvas with no configuration. Either can be overridden independently from **Menu → Appearance** (System / Light / Dark), which is useful for e.g. a light chrome with a dark board, or for projecting a light board while working in a dark editor. An inline script in `index.html` applies the saved choices before the bundle runs so there is no flash of the wrong theme.

**Design rule:** the stored board format keeps canonical (light) colors. Dark canvas is a *render-time transform* (`client/src/theme/colors.ts`): light fills are darkened (only when HSL lightness indicates a light tint), dark strokes/text are lightened.

Consequences to keep in mind:

- The document is unchanged by appearance. Nothing is migrated; a board looks the same to a collaborator who uses a different appearance.
- Exports follow the **current canvas appearance**: PNG captures what is rendered, and draw.io output writes the transformed fill/stroke/font colors plus the matching `background=` attribute (convert back to light before publishing if you want canonical colors).
- Palette swatches in the right-click menu show the *displayed* color for the active canvas appearance, while continuing to store the canonical palette value.
- Per-user colors (presence dots, remote cursors) are derived from the user id and rendered per surface: darker primaries for app chrome, lighter ones with dark labels on a dark canvas.

## Build & bundle targets

- Output a static, hashed-asset bundle under a known directory (e.g. `client/dist`) that the server embeds or serves.
- Enable code-splitting only where it clearly helps; keep the critical path lean.
- Source maps in dev; stripped in the production image.
- React/Radix/Tailwind add to the bundle (~73 kB gzip at time of writing); acceptable for chrome — the canvas hot path stays vanilla.

## Deferred / accepted decisions

- CRDT / offline support is deferred post-1.0 (`../../BACKLOG.md`); the server stays authoritative for now.
- In-canvas inline text editing replaced the modal text-entry dialog (implemented) — see the editing notes above.
- Code-splitting heavier UI chrome is accepted as-is for now; the production bundle size is tracked in `CHANGELOG.md` and can be split later if it grows.
