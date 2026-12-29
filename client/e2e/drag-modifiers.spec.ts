import { test, expect, type Page } from '@playwright/test';

/**
 * Drag modifiers: Shift constrains a move to 45° steps, Alt/Option duplicates
 * the selection while dragging. Both are additive with each other.
 */

interface BoardElement {
  id?: string;
  type: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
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
): Promise<void> {
  await page.getByRole('button', { name: 'Rectangle' }).click();
  await page.mouse.move(box.x + at.x, box.y + at.y);
  await page.mouse.down();
  await page.mouse.move(box.x + at.x + 120, box.y + at.y + 80, { steps: 5 });
  await page.mouse.up();
}

/** Drag from the rectangle's centre by (dx, dy), holding the given modifiers. */
async function dragBy(
  page: Page,
  box: { x: number; y: number },
  centre: { x: number; y: number },
  delta: { x: number; y: number },
  modifiers: string[] = [],
): Promise<void> {
  for (const key of modifiers) await page.keyboard.down(key);
  await page.mouse.move(box.x + centre.x, box.y + centre.y);
  await page.mouse.down();
  await page.mouse.move(box.x + centre.x + delta.x, box.y + centre.y + delta.y, { steps: 5 });
  await page.mouse.up();
  for (const key of modifiers) await page.keyboard.up(key);
}

async function rectPositions(page: Page): Promise<{ x: number; y: number }[]> {
  const rects = (await boardElements(page)).filter((element) => element.type === 'rectangle');
  return rects
    .map((rect) => ({ x: Math.round(rect.x ?? 0), y: Math.round(rect.y ?? 0) }))
    .sort((a, b) => a.x - b.x || a.y - b.y);
}

async function rectStates(
  page: Page,
): Promise<{ x: number; y: number; rotation: number }[]> {
  const rects = (await boardElements(page)).filter((element) => element.type === 'rectangle');
  return rects
    .map((rect) => ({
      x: Math.round(rect.x ?? 0),
      y: Math.round(rect.y ?? 0),
      rotation: Math.round(rect.rotation ?? 0),
    }))
    .sort((a, b) => a.x - b.x || a.y - b.y);
}

async function cursor(page: Page): Promise<string> {
  return page.locator('canvas').evaluate((el) => getComputedStyle(el).cursor);
}

test('shift-drag constrains the move to the nearest axis', async ({ page }) => {
  await page.goto('/?as=drag-shift-axis');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  // (+100, +20) is nearer horizontal than diagonal: the vertical part is dropped.
  await dragBy(page, box, { x: 260, y: 240 }, { x: 100, y: 20 }, ['Shift']);

  await expect.poll(() => rectPositions(page)).toEqual([{ x: 300, y: 200 }]);
});

test('shift-drag snaps a rough diagonal to 45°', async ({ page }) => {
  await page.goto('/?as=drag-shift-diagonal');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  // (+80, +70) is within 22.5° of 45°, so both axes take the same step (75).
  await dragBy(page, box, { x: 260, y: 240 }, { x: 80, y: 70 }, ['Shift']);

  await expect.poll(() => rectPositions(page)).toEqual([{ x: 275, y: 275 }]);
});

test('alt-drag duplicates the selection and moves the copy', async ({ page }) => {
  await page.goto('/?as=drag-alt-copy');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await dragBy(page, box, { x: 260, y: 240 }, { x: 150, y: 0 }, ['Alt']);

  await expect.poll(() => rectPositions(page)).toEqual([
    { x: 200, y: 200 },
    { x: 350, y: 200 },
  ]);
});

test('alt-click without moving does not duplicate', async ({ page }) => {
  await page.goto('/?as=drag-alt-click');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.keyboard.down('Alt');
  await page.mouse.click(box.x + 260, box.y + 240);
  await page.keyboard.up('Alt');

  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);
});

test('shift and alt combine: a constrained duplicate', async ({ page }) => {
  await page.goto('/?as=drag-shift-alt');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await dragBy(page, box, { x: 260, y: 240 }, { x: 100, y: 20 }, ['Shift', 'Alt']);

  await expect.poll(() => rectPositions(page)).toEqual([
    { x: 200, y: 200 },
    { x: 300, y: 200 },
  ]);
});

test('shift-click still toggles the element out of the selection', async ({ page }) => {
  await page.goto('/?as=drag-shift-toggle');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  // Select it, then Shift-click without moving: it leaves the selection, so
  // Delete has nothing to remove.
  await page.mouse.click(box.x + 260, box.y + 240);
  await page.keyboard.down('Shift');
  await page.mouse.click(box.x + 260, box.y + 240);
  await page.keyboard.up('Shift');
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  // A plain click still selects, so Delete works.
  await page.mouse.click(box.x + 260, box.y + 240);
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await rectPositions(page)).length).toBe(0);
});

test('pressing Alt during a drag leaves the original and drags a copy', async ({ page }) => {
  await page.goto('/?as=drag-alt-mid');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.mouse.move(box.x + 260, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 340, box.y + 280, { steps: 5 }); // +80, +40
  await page.keyboard.down('Alt');
  await page.mouse.move(box.x + 380, box.y + 300, { steps: 5 }); // +120, +60 total
  await page.mouse.up();
  await page.keyboard.up('Alt');

  await expect.poll(() => rectPositions(page)).toEqual([
    { x: 200, y: 200 },
    { x: 320, y: 260 },
  ]);
});

test('pressing Alt mid-drag duplicates a multi-selection and restores the originals', async ({
  page,
}) => {
  await page.goto('/?as=drag-alt-mid-group');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await drawRect(page, box, { x: 400, y: 300 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(2);

  // Marquee both rectangles, then drag the selection.
  await page.mouse.move(box.x + 180, box.y + 180);
  await page.mouse.down();
  await page.mouse.move(box.x + 540, box.y + 400, { steps: 5 });
  await page.mouse.up();

  await page.mouse.move(box.x + 260, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 310, box.y + 270, { steps: 5 }); // +50, +30
  await page.keyboard.down('Alt');
  await page.mouse.move(box.x + 360, box.y + 300, { steps: 5 }); // +100, +60 total
  await page.mouse.up();
  await page.keyboard.up('Alt');

  await expect.poll(() => rectPositions(page)).toEqual([
    { x: 200, y: 200 },
    { x: 300, y: 260 },
    { x: 400, y: 300 },
    { x: 500, y: 360 },
  ]);
});

test('pressing Q during a drag rotates from the original position', async ({ page }) => {
  await page.goto('/?as=drag-q-mid');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  // Start dragging from above the centre, move the shape (+70, +30), then press
  // Shift+Q while still holding the pointer: it returns to the original spot
  // and rotates; the pointer ends 90° clockwise around the original centre.
  await page.mouse.move(box.x + 360, box.y + 310);
  await page.mouse.down();
  await page.mouse.move(box.x + 430, box.y + 340, { steps: 5 });
  await page.keyboard.down('Shift');
  await page.keyboard.down('q');
  await page.mouse.move(box.x + 360, box.y + 410, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('q');
  await page.keyboard.up('Shift');

  await expect.poll(() => rectStates(page)).toEqual([{ x: 300, y: 300, rotation: 90 }]);
});

test('pressing Q mid-drag rotates a multi-selection rigidly from original positions', async ({
  page,
}) => {
  await page.goto('/?as=drag-q-mid-group');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await drawRect(page, box, { x: 400, y: 300 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(2);

  // Marquee both rectangles; bounds x 200..520, y 200..380 → centre (360,290).
  await page.mouse.move(box.x + 180, box.y + 180);
  await page.mouse.down();
  await page.mouse.move(box.x + 540, box.y + 400, { steps: 5 });
  await page.mouse.up();

  await page.mouse.move(box.x + 260, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 270, { steps: 5 }); // moved before switching
  await page.keyboard.down('Shift');
  await page.keyboard.down('q');
  // Pointer was at (300,270): vector (-60,-20); +90° → (20,-60) → (380,230).
  await page.mouse.move(box.x + 380, box.y + 230, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('q');
  await page.keyboard.up('Shift');

  await expect.poll(() => rectStates(page)).toEqual([
    { x: 250, y: 350, rotation: 90 },
    { x: 350, y: 150, rotation: 90 },
  ]);
});

test('hovering an element with Q held shows the rotation cursor immediately', async ({ page }) => {
  await page.goto('/?as=cursor-rotate');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.mouse.move(box.x + 260, box.y + 240);
  expect(await cursor(page)).toBe('default');
  await page.keyboard.down('q');
  const rotate = await cursor(page);
  expect(rotate).toContain('url(');
  expect(rotate).toContain('grab');
  await page.keyboard.up('q');
  expect(await cursor(page)).toBe('default');
});

test('Option shows the copy cursor over an element but not over empty canvas', async ({ page }) => {
  await page.goto('/?as=cursor-copy');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.mouse.move(box.x + 260, box.y + 240);
  await page.keyboard.down('Alt');
  expect(await cursor(page)).toBe('copy');
  await page.mouse.move(box.x + 700, box.y + 600);
  expect(await cursor(page)).toBe('default');
  await page.mouse.move(box.x + 260, box.y + 240);
  expect(await cursor(page)).toBe('copy');
  await page.keyboard.up('Alt');
  expect(await cursor(page)).toBe('default');
});

test('Q takes cursor precedence over Option and Shift alone has no cursor effect', async ({
  page,
}) => {
  await page.goto('/?as=cursor-precedence');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.mouse.move(box.x + 260, box.y + 240);
  await page.keyboard.down('Shift');
  expect(await cursor(page)).toBe('default');
  await page.keyboard.down('Alt');
  expect(await cursor(page)).toBe('copy');
  await page.keyboard.down('q');
  expect(await cursor(page)).toContain('url(');
  await page.keyboard.up('q');
  expect(await cursor(page)).toBe('copy');
  await page.keyboard.up('Alt');
  await page.keyboard.up('Shift');
  expect(await cursor(page)).toBe('default');
});

test('pressing and releasing Q mid-drag toggles the rotation cursor', async ({ page }) => {
  await page.goto('/?as=cursor-mid-q');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.mouse.move(box.x + 260, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 260, { steps: 3 });
  await page.keyboard.down('q');
  expect(await cursor(page)).toContain('url(');
  await page.mouse.move(box.x + 300, box.y + 320, { steps: 3 });
  expect(await cursor(page)).toContain('url(');
  await page.keyboard.up('q');
  expect(await cursor(page)).toBe('default');
  await page.keyboard.down('q');
  expect(await cursor(page)).toContain('url(');
  await page.keyboard.up('q');
  expect(await cursor(page)).toBe('default');
  await page.mouse.up();
  expect(await cursor(page)).toBe('default');
});

test('pressing and releasing Option mid-drag toggles the copy cursor', async ({ page }) => {
  await page.goto('/?as=cursor-mid-alt');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.mouse.move(box.x + 260, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 260, { steps: 3 });
  await page.keyboard.down('Alt');
  expect(await cursor(page)).toBe('copy');
  await page.mouse.move(box.x + 330, box.y + 280, { steps: 3 });
  await page.keyboard.up('Alt');
  expect(await cursor(page)).toBe('default');
  await page.mouse.move(box.x + 350, box.y + 290, { steps: 3 });
  expect(await cursor(page)).toBe('default');
  await page.keyboard.down('Alt');
  expect(await cursor(page)).toBe('copy');
  await page.keyboard.up('Alt');
  expect(await cursor(page)).toBe('default');
  await page.mouse.up();
  expect(await cursor(page)).toBe('default');
});

test('hovering a resize handle keeps the resize cursor while Q or Option is held', async ({
  page,
}) => {
  await page.goto('/?as=cursor-handle');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.mouse.click(box.x + 260, box.y + 240);
  await page.mouse.move(box.x + 320, box.y + 280);
  const handleCursor = await cursor(page);
  expect(handleCursor).not.toBe('default');
  await page.keyboard.down('q');
  expect(await cursor(page)).toBe(handleCursor);
  await page.keyboard.up('q');
  await page.keyboard.down('Alt');
  expect(await cursor(page)).toBe(handleCursor);
  await page.keyboard.up('Alt');
});

test('pressing Option after Q mid-drag leaves the original and rotates a copy', async ({
  page,
}) => {
  await page.goto('/?as=drag-q-then-alt-mid');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  // Rect centre is (360,340). Start a move, switch to rotation at angle 0°,
  // rotate to 90°, then press Option: the original must stay unrotated and the
  // copy must keep rotating with the pointer.
  await page.mouse.move(box.x + 360, box.y + 310);
  await page.mouse.down();
  await page.mouse.move(box.x + 430, box.y + 340, { steps: 5 });
  await page.keyboard.down('q');
  await page.mouse.move(box.x + 360, box.y + 410, { steps: 8 }); // 90°
  await page.keyboard.down('Alt');
  await page.mouse.move(box.x + 290, box.y + 340, { steps: 8 }); // 180°
  await page.mouse.up();
  await page.keyboard.up('Alt');
  await page.keyboard.up('q');

  await expect.poll(() => rectStates(page)).toEqual([
    { x: 300, y: 300, rotation: 0 },
    { x: 300, y: 300, rotation: 180 },
  ]);
});

test('pressing Option then Q mid-drag rotates a copy from the original position', async ({
  page,
}) => {
  await page.goto('/?as=drag-alt-then-q-mid');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.mouse.move(box.x + 360, box.y + 310);
  await page.mouse.down();
  await page.mouse.move(box.x + 430, box.y + 340, { steps: 5 });
  await page.keyboard.down('Alt');
  await page.keyboard.down('q');
  await page.mouse.move(box.x + 360, box.y + 410, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('q');
  await page.keyboard.up('Alt');

  await expect.poll(() => rectStates(page)).toEqual([
    { x: 300, y: 300, rotation: 0 },
    { x: 300, y: 300, rotation: 90 },
  ]);
});

test('holding Q then Option before dragging rotates a copy', async ({ page }) => {
  await page.goto('/?as=drag-q-then-alt-start');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  // Rect centre is (360,340); press Q then Option, then drag from above the
  // centre to 90° clockwise around it.
  await page.mouse.move(box.x + 360, box.y + 310);
  await page.keyboard.down('q');
  await page.keyboard.down('Alt');
  await page.mouse.down();
  await page.mouse.move(box.x + 430, box.y + 340, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('Alt');
  await page.keyboard.up('q');

  await expect.poll(() => rectStates(page)).toEqual([
    { x: 300, y: 300, rotation: 0 },
    { x: 300, y: 300, rotation: 90 },
  ]);
});

test('releasing Q mid-drag stops rotating and moves from the original position', async ({
  page,
}) => {
  await page.goto('/?as=drag-q-release');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  // Start at (360,310), switch to rotation at angle 0°, rotate to 90° at
  // (360,410), then release Q: it stops rotating and moves with the pointer
  // delta from the gesture start (+40, +130 overall).
  await page.mouse.move(box.x + 360, box.y + 310);
  await page.mouse.down();
  await page.mouse.move(box.x + 430, box.y + 340, { steps: 5 });
  await page.keyboard.down('q');
  await page.mouse.move(box.x + 360, box.y + 410, { steps: 8 });
  await page.keyboard.up('q');
  await page.mouse.move(box.x + 400, box.y + 440, { steps: 5 });
  await page.mouse.up();

  await expect.poll(() => rectStates(page)).toEqual([{ x: 340, y: 430, rotation: 0 }]);
});

test('pressing Q again after releasing it resumes rotation from the original position', async ({
  page,
}) => {
  await page.goto('/?as=drag-q-retoggle');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.mouse.move(box.x + 360, box.y + 310);
  await page.mouse.down();
  await page.keyboard.down('q');
  await page.mouse.move(box.x + 430, box.y + 340, { steps: 5 }); // 90°
  await page.keyboard.up('q');
  await page.mouse.move(box.x + 430, box.y + 360, { steps: 3 }); // now moving
  await page.keyboard.down('q');
  // Rotation restarts from the current pointer direction (70,20); +90° lands
  // at (-20,70) → (340,410).
  await page.mouse.move(box.x + 340, box.y + 410, { steps: 8 });
  await page.mouse.up();
  await page.keyboard.up('q');

  await expect.poll(() => rectStates(page)).toEqual([{ x: 300, y: 300, rotation: 90 }]);
});

test('releasing Option mid-drag cancels the copy and moves the original', async ({ page }) => {
  await page.goto('/?as=drag-alt-release');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.mouse.move(box.x + 260, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 340, box.y + 280, { steps: 5 }); // +80, +40
  await page.keyboard.down('Alt');
  await page.mouse.move(box.x + 350, box.y + 285, { steps: 3 });
  await page.keyboard.up('Alt');
  await page.mouse.move(box.x + 380, box.y + 300, { steps: 5 }); // +120, +60 total
  await page.mouse.up();

  await expect.poll(() => rectPositions(page)).toEqual([{ x: 320, y: 260 }]);
});

test('releasing Option during a rotation cancels the copy and keeps rotating the original', async ({
  page,
}) => {
  await page.goto('/?as=drag-q-alt-release');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await page.mouse.move(box.x + 360, box.y + 310);
  await page.mouse.down();
  await page.mouse.move(box.x + 430, box.y + 340, { steps: 5 });
  await page.keyboard.down('q');
  await page.mouse.move(box.x + 360, box.y + 410, { steps: 8 }); // 90°
  await page.keyboard.down('Alt');
  await page.keyboard.up('Alt');
  await page.mouse.up();
  await page.keyboard.up('q');

  await expect.poll(() => rectStates(page)).toEqual([{ x: 300, y: 300, rotation: 90 }]);
});

test('releasing Shift mid-drag immediately removes the move constraint', async ({ page }) => {
  await page.goto('/?as=drag-shift-release');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  // (+100, +20) snaps to (+100, 0) while Shift is held; releasing Shift
  // without moving the pointer immediately restores the free (+100, +20).
  await page.mouse.move(box.x + 260, box.y + 240);
  await page.mouse.down();
  await page.keyboard.down('Shift');
  await page.mouse.move(box.x + 360, box.y + 260, { steps: 5 });
  await page.keyboard.up('Shift');
  await page.mouse.up();

  await expect.poll(() => rectPositions(page)).toEqual([{ x: 300, y: 220 }]);
});

test('undo takes back a duplicated drag in one step', async ({ page }) => {
  await page.goto('/?as=drag-alt-undo');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await rectPositions(page)).length).toBe(1);

  await dragBy(page, box, { x: 260, y: 240 }, { x: 150, y: 0 }, ['Alt']);
  await expect.poll(async () => (await rectPositions(page)).length).toBe(2);

  await page.keyboard.press('Control+z');
  await expect.poll(() => rectPositions(page)).toEqual([{ x: 200, y: 200 }]);
});
