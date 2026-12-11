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
