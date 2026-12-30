import { test, expect, type Page } from '@playwright/test';

/**
 * Zoomed camera core: pointer-anchored zoom (ctrl-wheel), screen-constant
 * selection affordances, tablet two-finger touch pinch, and Safari trackpad
 * gesture events. The board model and wire protocol are unchanged.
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

test('selection handles stay screen-sized and usable when zoomed', async ({ page }) => {
  await page.goto('/?as=zoom-resize');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  // Select the rectangle so its resize handles are shown (drawing does not
  // auto-select), then zoom 4x around the top-left corner and drag that handle.
  await page.mouse.click(box.x + 280, box.y + 240);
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

test('two-finger touch pinch zooms around the centroid and cancels a half-started stroke', async ({ page }) => {
  await page.goto('/?as=zoom-touch-pinch');
  const box = await canvasBox(page);

  // Start a single-finger draw: a touchstart followed by the browser's synthetic
  // mousedown. Then land a second finger: the draw is cancelled and the pinch
  // (distance 100 → 200 = 2×) zooms around the centroid (350,300).
  await page.mouse.move(box.x + 200, box.y + 200);
  await dispatchTouch(page, box, 'touchstart', [{ x: 200, y: 200 }]);
  await page.mouse.down();
  await dispatchTouch(page, box, 'touchstart', [{ x: 300, y: 300 }, { x: 400, y: 300 }]);
  await dispatchTouch(page, box, 'touchmove', [{ x: 250, y: 300 }, { x: 450, y: 300 }]);
  await dispatchTouch(page, box, 'touchend', []);
  await page.mouse.up();
  await expect.poll(async () => (await boardElements(page)).length).toBe(0);

  // Drawing now from the pinch centroid + 100 screen px gives 50 board units.
  await drawRect(page, box, { x: 350, y: 300 }, { width: 100, height: 100 });
  await expect.poll(async () => {
    const r = (await rects(page))[0]!;
    return { x: Math.round(r.x ?? 0), y: Math.round(r.y ?? 0), width: Math.round(r.width ?? 0) };
  }).toEqual({ x: 350, y: 300, width: 50 });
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
    const r = (await rects(page))[0]!;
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
    for (const [type, scale] of [['gesturestart', 1], ['gesturechange', 1.5], ['gestureend', 1.5]] as const) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.assign(event, { scale, clientX: x, clientY: y });
      target.dispatchEvent(event);
    }
  }, { x: box.x + 350, y: box.y + 300 });
  await drawRect(page, box, { x: 350, y: 300 }, { width: 150, height: 150 });
  await expect.poll(async () => Math.round((await rects(page))[0]!.width ?? 0)).toBe(100);
});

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
