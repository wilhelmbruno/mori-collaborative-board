import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

/**
 * Zoomed camera core: pointer-anchored zoom (ctrl-wheel), screen-constant
 * selection affordances, tablet two-finger touch pinch, and Safari trackpad
 * gesture events. The board model and wire protocol are unchanged.
 *
 * Magnetic snapping: move/draw/resize snap to the 20-unit grid within
 * `SNAP_RADIUS` screen pixels, Shift bypasses snapping, the magnetic radius
 * scales with zoom, the grid thins out at low zoom, and exports stay
 * camera/grid independent.
 */

interface BoardElement {
  id: string;
  type: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
  points?: { x: number; y: number }[];
  startBinding?: { elementId: string; side?: string; anchor?: { x: number; y: number } };
  endBinding?: { elementId: string; side?: string; anchor?: { x: number; y: number } };
}

async function boardElements(page: Page): Promise<BoardElement[]> {
  return page.evaluate(async () => {
    const as = new URLSearchParams(location.search).get('as');
    const q = as ? `?as=${encodeURIComponent(as)}` : '';
    const boards = (await (await fetch(`/api/boards${q}`)).json()) as { id: string }[];
    if (boards.length === 0) return [];
    const board = (await (await fetch(`/api/boards/${boards[0]!.id}${q}`)).json()) as {
      elements: BoardElement[];
    };
    return board.elements;
  });
}

async function canvasBox(
  page: Page,
): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await page.locator('canvas').boundingBox();
  if (!box) throw new Error('canvas has no bounding box');
  return box;
}

async function drawRect(
  page: Page,
  box: { x: number; y: number },
  at: { x: number; y: number },
  size = { width: 120, height: 80 },
): Promise<void> {
  await page.getByRole('button', { name: 'Rectangle' }).click();
  await page.mouse.move(box.x + at.x, box.y + at.y);
  await page.mouse.down();
  await page.mouse.move(box.x + at.x + size.width, box.y + at.y + size.height, { steps: 5 });
  await page.mouse.up();
}

function rects(page: Page): Promise<BoardElement[]> {
  return boardElements(page).then((elements) =>
    elements.filter((element) => element.type === 'rectangle'),
  );
}

/** Dispatch synthetic touch events on the canvas (used for pinch and touch tests). */
async function dispatchTouch(
  page: Page,
  box: { x: number; y: number },
  type: string,
  touches: Array<{ x: number; y: number }>,
): Promise<void> {
  await page.evaluate(
    ({ type, touches, left, top }) => {
      const target = document.querySelector('canvas')!;
      const list = touches.map(
        (t, i) => new Touch({ identifier: i + 1, target, clientX: left + t.x, clientY: top + t.y }),
      );
      target.dispatchEvent(
        new TouchEvent(type, {
          bubbles: true,
          cancelable: true,
          touches: list,
          targetTouches: list,
          changedTouches: list,
        }),
      );
    },
    { type, touches, left: box.x, top: box.y },
  );
}

test('zooming at the pointer keeps the board point and drags in board units', async ({ page }) => {
  await page.goto('/?as=zoom-pointer');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  const centre = { x: 280, y: 240 };
  await page.mouse.move(box.x + centre.x, box.y + centre.y);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, 100); // zoom out: factor = exp(-0.15)
  await page.keyboard.up('Control');

  // The grabbed board point stays under the pointer; dragging 100 screen px
  // moves the shape 100 / exp(-0.15) board units.
  await page.mouse.move(box.x + centre.x, box.y + centre.y);
  await page.mouse.down();
  await page.mouse.move(box.x + centre.x + 100, box.y + centre.y, { steps: 5 });
  await page.mouse.up();
  const expectedX = Math.round(200 + 100 / Math.exp(-0.15));
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      return r ? Math.round(r.x ?? 0) : null;
    })
    .toBe(expectedX);
});

test('selection handles stay screen-sized and usable when zoomed', async ({ page }) => {
  await page.goto('/?as=zoom-resize');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  // Select the rectangle so its resize handles are shown (drawing does not
  // auto-select), then zoom out to 50% around the top-left corner and drag that handle.
  await page.mouse.click(box.x + 280, box.y + 240);
  await page.mouse.move(box.x + 200, box.y + 200);
  await zoomBy(page, 0.5);
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 160, box.y + 160, { steps: 5 }); // -40 screen = -80 board
  await page.mouse.up();
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      if (!r) return null;
      return { x: Math.round(r.x ?? 0), y: Math.round(r.y ?? 0), width: Math.round(r.width ?? 0) };
    })
    .toEqual({ x: 120, y: 120, width: 240 });
});

test('two-finger touch pinch zooms around the centroid and cancels a half-started stroke', async ({ page }) => {
  await page.goto('/?as=zoom-touch-pinch');
  const box = await canvasBox(page);

  // Start a single-finger draw: a touchstart followed by the browser's synthetic
  // mousedown. Then land a second finger: the draw is cancelled and the pinch
  // (distance 200 → 100 = 0.5×) zooms around the centroid (350,300).
  await page.mouse.move(box.x + 200, box.y + 200);
  await dispatchTouch(page, box, 'touchstart', [{ x: 200, y: 200 }]);
  await page.mouse.down();
  await dispatchTouch(page, box, 'touchstart', [{ x: 250, y: 300 }, { x: 450, y: 300 }]);
  await dispatchTouch(page, box, 'touchmove', [{ x: 300, y: 300 }, { x: 400, y: 300 }]);
  await dispatchTouch(page, box, 'touchend', []);
  await page.mouse.up();
  await expect.poll(async () => (await boardElements(page)).length).toBe(0);

  // Drawing now from the pinch centroid + 100 screen px gives 200 board units.
  await drawRect(page, box, { x: 350, y: 300 }, { width: 100, height: 100 });
  await expect.poll(async () => {
    const r = (await rects(page))[0];
    if (!r) return null;
    return { x: Math.round(r.x ?? 0), y: Math.round(r.y ?? 0), width: Math.round(r.width ?? 0) };
  }).toEqual({ x: 350, y: 300, width: 200 });
});

test('a single-finger touch still starts a draw through the mouse path', async ({ page }) => {
  await page.goto('/?as=zoom-single-touch');
  const box = await canvasBox(page);

  // A single-finger touchstart is followed by the browser's synthetic mouse
  // events. The draw must start (the pinch guard must not suppress it).
  await page.mouse.move(box.x + 200, box.y + 200);
  await dispatchTouch(page, box, 'touchstart', [{ x: 200, y: 200 }]);
  await page.mouse.down();
  await page.mouse.move(box.x + 360, box.y + 280, { steps: 5 });
  await page.mouse.up();
  await dispatchTouch(page, box, 'touchend', []);

  await expect.poll(async () => (await rects(page)).length).toBe(1);
  await expect.poll(async () => {
    const r = (await rects(page))[0];
    if (!r) return null;
    return { x: Math.round(r.x ?? 0), y: Math.round(r.y ?? 0), width: Math.round(r.width ?? 0) };
  }).toEqual({ x: 200, y: 200, width: 160 });
});

test('pinch during a line-endpoint resize restores the line geometry', async ({ page }) => {
  await page.goto('/?as=zoom-line-resize-abandon');
  const box = await canvasBox(page);

  // Draw a line (200,300) → (300,400) and select it.
  await page.getByRole('button', { name: 'Line' }).click();
  await page.mouse.move(box.x + 200, box.y + 300);
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 400, { steps: 5 });
  await page.mouse.up();
  await page.mouse.click(box.x + 250, box.y + 350);

  // Grab the end handle and drag it, then land a second finger: the pinch
  // abandons the resize and must roll the endpoint back.
  await page.mouse.move(box.x + 300, box.y + 400);
  await page.mouse.down();
  await page.mouse.move(box.x + 350, box.y + 350, { steps: 5 });
  await dispatchTouch(page, box, 'touchstart', [{ x: 500, y: 300 }, { x: 600, y: 300 }]);
  await dispatchTouch(page, box, 'touchend', []);
  await page.mouse.up();

  // The line is still selected. Drag its body by (50,50): the persisted
  // geometry reveals whether the abandoned resize was rolled back.
  await page.mouse.move(box.x + 250, box.y + 350);
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 400, { steps: 5 });
  await page.mouse.up();

  await expect.poll(async () => {
    const line = (await boardElements(page)).find((e) => e.type === 'line');
    return line?.points?.map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
  }).toEqual([{ x: 250, y: 350 }, { x: 350, y: 450 }]);
});

test('pinch during an alt-duplicate drag restores selection to the originals', async ({ page }) => {
  await page.goto('/?as=zoom-alt-abandon');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  // Select it, then start an Alt-drag that creates a duplicate.
  await page.mouse.click(box.x + 280, box.y + 240);
  await page.keyboard.down('Alt');
  await page.mouse.move(box.x + 280, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 330, box.y + 240, { steps: 5 });
  // Land a second finger: the pinch abandons the drag, dropping the copy.
  await dispatchTouch(page, box, 'touchstart', [{ x: 500, y: 300 }, { x: 600, y: 300 }]);
  await dispatchTouch(page, box, 'touchend', []);
  await page.mouse.up();
  await page.keyboard.up('Alt');

  // Only the original remains, and it is selected again: Delete removes it.
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await rects(page)).length).toBe(0);
});

test('Safari trackpad gesture events zoom around the gesture point', async ({ page }) => {
  await page.goto('/?as=zoom-safari-gesture');
  const box = await canvasBox(page);
  await page.evaluate(({ x, y }) => {
    const target = document.querySelector('canvas')!;
    for (const [type, scale] of [['gesturestart', 1], ['gesturechange', 0.5], ['gestureend', 0.5]] as const) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { scale, clientX: x, clientY: y });
      target.dispatchEvent(event);
    }
  }, { x: box.x + 350, y: box.y + 300 });
  await drawRect(page, box, { x: 350, y: 300 }, { width: 150, height: 150 });
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      return r ? Math.round(r.width ?? 0) : null;
    })
    .toBe(300);
});

test('toolbar zoom controls clamp to 25% and 100% and can reset', async ({ page }) => {
  await page.goto('/?as=zoom-toolbar');
  const zoomIn = page.getByRole('button', { name: 'Zoom in' });
  const zoomOut = page.getByRole('button', { name: 'Zoom out' });
  const reset = page.getByRole('button', { name: 'Reset zoom' });

  await expect(zoomIn).toBeDisabled();
  await expect(reset).toHaveText('100%');
  for (let i = 0; i < 7; i += 1) await zoomOut.click();
  await expect(reset).toHaveText('25%');
  await expect(zoomOut).toBeDisabled();
  await reset.click();
  await expect(reset).toHaveText('100%');
});

test('keyboard zoom and fit drawing work', async ({ page }) => {
  await page.goto('/?as=zoom-keys');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  await page.keyboard.press('Control+Equal');
  await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveText('100%');
  await page.keyboard.press('Control+Minus');
  await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveText('80%');
  await page.keyboard.press('Control+Equal');
  await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveText('100%');
  await page.keyboard.press('Control+Minus');
  await page.keyboard.press('Control+0');
  await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveText('100%');

  // Fit button is available with the same behaviour as 0.
  await expect(page.getByRole('button', { name: 'Fit drawing' })).toBeVisible();
});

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
  // The grid still renders after reload: the canvas restores the per-user
  // preference and the checkbox mirrors it from the canvas (one owner, so the
  // UI state and the rendered grid cannot desync). Wait for the app to boot
  // and create the canvas before sampling a grid line.
  await page.locator('canvas').waitFor({ state: 'attached' });
  expect(await pixelAt(box.x + 100, box.y + 100)).not.toBe('#ffffff');
  await page.getByRole('button', { name: 'Menu' }).click();
  await expect(page.getByRole('menuitemcheckbox', { name: 'Show/hide grid' })).toBeChecked();
});

/** Turn the magnetic grid on (it defaults to off). */
async function enableGrid(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Show/hide grid' }).click();
}

/**
 * Zoom by `factor` around the current pointer position (ctrl+wheel, the
 * trackpad-pinch path). `deltaY` is chosen so `exp(-deltaY * 0.0015) == factor`,
 * matching the canvas wheel handler.
 */
async function zoomBy(page: Page, factor: number): Promise<void> {
  const deltaY = Math.round(-Math.log(factor) / 0.0015);
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, deltaY);
  await page.keyboard.up('Control');
}

/** Export the board as native JSON and return the parsed document. */
async function exportNativeJson(page: Page): Promise<Record<string, unknown>> {
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Export' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /Native JSON/ }).click();
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export' }).click();
  const path = await (await downloadPromise).path();
  if (!path) throw new Error('native JSON export produced no file');
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
}

/** Export the board as draw.io XML. */
async function exportDrawio(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Export' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /draw\.io/ }).click();
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export' }).click();
  const path = await (await downloadPromise).path();
  if (!path) throw new Error('draw.io export produced no file');
  return readFile(path, 'utf8');
}

/** Export the board as a PNG and return its bytes. */
async function exportPng(page: Page): Promise<Buffer> {
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Export' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /PNG image/ }).click();
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export' }).click();
  const path = await (await downloadPromise).path();
  if (!path) throw new Error('PNG export produced no file');
  return readFile(path);
}

/** True when any pixel in the given canvas region is darker than the paper. */
async function hasGridPixel(
  page: Page,
  xFrom: number,
  xTo: number,
  yFrom: number,
  yTo: number,
): Promise<boolean> {
  return page.evaluate(
    ({ xFrom, xTo, yFrom, yTo }) => {
      const canvas = document.querySelector('canvas')!;
      const ctx = canvas.getContext('2d')!;
      const rect = canvas.getBoundingClientRect();
      const data = ctx.getImageData(
        xFrom - rect.left,
        yFrom - rect.top,
        xTo - xFrom + 1,
        yTo - yFrom + 1,
      ).data;
      for (let i = 0; i < data.length; i += 4) {
        // Grid colour (#e5e7eb) and its antialiased blends sum well below the
        // white paper (#ffffff, sum 765).
        if ((data[i] ?? 0) + (data[i + 1] ?? 0) + (data[i + 2] ?? 0) < 750) return true;
      }
      return false;
    },
    { xFrom, xTo, yFrom, yTo },
  );
}

test('moving snaps to the grid inside the magnetic radius', async ({ page }) => {
  await page.goto('/?as=snap-move-in');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 202, y: 202 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  await enableGrid(page);

  // Drag the selection (+80,+80): the moved bounds land on (280,280).
  await page.mouse.move(box.x + 262, box.y + 242);
  await page.mouse.down();
  await page.mouse.move(box.x + 342, box.y + 322, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      if (!r) return null;
      return { x: Math.round(r.x ?? 0), y: Math.round(r.y ?? 0) };
    })
    .toEqual({ x: 280, y: 280 });
});

test('moving stays free outside the magnetic radius', async ({ page }) => {
  await page.goto('/?as=snap-move-out');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 210, y: 210 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  await enableGrid(page);

  await page.mouse.move(box.x + 270, box.y + 250);
  await page.mouse.down();
  await page.mouse.move(box.x + 350, box.y + 330, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      if (!r) return null;
      return { x: Math.round(r.x ?? 0), y: Math.round(r.y ?? 0) };
    })
    .toEqual({ x: 290, y: 290 });
});

test('move snapping aligns the nearest moved edge, not just the top-left corner', async ({ page }) => {
  await page.goto('/?as=snap-move-edge');
  const box = await canvasBox(page);
  // Width 150 is not a multiple of 20, so the left and right edges cannot both
  // sit on the grid. +7 puts the right edge (357) 3 units from 360 and the left
  // edge (207) 7 units from 200: the right edge wins and the box lands on 210.
  await drawRect(page, box, { x: 200, y: 200 }, { width: 150, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  await enableGrid(page);

  await page.mouse.move(box.x + 275, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 282, box.y + 240, { steps: 3 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      return r ? Math.round(r.x ?? 0) : null;
    })
    .toBe(210);
});

test('move snapping tie-breaks to the first (left/top) edge', async ({ page }) => {
  await page.goto('/?as=snap-move-tie');
  const box = await canvasBox(page);
  // +5 puts the left edge 5 from 200 and the right edge 5 from 360: an exact
  // tie, so the left edge wins and the box stays on x=200.
  await drawRect(page, box, { x: 200, y: 200 }, { width: 150, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  await enableGrid(page);

  await page.mouse.move(box.x + 275, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 280, box.y + 240, { steps: 3 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      return r ? Math.round(r.x ?? 0) : null;
    })
    .toBe(200);
});

test('drawing snaps the start and end points to the grid', async ({ page }) => {
  await page.goto('/?as=snap-draw');
  const box = await canvasBox(page);
  await enableGrid(page);

  await page.getByRole('button', { name: 'Rectangle' }).click();
  await page.mouse.move(box.x + 204, box.y + 204);
  await page.mouse.down();
  await page.mouse.move(box.x + 313, box.y + 267, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      if (!r) return null;
      return {
        x: Math.round(r.x ?? 0),
        y: Math.round(r.y ?? 0),
        width: Math.round(r.width ?? 0),
        height: Math.round(r.height ?? 0),
      };
    })
    .toEqual({ x: 200, y: 200, width: 120, height: 60 });
});

test('resizing snaps the moved handle to the grid', async ({ page }) => {
  await page.goto('/?as=snap-resize');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  await enableGrid(page);

  // Select so the handles appear, then drag the SE handle 14px toward (380,300).
  await page.mouse.click(box.x + 280, box.y + 240);
  await page.mouse.move(box.x + 360, box.y + 280);
  await page.mouse.down();
  await page.mouse.move(box.x + 374, box.y + 294, { steps: 3 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      if (!r) return null;
      return { width: Math.round(r.width ?? 0), height: Math.round(r.height ?? 0) };
    })
    .toEqual({ width: 180, height: 100 });
});

test('Shift bypasses magnetic snapping while drawing', async ({ page }) => {
  await page.goto('/?as=snap-shift');
  const box = await canvasBox(page);
  await enableGrid(page);

  await page.getByRole('button', { name: 'Ellipse' }).click();
  await page.mouse.move(box.x + 204, box.y + 204);
  await page.keyboard.down('Shift');
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 300, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect
    .poll(async () => {
      const e = (await boardElements(page)).find((el) => el.type === 'ellipse');
      if (!e) return null;
      return {
        x: Math.round(e.x ?? 0),
        y: Math.round(e.y ?? 0),
        width: Math.round(e.width ?? 0),
        height: Math.round(e.height ?? 0),
      };
    })
    .toEqual({ x: 204, y: 204, width: 96, height: 96 });
});

test('grid on: a connector end over an off-grid shape edge attaches, a free end still snaps', async ({ page }) => {
  await page.goto('/?as=snap-draw-attach');
  const box = await canvasBox(page);

  // Draw the target rectangle with the grid off so its left edge (x=405) sits
  // off-grid: the nearest grid line (400) is 5 units away, inside the magnetic
  // radius. A grid-snapped endpoint would land at x=400, just outside the shape.
  // (Coordinates stay right of/below the app menu, which remains open after the
  // grid toggle, so the draw is not swallowed by it.)
  await drawRect(page, box, { x: 405, y: 405 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  const target = (await rects(page))[0]!;
  await enableGrid(page);

  // Arrow from a free, off-grid start (304,444) to the target's left-edge
  // midpoint (405,445). Attachment must win over grid snapping on the end, while
  // the free start endpoint still snaps to the grid.
  await page.getByRole('button', { name: 'Arrow' }).click();
  await page.mouse.move(box.x + 304, box.y + 444);
  await page.mouse.down();
  await page.mouse.move(box.x + 405, box.y + 445, { steps: 5 });
  await page.mouse.up();

  await expect
    .poll(async () => {
      const line = (await boardElements(page)).find((e) => e.type === 'line');
      if (!line) return null;
      const [start, end] = line.points ?? [];
      return {
        start: start ? { x: Math.round(start.x), y: Math.round(start.y) } : null,
        end: end ? { x: Math.round(end.x), y: Math.round(end.y) } : null,
        endBinding: line.endBinding ?? null,
      };
    })
    .toEqual({
      start: { x: 300, y: 440 },
      end: { x: 405, y: 445 },
      endBinding: { elementId: target.id, side: 'left' },
    });
});

test('magnetic radius scales with zoom: a 9-unit offset snaps at 50%', async ({ page }) => {
  await page.goto('/?as=snap-zoom-left');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 209, y: 205 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  // Zoom out to 50% around the rectangle centre (289,245); the centre stays under the pointer.
  await page.mouse.move(box.x + 289, box.y + 245);
  await zoomBy(page, 0.5);
  await enableGrid(page);

  // Drag right 1 screen px = +2 board: x=211 is 9 board units from 220, within
  // the 8/0.5 = 16 board-unit threshold, so it snaps to 220.
  await page.mouse.move(box.x + 289, box.y + 245);
  await page.mouse.down();
  await page.mouse.move(box.x + 290, box.y + 245, { steps: 3 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      return r ? Math.round(r.x ?? 0) : null;
    })
    .toBe(220);
});

test('magnetic radius scales with zoom: the same offset stays free at 100%', async ({ page }) => {
  await page.goto('/?as=snap-zoom-right');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 209, y: 205 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  await enableGrid(page);

  // Drag right 1 screen px = +1 board: x=210 is 10 board units from 200, beyond
  // the 8 board-unit threshold at 100%, so it stays put (while y snaps).
  await page.mouse.move(box.x + 289, box.y + 245);
  await page.mouse.down();
  await page.mouse.move(box.x + 290, box.y + 245, { steps: 3 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      if (!r) return null;
      return { x: Math.round(r.x ?? 0), y: Math.round(r.y ?? 0) };
    })
    .toEqual({ x: 210, y: 200 });
});

test('the grid thins out at low zoom (80-unit lines, not 20)', async ({ page }) => {
  await page.goto('/?as=grid-low-zoom');
  const box = await canvasBox(page);
  await enableGrid(page);

  // Zoom to 25% around a point near the board origin (1,1), so the 80-unit line
  // lands near screen x≈21 while the 40-unit position (no line) is near x≈11.
  // Sample a narrow band between two horizontal lines so only a vertical line
  // can match.
  await page.mouse.move(box.x + 1, box.y + 1);
  await zoomBy(page, 0.25);

  await expect.poll(() => hasGridPixel(page, 19, 23, 25, 37)).toBe(true);
  expect(await hasGridPixel(page, 9, 13, 25, 37)).toBe(false);
});

test('exports are unchanged by the grid and zoom', async ({ page }) => {
  await page.goto('/?as=export-grid-zoom');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  await page.mouse.dblclick(box.x + 280, box.y + 240);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Grid test');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  const beforeJson = await exportNativeJson(page);
  const beforeDrawio = await exportDrawio(page);
  const beforePng = await exportPng(page);

  // Turning the grid on and zooming must not leak into any export format.
  await enableGrid(page);
  await page.mouse.move(box.x + 280, box.y + 240);
  await zoomBy(page, 0.5);
  // The zoom re-renders the React chrome (root.render); give the app menu a
  // beat to settle before driving it again.
  await page.waitForTimeout(300);

  const afterJson = await exportNativeJson(page);
  const afterDrawio = await exportDrawio(page);
  const afterPng = await exportPng(page);

  expect(afterJson).toEqual(beforeJson);
  // draw.io embeds an export-time `modified` timestamp; everything else must match.
  const normalizeDrawio = (xml: string) => xml.replace(/modified="[^"]*"/g, 'modified=""');
  expect(normalizeDrawio(afterDrawio)).toBe(normalizeDrawio(beforeDrawio));
  // Byte-identical PNG proves grid lines and the zoomed camera never enter the raster.
  expect(Buffer.compare(beforePng, afterPng)).toBe(0);
});

test('a shape-label editor matches the zoomed element bounds at 50%', async ({ page }) => {
  await page.goto('/?as=editor-zoom');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  await page.mouse.move(box.x + 280, box.y + 240);
  await zoomBy(page, 0.5);

  await page.mouse.dblclick(box.x + 280, box.y + 240);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  const editorBox = await editor.boundingBox();
  expect(editorBox).not.toBeNull();
  // Centred on the (zoom-anchored) element centre, and scaled down 2×.
  expect(Math.abs(editorBox!.x + editorBox!.width / 2 - (box.x + 280))).toBeLessThan(3);
  expect(Math.abs(editorBox!.y + editorBox!.height / 2 - (box.y + 240))).toBeLessThan(3);
  expect(editorBox!.width).toBeGreaterThan(60);
  expect(editorBox!.width).toBeLessThan(110);
});

test('remote cursors map through the zoom and stay screen-sized', async ({ browser }) => {
  const aliceContext = await browser.newContext();
  const alice = await aliceContext.newPage();
  await alice.goto('/');
  await alice.getByRole('button', { name: 'Menu' }).click();
  await alice.getByRole('menuitem', { name: 'Invite link' }).click();
  const inviteUrl = new URL(
    await alice.getByRole('textbox', { name: 'Invite link' }).inputValue(),
  );
  // Close the invite dialog so it does not hide the toolbar (aria-hidden) later.
  await alice.keyboard.press('Escape');

  const bobContext = await browser.newContext();
  const bob = await bobContext.newPage();
  inviteUrl.searchParams.set('as', 'bob');
  await bob.goto(inviteUrl.toString());
  await expect(bob.getByRole('button', { name: 'Rectangle' })).toBeVisible();

  // Both zoom to 50% around the same screen point, so their cameras match.
  for (const page of [alice, bob]) {
    await page.mouse.move(100, 100);
    await zoomBy(page, 0.5);
    await expect(page.getByRole('button', { name: 'Reset zoom' })).toHaveText('50%');
  }

  // Alice's board point under screen (200,100) is (300,100); Bob maps it back
  // through his 50% camera, so the cursor tip lands at (200,100).
  await alice.mouse.move(200, 100);

  const svg = bob.locator('[data-testid="remote-cursor"] svg').first();
  await expect(svg).toBeVisible();
  const svgBox = await svg.boundingBox();
  expect(svgBox).not.toBeNull();
  expect(svgBox!.width).toBeCloseTo(22, 0);
  expect(svgBox!.height).toBeCloseTo(22, 0);
  expect(svgBox!.x).toBeCloseTo(200, 0);
  expect(svgBox!.y).toBeCloseTo(100, 0);

  await aliceContext.close();
  await bobContext.close();
});
