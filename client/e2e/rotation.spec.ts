import { test, expect, type Page } from '@playwright/test';

/**
 * Element rotation: hold Q and drag to rotate the selection about its centre.
 * Shift snaps to 15°, Alt/Option duplicates while rotating. Rectangles,
 * ellipses and text rotate; connectors follow a rotated target instead.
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
  startBinding?: { elementId: string };
  endBinding?: { elementId: string };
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

/** Drag from `start` to `end` (both relative to the canvas), holding modifiers. */
async function dragWith(
  page: Page,
  box: { x: number; y: number },
  start: { x: number; y: number },
  end: { x: number; y: number },
  modifiers: string[] = [],
): Promise<void> {
  for (const key of modifiers) await page.keyboard.down(key);
  await page.mouse.move(box.x + start.x, box.y + start.y);
  await page.mouse.down();
  await page.mouse.move(box.x + end.x, box.y + end.y, { steps: 8 });
  await page.mouse.up();
  for (const key of modifiers) await page.keyboard.up(key);
}

function rects(page: Page): Promise<BoardElement[]> {
  return boardElements(page).then((elements) =>
    elements.filter((element) => element.type === 'rectangle'),
  );
}

function rotationOf(element: BoardElement): number {
  return Math.round(element.rotation ?? 0);
}

test('Q+drag rotates a rectangle about its centre', async ({ page }) => {
  await page.goto('/?as=rotate-basic');
  const box = await canvasBox(page);
  // Rectangle spans (300,300)-(420,380); centre (360,340).
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  // Grab 30px above the centre and swing 90° clockwise, snapping with Shift.
  await dragWith(page, box, { x: 360, y: 310 }, { x: 390, y: 340 }, ['q', 'Shift']);

  await expect.poll(async () => rotationOf((await rects(page))[0]!)).toBe(90);
  // The geometry is unchanged: rotation is about the centre, not a move.
  await expect.poll(async () => {
    const [rect] = await rects(page);
    return { x: Math.round(rect!.x ?? 0), y: Math.round(rect!.y ?? 0) };
  }).toEqual({ x: 300, y: 300 });
});

test('shift snaps a free rotation to 15° steps', async ({ page }) => {
  await page.goto('/?as=rotate-snap');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  // Swing roughly 47° (from -90° to -43° about the centre); Shift snaps to 45°.
  await dragWith(page, box, { x: 360, y: 310 }, { x: 404, y: 299 }, ['q', 'Shift']);

  await expect.poll(async () => rotationOf((await rects(page))[0]!)).toBe(45);
});

test('alt+Q duplicates the selection and rotates the copy', async ({ page }) => {
  await page.goto('/?as=rotate-alt');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  await dragWith(page, box, { x: 360, y: 310 }, { x: 390, y: 340 }, ['q', 'Alt', 'Shift']);

  await expect.poll(async () => {
    const all = await rects(page);
    return all.map(rotationOf).sort((a, b) => a - b);
  }).toEqual([0, 90]);
});

test('a rotated box is picked where it is drawn, not at its old bounds', async ({ page }) => {
  await page.goto('/?as=rotate-hit');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  await dragWith(page, box, { x: 360, y: 310 }, { x: 390, y: 340 }, ['q', 'Shift']);
  await expect.poll(async () => rotationOf((await rects(page))[0]!)).toBe(90);

  // (310,310) was inside the unrotated box but is outside the rotated one: a
  // click there selects nothing, so Delete leaves the shape alone.
  await page.mouse.click(box.x + 310, box.y + 310);
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  // (390,290) is outside the old bounds but inside the rotated box: it selects
  // and deletes.
  await page.mouse.click(box.x + 390, box.y + 290);
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await rects(page)).length).toBe(0);
});

test('an attached connector follows a rotated target', async ({ page }) => {
  await page.goto('/?as=rotate-connector');
  const box = await canvasBox(page);

  // Two boxes, then an arrow drawn from one centre to the other (auto-binds).
  await drawRect(page, box, { x: 150, y: 300 }, { width: 100, height: 80 });
  await drawRect(page, box, { x: 450, y: 300 }, { width: 100, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(2);

  await page.getByRole('button', { name: 'Arrow' }).click();
  await page.mouse.move(box.x + 200, box.y + 340);
  await page.mouse.down();
  await page.mouse.move(box.x + 500, box.y + 340, { steps: 8 });
  await page.mouse.up();

  const target = (await boardElements(page)).find(
    (element) => element.type === 'rectangle' && (element.x ?? 0) > 400,
  );
  expect(target?.id).toBeDefined();
  // Wait until the arrow is persisted and attached before capturing its endpoint.
  await expect
    .poll(async () => {
      const line = (await boardElements(page)).find((element) => element.type === 'line');
      return line?.endBinding?.elementId;
    })
    .toBe(target?.id);
  const line = (await boardElements(page)).find((element) => element.type === 'line');
  const endBefore = line!.points![1]!;

  // Rotate the right-hand box 90° about its own centre (500,340).
  await page.mouse.click(box.x + 500, box.y + 340);
  await dragWith(page, box, { x: 500, y: 310 }, { x: 530, y: 340 }, ['q', 'Shift']);
  await expect.poll(async () => {
    const rect = (await boardElements(page)).find((element) => element.id === target!.id);
    return rotationOf(rect!);
  }).toBe(90);

  await expect.poll(async () => {
    const updated = await boardElements(page);
    const updatedLine = updated.find((element) => element.type === 'line');
    const end = updatedLine?.points?.[1];
    return {
      bound: updatedLine?.endBinding?.elementId === target?.id,
      moved: !!end && (Math.round(end.x) !== Math.round(endBefore.x) || Math.round(end.y) !== Math.round(endBefore.y)),
    };
  }).toEqual({ bound: true, moved: true });
});

test('undo restores the rotation', async ({ page }) => {
  await page.goto('/?as=rotate-undo');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  await dragWith(page, box, { x: 360, y: 310 }, { x: 390, y: 340 }, ['q', 'Shift']);
  await expect.poll(async () => rotationOf((await rects(page))[0]!)).toBe(90);

  await page.keyboard.press('Control+z');
  await expect.poll(async () => rotationOf((await rects(page))[0]!)).toBe(0);
});
