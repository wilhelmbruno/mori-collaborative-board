# Workshop View (Zoom + Magnetic Grid) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add client-local bounded zoom and an optional magnetic grid to the canvas, leaving the board model and protocol unchanged.

**Architecture:** Extend the client camera from a pan offset to `{x, y, zoom}` in a small `viewport.ts` utility module; `BoardCanvas` renders and hit-tests through the camera. A `grid.ts` helper module supplies magnetic snap maths; the app menu owns the per-user grid toggle, and grid lines render behind elements in board space. No server/model/export changes.

**Tech Stack:** TypeScript, Canvas 2D, React menu chrome, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-30-workshop-view-and-mcp-design.md`

## Global Constraints

- Zoom bounds: `MIN_ZOOM = 0.25`, `MAX_ZOOM = 4`, default `1`; client-local and not persisted.
- Camera mapping: `screen = board * zoom + {x, y}`; wire/model stay in board coordinates.
- Pinch zooming must work on macOS trackpad (ctrl-wheel in Chrome/Firefox/Edge, Safari `gesture*` events) and tablet touchscreens (two-finger touch pinch with centroid pan; `touch-action: none` on canvas; cancel an active single-touch gesture when the second finger lands). Browser page zoom/scroll must be prevented.
- Grid: `GRID_SIZE = 20` board units, `SNAP_RADIUS = 8` screen pixels; magnetic only (no hard quantisation); default off; persisted in `localStorage` under `mori.grid` (`'1'`/`'0'` or remove).
- Grid toggle is an app-menu item labelled exactly **`Show/hide grid`**, with checked state (`menuitemcheckbox`), not a toolbar button.
- Existing Shift constraints win over magnetic snapping for that step.
- No protocol, board-format, server, or export changes; grid/zoom are never exported.
- Grid + zoom work on all element types; no post-it-specific behaviour.

## Review Focus

- Pointer-anchored zoom and hit-testing at extreme zoom (clicking/dragging/resizing the right element at 25% and 400%).
- Mac trackpad pinch (ctrl-wheel and Safari gesture events) and tablet two-finger pinch/pan, including cancelling a half-started gesture.
- Screen-constant selection handles and hit targets at every zoom.
- Inline text/label editors match the element at non-100% zoom, including rotated editors.
- Remote cursors map board coordinates through the camera and stay screen-sized.
- Magnetic snap near/outside the radius, Shift bypass, low-zoom grid density, and untouched exports.

---

### Task 1: Zoomed camera core

**Files:**
- Create: `client/src/viewport.ts`
- Modify: `client/src/canvas.ts`
- Modify: `client/src/remoteCursors.ts`
- Modify: `client/src/main.tsx`
- Test: `client/e2e/workshop-view.spec.ts`

**Interfaces:**
- Consumes: existing `Point`/`DragRect` types in `client/src/model/board.ts`/`canvas.ts`.
- Produces:
  - `export interface Viewport { x: number; y: number; zoom: number }`
  - `export const MIN_ZOOM = 0.25; export const MAX_ZOOM = 4;`
  - `export function boardToScreen(viewport: Viewport, point: Point): Point`
  - `export function screenToBoard(viewport: Viewport, point: Point): Point`
  - `export function zoomAt(viewport: Viewport, screenPoint: Point, nextZoom: number): Viewport` (clamps and keeps the board point under `screenPoint` fixed)
  - `BoardCanvas.getViewport(): Viewport`, `BoardCanvas.setZoom(nextZoom: number, screenAnchor?: Point, screenWidth?: number, screenHeight?: number): void`? Keep it simple: `zoomBy(factor: number, screenAnchor?: Point): void` (anchor defaults to canvas centre) and `setViewport(viewport: Viewport): void` private/public helper as needed; both emit `onViewportChange(viewport)` and render.
  - `CanvasHandlers.onViewportChange?: (viewport: Viewport) => void`
  - `RemoteCursors.setViewport(viewport: Viewport): void` (replaces `setOffset(Point)`).

- [ ] **Step 1: Write failing core zoom tests**

Add `client/e2e/workshop-view.spec.ts` with shared helpers (`boardElements`, `canvasBox`, `drawRect`, `rects`) modelled on `rotation.spec.ts`. Add:

```ts
test('zooming at the pointer keeps the board point and drags in board units', async ({ page }) => {
  await page.goto('/?as=zoom-pointer');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  const centre = { x: 280, y: 240 };
  await page.mouse.move(box.x + centre.x, box.y + centre.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100); // factor = exp(0.15)
  await page.keyboard.up('Control');

  // The grabbed board point stays under the pointer; dragging 100 screen px
  // moves the shape 100 / exp(0.15) board units.
  await page.mouse.move(box.x + centre.x, box.y + centre.y);
  await page.mouse.down();
  await page.mouse.move(box.x + centre.x + 100, box.y + centre.y, { steps: 5 });
  await page.mouse.up();
  const expectedX = Math.round(200 + 100 / Math.exp(0.15));
  await expect
    .poll(async () => Math.round((await rects(page))[0]!.x ?? 0))
    .toBe(expectedX);
});
```

Also add:

```ts
test('selection handles stay screen-sized and usable when zoomed', async ({ page }) => {
  await page.goto('/?as=zoom-resize');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  // Zoom 4x around the top-left corner (200,200), then drag that handle.
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.keyboard.down('Control');
  for (let i = 0; i < 12; i += 1) await page.mouse.wheel(0, -100);
  await page.keyboard.up('Control');
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 160, box.y + 160, { steps: 5 }); // -40 screen = -10 board
  await page.mouse.up();
  await expect
    .poll(async () => {
      const r = (await rects(page))[0]!;
      return { x: Math.round(r.x ?? 0), y: Math.round(r.y ?? 0), width: Math.round(r.width ?? 0) };
    })
    .toEqual({ x: 190, y: 190, width: 170 });
});
```

Also add pinch tests:

```ts
test('two-finger touch pinch zooms around the centroid and cancels a half-started stroke', async ({ page }) => {
  await page.goto('/?as=zoom-touch-pinch');
  const box = await canvasBox(page);
  const dispatch = (type: string, touches: Array<{ x: number; y: number }>) =>
    page.evaluate(({ type, touches, left, top }) => {
      const target = document.querySelector('canvas')!;
      const list = touches.map((t, i) => new Touch({
        identifier: i + 1, target, clientX: left + t.x, clientY: top + t.y,
      }));
      target.dispatchEvent(new TouchEvent(type, {
        bubbles: true, cancelable: true, touches: list, targetTouches: list, changedTouches: list,
      }));
    }, { type, touches, left: box.x, top: box.y });

  // Start a single-finger draw, then land a second finger: the draw is
  // cancelled and the pinch (distance 100 → 200 = 2×) zooms around (350,300).
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.down();
  await dispatch('touchstart', [{ x: 300, y: 300 }, { x: 400, y: 300 }]);
  await dispatch('touchmove', [{ x: 250, y: 300 }, { x: 450, y: 300 }]);
  await dispatch('touchend', []);
  await page.mouse.up();
  await expect.poll(async () => (await boardElements(page)).length).toBe(0);

  // Drawing now from the pinch centroid + 100 screen px gives 50 board units.
  await drawRect(page, box, { x: 350, y: 300 }, { width: 100, height: 100 });
  await expect.poll(async () => {
    const r = (await rects(page))[0]!;
    return { x: Math.round(r.x ?? 0), y: Math.round(r.y ?? 0), width: Math.round(r.width ?? 0) };
  }).toEqual({ x: 350, y: 300, width: 50 });
});

test('Safari trackpad gesture events zoom around the gesture point', async ({ page }) => {
  await page.goto('/?as=zoom-safari-gesture');
  const box = await canvasBox(page);
  await page.evaluate(({ x, y }) => {
    const target = document.querySelector('canvas')!;
    for (const [type, scale] of [['gesturestart', 1], ['gesturechange', 1.5], ['gestureend', 1.5]] as const) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { scale, clientX: x, clientY: y });
      target.dispatchEvent(event);
    }
  }, { x: box.x + 350, y: box.y + 300 });
  await drawRect(page, box, { x: 350, y: 300 }, { width: 150, height: 150 });
  await expect.poll(async () => Math.round((await rects(page))[0]!.width ?? 0)).toBe(100);
});
```

- [ ] **Step 2: Run the new tests and verify they fail**

Run: `cd client && npx playwright test e2e/workshop-view.spec.ts`  
Expected: FAIL (viewport has no zoom / pinch and gesture tests time out or geometry is unzoomed).

- [ ] **Step 3: Implement `viewport.ts` and canvas camera**

Create `client/src/viewport.ts` with the interfaces above. Zoom wheel factor is `Math.exp(-event.deltaY * 0.0015)`; clamp to `[MIN_ZOOM, MAX_ZOOM]`.

In `client/src/canvas.ts`:
- Replace `viewport: Point` with `viewport: Viewport` (`{0,0,1}`).
- `toPoint` converts via `screenToBoard`, subtracting the canvas rect origin first.
- `render()` translates by `(viewport.x, viewport.y)` then scales by `viewport.zoom`; draw elements/preview/custom overlays in board space.
- Keep screen affordances constant: selection border `1.5/zoom`, handle size/hit `HANDLE_SIZE/zoom`/`HANDLE_HIT/zoom`, anchor radius/hit `ANCHOR_RADIUS/zoom`/`ANCHOR_HIT/zoom`, edge band `EDGE_BAND/zoom`, preview line widths/dashes adjusted by `1/zoom`. Handle cursor hit-testing uses board pointer and scaled hit radius.
- Plain wheel pans by screen pixels as today; `ctrlKey` wheel (pinch) zooms around the pointer using `zoomAt`; ignore ctrl-wheel while an inline editor is open or a gesture is active (existing guard).
- **Mac Safari gestures:** listen for `gesturestart`/`gesturechange`/`gestureend` on the canvas with `{ passive: false }`; track starting zoom/scale and call `zoomAt` around the gesture's `clientX`/`clientY` on change (suppress duplicate ctrl-wheel handling while a gesture is active). Prevent default so Safari does not zoom the page.
- **Tablet touch pinch:** set `canvas.style.touchAction = 'none'`. Add canvas `touchstart`/`touchmove`/`touchend`/`touchcancel` listeners (`{ passive: false }`) tracking two touches: when two touches are present, `preventDefault()`, cancel any current single-pointer gesture (reset mode/start/current/pending checkpoint like tool abandonment), and update the viewport from the pinch start distance and centroid so `zoom = clamp(startZoom * currentDistance/startDistance)` with the starting board point under the starting centroid staying under the moving centroid (pinch + pan). Keep suppressing drawing until all touches end; single-touch paths continue through existing mouse handling.
- `centerOnContent()` keeps existing 100% centre behaviour for this task (`zoom = 1`, centre bounds; empty `{0,0,1}`).
- Inline editors (`startInlineEdit`) multiply left/top/size/font/padding/wrap/rotation-origin coordinates by `zoom` and add viewport offset, matching canvas rendering; recenter/resize keep the scaling.
- Emit the full `Viewport` on pan/zoom/center changes.

In `client/src/remoteCursors.ts`, replace `setOffset` with `setViewport(viewport)`; position each cursor element with board→screen mapping (`entry.el.style.transform = translate(x*zoom+vx, y*zoom+vy) scale(1/zoom)` or equivalent screen-space overlay) so pointer/label stay constant screen size. Update `client/src/main.tsx` handler to `cursors.setViewport(viewport)`.

- [ ] **Step 4: Run the focused tests and typecheck**

Run: `cd client && npm run typecheck && npx playwright test e2e/workshop-view.spec.ts`  
Expected: PASS (core zoom tests), typecheck exit 0.

- [ ] **Step 5: Commit**

```bash
git add client/src/viewport.ts client/src/canvas.ts client/src/remoteCursors.ts client/src/main.tsx client/e2e/workshop-view.spec.ts
git commit -m "feat(client): add zoomed canvas camera"
```

---

### Task 2: Zoom controls, fit drawing, and shortcuts

**Files:**
- Modify: `client/src/canvas.ts`
- Modify: `client/src/ui/ToolsBar.tsx`
- Modify: `client/src/ui/UiRoot.tsx`
- Modify: `client/src/main.tsx`
- Modify: `client/src/ui/ShortcutsDialog.tsx`
- Modify: `client/e2e/smoke.spec.ts` (update existing center-view labels/test)
- Test: `client/e2e/workshop-view.spec.ts`
- Docs: `README.md`, `docs/architecture/client-technology.md`

**Interfaces:**
- Consumes: `Viewport`, `zoomAt`, canvas `zoomBy`, `onViewportChange` from Task 1.
- Produces:
  - `BoardCanvas.fitToContent(): void` (fit bounds with padding, cap at 100%, clamp min 25%; empty board resets `{0,0,1}`).
  - `BoardCanvas.zoomBy(factor: number, anchor?: Point): void` and `BoardCanvas.resetZoom(): void` (100% around viewport centre).
  - `UiRoot` receives `zoom: number` and callbacks `onZoomIn`, `onZoomOut`, `onResetZoom`, `onFitView`.
  - `ToolsBar` renders a zoom group: buttons `aria-label="Zoom out"`, `aria-label="Reset zoom"` (shows rounded `%`), `aria-label="Zoom in"`; existing view button becomes `aria-label="Fit drawing"` with tooltip `Fit drawing 0`.

- [ ] **Step 1: Write failing toolbar/shortcut tests**

Add to `workshop-view.spec.ts`:

```ts
test('toolbar zoom controls clamp to 25% and 400% and can reset', async ({ page }) => {
  await page.goto('/?as=zoom-toolbar');
  const zoomIn = page.getByRole('button', { name: 'Zoom in' });
  const zoomOut = page.getByRole('button', { name: 'Zoom out' });
  const reset = page.getByRole('button', { name: 'Reset zoom' });

  for (let i = 0; i < 15; i += 1) await zoomIn.click();
  await expect(reset).toHaveText('400%');
  for (let i = 0; i < 30; i += 1) await zoomOut.click();
  await expect(reset).toHaveText('25%');
  await reset.click();
  await expect(reset).toHaveText('100%');
});

test('keyboard zoom and fit drawing work', async ({ page }) => {
  await page.goto('/?as=zoom-keys');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  await page.keyboard.press('Control+Equal');
  await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveText('125%');
  await page.keyboard.press('Control+Minus');
  await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveText('100%');
  await page.keyboard.press('Control+Equal');
  await page.keyboard.press('Control+0');
  await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveText('100%');

  // Fit button is available with the same behaviour as 0.
  await expect(page.getByRole('button', { name: 'Fit drawing' })).toBeVisible();
});
```

- [ ] **Step 2: Run tests and verify they fail**

Run: `cd client && npx playwright test e2e/workshop-view.spec.ts`  
Expected: FAIL (zoom buttons/shortcuts missing).

- [ ] **Step 3: Implement controls and shortcuts**

- `ToolsBar`: add zoom group (minus, percentage reset, plus) and rename the existing center button to Fit drawing with tooltip and `0`; props as above.
- `UiRoot`/`main.tsx`: track viewport zoom (via `onViewportChange`), pass `zoom`/callbacks; `Zoom in`/`Zoom out` use factor `1.25`/`0.8`; reset sets 100% around viewport centre; fit calls `canvas.fitToContent()`.
- `BoardCanvas`: `zoomBy(factor, anchor?)` clamps and uses `zoomAt`; keyboard handling in `onKey`: `Cmd/Ctrl + =` (also `+`/`Equal`) zoom in, `Cmd/Ctrl + -` zoom out, `Cmd/Ctrl + 0` fit; plain `+`/`-` keep reorder. `event.preventDefault()` for these browser-zoom shortcuts.
- `fitToContent`: compute padded content bounds, scale `min((w-2*pad)/bw, (h-2*pad)/bh, 1)` clamped `[MIN_ZOOM, 1]`, centre bounds; empty resets `{0,0,1}`. Change `0` and existing center action to fit.
- Update `ShortcutsDialog` View section with `Cmd/Ctrl + =`, `Cmd/Ctrl + -`, `Cmd/Ctrl + 0` / Fit drawing and updated center wording.
- Update existing `smoke.spec.ts` center-view test for the new `Fit drawing` label/behaviour (single small shape still fits at 100% centred, so existing drag assertions remain). Update README rotation/zoom wording and `docs/architecture/client-technology.md` (currently says “there is no zoom”); keep CHANGELOG entry for final task or add here.

- [ ] **Step 4: Run tests and verify**

Run: `cd client && npm run typecheck && npx playwright test e2e/workshop-view.spec.ts e2e/smoke.spec.ts -g "zoom|fit drawing|center drawing|hand tool|two-finger scroll"`  
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add client/src/canvas.ts client/src/ui/ToolsBar.tsx client/src/ui/UiRoot.tsx client/src/main.tsx client/src/ui/ShortcutsDialog.tsx client/e2e/smoke.spec.ts client/e2e/workshop-view.spec.ts README.md docs/architecture/client-technology.md
git commit -m "feat(client): add zoom controls and fit drawing"
```

---

### Task 3: Grid toggle in the app menu and grid rendering

**Files:**
- Create: `client/src/grid.ts`
- Modify: `client/src/canvas.ts`
- Modify: `client/src/theme/colors.ts`
- Modify: `client/src/ui/AppMenu.tsx`
- Modify: `client/src/ui/UiRoot.tsx`
- Modify: `client/src/main.tsx`
- Modify: `client/src/components/ui/dropdown-menu.tsx` (add checkbox item wrapper if needed)
- Test: `client/e2e/workshop-view.spec.ts`

**Interfaces:**
- Consumes: `Viewport` from Task 1.
- Produces:
  - `client/src/grid.ts`: `export const GRID_SIZE = 20; export const SNAP_RADIUS = 8; export function gridStepForZoom(zoom: number): number` (20 when `20*zoom >= 8`, else every 4th line = 80) and snap helper signatures used by Task 4: `snapValue(value: number, threshold: number): number`, `snapPointToGrid(point: Point, threshold: number): Point`, `snapBoxDelta(bounds: DragRect, dx: number, dy: number, threshold: number): { dx: number; dy: number }`.
  - `BoardCanvas.setGridEnabled(enabled: boolean): void` and `isGridEnabled(): boolean`; `gridEnabled` default from `localStorage.getItem('mori.grid') === '1'`.
  - `AppMenu` props `gridVisible: boolean`, `onToggleGrid: () => void`; menu item label **`Show/hide grid`** as `menuitemcheckbox` (checked state).
  - `UiRoot` state and `main.tsx` handler persist `mori.grid` and call `canvas.setGridEnabled`.

- [ ] **Step 1: Write failing menu/render tests**

Add:

```ts
test('the app menu toggles the grid and remembers it across reload', async ({ page }) => {
  await page.goto('/?as=grid-toggle');
  const box = await canvasBox(page);
  const pixelAt = async (x: number, y: number) =>
    page.evaluate(({ x, y }) => {
      const canvas = document.querySelector('canvas')!;
      const ctx = canvas.getContext('2d')!;
      const rect = canvas.getBoundingClientRect();
      const d = ctx.getImageData(x - rect.left, y - rect.top, 1, 1).data;
      return `#${[d[0], d[1], d[2]].map((v) => v!.toString(16).padStart(2, '0')).join('')}`;
    }, { x, y });

  // Board-space (100,100) is a grid intersection at default camera.
  expect(await pixelAt(box.x + 100, box.y + 100)).toBe('#ffffff');
  await page.getByRole('button', { name: 'Menu' }).click();
  const item = page.getByRole('menuitemcheckbox', { name: 'Show/hide grid' });
  await item.click();
  expect(await pixelAt(box.x + 100, box.y + 100)).not.toBe('#ffffff');

  await page.reload();
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.getByRole('menuitemcheckbox', { name: 'Show/hide grid' })).toBeChecked();
});
```

- [ ] **Step 2: Run and verify it fails**

Run: `cd client && npx playwright test e2e/workshop-view.spec.ts -g "grid and remembers"`  
Expected: FAIL (menu item missing).

- [ ] **Step 3: Implement toggle, persistence, and drawing**

- Add `GridController`-like state in `UiRoot` (or simple state initialized from `localStorage`) and pass toggle to `AppMenu`; add a `DropdownMenuCheckboxItem` wrapper in `components/ui/dropdown-menu.tsx` using Radix checkbox item + `Check` icon. Item text exactly `Show/hide grid`; toggle writes `localStorage.setItem('mori.grid', enabled ? '1' : '0')` and calls `canvas.setGridEnabled(enabled)`.
- Add theme-aware `GRID_COLOR` (`light: '#e5e7eb'`, `dark: '#2f2f35'`) in `theme/colors.ts`.
- In `BoardCanvas`: store `gridEnabled`; add `setGridEnabled`/`isGridEnabled`; in `render()` after background and before elements, when enabled draw board-space grid lines using `gridStepForZoom(zoom)`, with visible range computed from viewport and canvas CSS size (`left = -viewport.x/zoom`, etc.) and line width `1/zoom`. Do not draw when `inlineEditor`? Grid stays behind editor; fine. Emit render on toggle.
- Initialize canvas grid state from `localStorage` in `main.tsx` (or BoardCanvas constructor reading storage) so reload preserves it before React mounts.

- [ ] **Step 4: Run tests and verify**

Run: `cd client && npm run typecheck && npx playwright test e2e/workshop-view.spec.ts -g "grid and remembers"`  
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add client/src/grid.ts client/src/canvas.ts client/src/theme/colors.ts client/src/ui/AppMenu.tsx client/src/ui/UiRoot.tsx client/src/main.tsx client/src/components/ui/dropdown-menu.tsx client/e2e/workshop-view.spec.ts
git commit -m "feat(client): add Show/hide grid menu toggle and grid layer"
```

---

### Task 4: Magnetic snapping and final view verification

**Files:**
- Modify: `client/src/grid.ts`
- Modify: `client/src/canvas.ts`
- Test: `client/e2e/workshop-view.spec.ts`
- Docs: `CHANGELOG.md`, `README.md` (if not covered)

**Interfaces:**
- Consumes: `snapValue`, `snapPointToGrid`, `snapBoxDelta`, `SNAP_RADIUS`, `GRID_SIZE` from Task 3; `viewport` from Task 1.
- Produces: snapping integrated into move/draw/resize gestures; no new public signatures beyond `grid.ts` helpers. Threshold passed to snap helpers is `SNAP_RADIUS / this.viewport.zoom`.

- [ ] **Step 1: Write failing magnetic-snap tests**

Add tests for:
- Move snap inside radius and free outside radius (create at `202,202` with grid off, turn grid on, drag +80,+80 → snaps to `{x:280,y:280}`; create at `210,210`, drag +80,+80 → stays `{x:290,y:290}`; deterministic tie-break: scan left, right, top, bottom and keep the first strict minimum).
- Draw snap: with grid on, rectangle drag from `204,204` to `313,267` yields bounds `{x:200,y:200,width:120,height:60}`.
- Resize snap: rectangle `200,200,160,80`, drag SE handle from `(360,280)` to `(374,294)` (within 8px of `380,300`) → `width:180,height:100`.
- Shift bypass: grid on, Shift-drag ellipse from `(204,204)` to `(300,300)` yields `x:204,y:204,width:96,height:96` (not grid-snapped).
- Zoom-dependent radius at 400% (two separate cases fresh pages): create `x:202,y:203,width:160,height:80` with grid off, zoom 4× anchored at rect centre, enable grid; drag left 4 screen px (−1 board) → snaps x to 200; on a fresh page drag right 4 screen px (+1 board) → stays x=203 (offset 3 board > 2 board threshold).
- Low-zoom density: at 25% zoom around a point near board origin, assert a grid pixel exists near screen x≈21 (80 board units) but not near x≈11 (40 board units); allow a ±1px search window for antialiasing.
- Exports: with grid on and zoomed, native/draw.io exports contain the same elements as without grid/zoom; a PNG export at a grid intersection shows paper/background, not grid color.
- Cursor/editor coverage: at 400% zoom a shape-label textarea bounding box matches the zoomed element bounds; with two pages at 200% zoom the remote cursor SVG is mapped to the expected zoomed screen point while its icon box stays 22×22px.

- [ ] **Step 2: Run tests and verify they fail**

Run: `cd client && npx playwright test e2e/workshop-view.spec.ts`  
Expected: new snap tests FAIL (no snapping).

- [ ] **Step 3: Implement snapping in gestures**

Implement pure helpers in `grid.ts`:
- `snapValue(value, threshold)`: nearest multiple of `GRID_SIZE` within `threshold` (inclusive), else unchanged.
- `snapPointToGrid(point, threshold)`: independently snap x/y.
- `snapBoxDelta(bounds, dx, dy, threshold)`: for x evaluate moved left/right edges, for y top/bottom; choose nearest grid-line adjustment within threshold, first strict minimum wins; return adjusted delta.

Integrate in `BoardCanvas` when `gridEnabled` and the pointer gesture is not Shift-constrained:
- `applyMove`: after existing `constrainToDirections`, if grid on and not `constrain` (Shift), adjust `dx/dy` via `snapBoxDelta(unionBounds(dragBase originals), dx, dy, SNAP_RADIUS/zoom)`; keep live duplicate behavior consistent (snap using originals before clone translation; clones follow same delta).
- Draw creation (`onMove` draw branch / `constrainDraw`): snap start/end points/edges with `snapPointToGrid` using threshold `SNAP_RADIUS/zoom`; skip when Shift constraint applies.
- `applyResize`: after existing Shift/resize constraint, snap resulting handle/edge position(s) via `snapPointToGrid`/`snapValue`; skip when Shift held. Connector endpoint attachment resolution takes precedence over grid for free endpoints.
- Rotation remains untouched.
- Ensure `shiftKey` held skips magnetic snapping for that move/draw/resize step per spec; releasing Shift re-enables on next move.

- [ ] **Step 4: Update docs/changelog and run full verification**

Add `[Unreleased]` CHANGELOG entries for zoom, magnetic grid, and menu toggle; ensure README/client-tech wording covers zoom/grid shortcuts.
Run: `make verify`  
Expected: exit 0, all Playwright tests (including new `workshop-view.spec.ts`) pass.

- [ ] **Step 5: Commit**

```bash
git add client/src/grid.ts client/src/canvas.ts client/e2e/workshop-view.spec.ts CHANGELOG.md README.md docs/architecture/client-technology.md
git commit -m "feat(client): add magnetic grid snapping"
```
