import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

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
  text?: string | { text: string };
  fontSize?: number;
  baseline?: number;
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

function rotationOf(element: BoardElement | undefined): number {
  return element ? Math.round(element.rotation ?? 0) : Number.NaN;
}

/** Rotate a point 90° clockwise around `pivot` (screen coordinates). */
function rotate90(point: { x: number; y: number }, pivot: { x: number; y: number }) {
  const dx = point.x - pivot.x;
  const dy = point.y - pivot.y;
  return { x: pivot.x - dy, y: pivot.y + dx };
}

/** The centre of a standalone text element's rendered ink bounds (board coords). */
function textCentre(page: Page, element: BoardElement): Promise<{ x: number; y: number }> {
  return page.evaluate((el) => {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    const size = el.fontSize ?? 20;
    ctx.font = `${size}px "Comic Relief"`;
    const metrics = ctx.measureText(el.text as string);
    const ascent = metrics.actualBoundingBoxAscent ?? 0;
    const descent = metrics.actualBoundingBoxDescent ?? 0;
    const top = (el.y ?? 0) + (el.baseline ?? size) - ascent;
    return {
      x: (el.x ?? 0) + (metrics.width ?? 0) / 2,
      y: top + (ascent + descent) / 2,
    };
  }, element);
}

async function exportDrawio(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Export' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /draw\.io/ }).click();
  const downloadPromise = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export' }).click();
  const download = await downloadPromise;
  const path = await download.path();
  if (!path) throw new Error('draw.io export did not produce a file');
  return readFile(path, 'utf8');
}

test('Q+drag rotates a rectangle about its centre', async ({ page }) => {
  await page.goto('/?as=rotate-basic');
  const box = await canvasBox(page);
  // Rectangle spans (300,300)-(420,380); centre (360,340).
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  // Grab 30px above the centre and swing 90° clockwise, snapping with Shift.
  await dragWith(page, box, { x: 360, y: 310 }, { x: 390, y: 340 }, ['q', 'Shift']);

  await expect.poll(async () => rotationOf((await rects(page))[0])).toBe(90);
  // The geometry is unchanged: rotation is about the centre, not a move.
  await expect.poll(async () => {
    const [rect] = await rects(page);
    return rect ? { x: Math.round(rect.x ?? 0), y: Math.round(rect.y ?? 0) } : null;
  }).toEqual({ x: 300, y: 300 });
});

test('shift snaps a free rotation to 15° steps', async ({ page }) => {
  await page.goto('/?as=rotate-snap');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  // Swing roughly 47° (from -90° to -43° about the centre); Shift snaps to 45°.
  await dragWith(page, box, { x: 360, y: 310 }, { x: 404, y: 299 }, ['q', 'Shift']);

  await expect.poll(async () => rotationOf((await rects(page))[0])).toBe(45);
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
  await expect.poll(async () => rotationOf((await rects(page))[0])).toBe(90);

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
    return rotationOf(rect);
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

test('a rotated shape label opens an editor rotated with the shape', async ({ page }) => {
  await page.goto('/?as=rotate-label-editor');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  await dragWith(page, box, { x: 360, y: 310 }, { x: 390, y: 340 }, ['q', 'Shift']);
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      return r ? Math.round(r.rotation ?? 0) : null;
    })
    .toBe(90);

  // Centre stays (360,340) after rotation.
  await page.mouse.dblclick(box.x + 360, box.y + 340);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  const transform = await editor.evaluate((el) => getComputedStyle(el).transform);
  expect(transform).not.toBe('none');
  // rotate(90deg): matrix(a≈0, b≈1, c≈-1, d≈0, ...).
  const m = transform.match(/matrix\(([^)]+)\)/)?.[1].split(',').map(Number) ?? [];
  expect(m).toHaveLength(6);
  expect(Math.abs(m[0]!)).toBeLessThan(0.01);
  expect(Math.abs(m[1]! - 1)).toBeLessThan(0.01);
  expect(Math.abs(m[2]! + 1)).toBeLessThan(0.01);
  expect(Math.abs(m[3]!)).toBeLessThan(0.01);
  const initialBox = await editor.boundingBox();
  expect(initialBox).not.toBeNull();
  expect(Math.abs(initialBox!.x + initialBox!.width / 2 - (box.x + 360))).toBeLessThan(2);
  expect(Math.abs(initialBox!.y + initialBox!.height / 2 - (box.y + 340))).toBeLessThan(2);
  // Typing a long label resizes/recentres the editor while keeping it centred.
  await editor.fill('A much longer rotated label that wraps across several lines');
  const resizedBox = await editor.boundingBox();
  expect(resizedBox).not.toBeNull();
  expect(Math.abs(resizedBox!.x + resizedBox!.width / 2 - (box.x + 360))).toBeLessThan(2);
  expect(Math.abs(resizedBox!.y + resizedBox!.height / 2 - (box.y + 340))).toBeLessThan(2);
  await editor.fill('Rotated label');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);
  await expect
    .poll(async () => {
      const label = (await rects(page))[0]?.text;
      return typeof label === 'string' ? label : label?.text;
    })
    .toBe('Rotated label');
});

test('a rotated standalone text opens an editor rotated with the text', async ({ page }) => {
  await page.goto('/?as=rotate-text-editor');
  const box = await canvasBox(page);
  await page.getByRole('button', { name: 'Text' }).click();
  await page.mouse.click(box.x + 300, box.y + 300);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Hello');
  await editor.press('Enter');
  await expect
    .poll(async () => (await boardElements(page)).find((el) => el.type === 'text')?.text)
    .toBe('Hello');
  const text = (await boardElements(page)).find((el) => el.type === 'text')!;
  const centre = await textCentre(page, text);

  // Select the text, then rotate 90° clockwise around its centre from a
  // known-inside grab point (offset like the other text tests).
  await page.mouse.click(box.x + 310, box.y + 315);
  const grep = { x: 310, y: 315 };
  const end = rotate90(grep, centre);
  await dragWith(page, box, grep, end, ['q', 'Shift']);
  await expect
    .poll(async () => {
      const rotated = (await boardElements(page)).find((el) => el.type === 'text');
      return Math.round(rotated?.rotation ?? 0);
    })
    .toBe(90);

  await page.mouse.dblclick(box.x + centre.x, box.y + centre.y);
  await expect(editor).toBeVisible();
  const transform = await editor.evaluate((el) => getComputedStyle(el).transform);
  const m = transform.match(/matrix\(([^)]+)\)/)?.[1].split(',').map(Number) ?? [];
  expect(m).toHaveLength(6);
  expect(Math.abs(m[0]!)).toBeLessThan(0.01);
  expect(Math.abs(m[1]! - 1)).toBeLessThan(0.01);
  expect(Math.abs(m[2]! + 1)).toBeLessThan(0.01);
  expect(Math.abs(m[3]!)).toBeLessThan(0.01);
  const origin = await editor.evaluate((el) => {
    const style = getComputedStyle(el);
    const [ox, oy] = style.transformOrigin.split(' ').map(Number.parseFloat);
    return {
      x: Number.parseFloat(el.style.left) + (ox ?? 0),
      y: Number.parseFloat(el.style.top) + (oy ?? 0),
    };
  });
  expect(Math.abs(origin.x - (box.x + centre.x))).toBeLessThan(2);
  expect(Math.abs(origin.y - (box.y + centre.y))).toBeLessThan(2);

  await editor.fill('Hello!');
  await editor.press('Enter');
  await expect
    .poll(async () => (await boardElements(page)).find((el) => el.type === 'text')?.text)
    .toBe('Hello!');
});

test('escape cancels a rotated label edit', async ({ page }) => {
  await page.goto('/?as=rotate-label-escape');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  await dragWith(page, box, { x: 360, y: 310 }, { x: 390, y: 340 }, ['q', 'Shift']);
  await expect.poll(async () => rotationOf((await rects(page))[0])).toBe(90);
  await page.mouse.dblclick(box.x + 360, box.y + 340);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Should not stick');
  await editor.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await rects(page))[0]?.text ?? null).toBeNull();
});

test('draw.io export includes element rotation', async ({ page }) => {
  await page.goto('/?as=rotate-drawio');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  await dragWith(page, box, { x: 360, y: 310 }, { x: 390, y: 340 }, ['q', 'Shift']);
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      return r ? Math.round(r.rotation ?? 0) : null;
    })
    .toBe(90);

  expect(await exportDrawio(page)).toMatch(/rotation=90/);
});

test('draw.io export includes rotation for ellipses and text', async ({ page }) => {
  await page.goto('/?as=rotate-drawio-ellipse-text');
  const box = await canvasBox(page);
  await page.getByRole('button', { name: 'Ellipse' }).click();
  await page.mouse.move(box.x + 300, box.y + 300);
  await page.mouse.down();
  await page.mouse.move(box.x + 420, box.y + 380, { steps: 5 });
  await page.mouse.up();
  await page.getByRole('button', { name: 'Text' }).click();
  await page.mouse.click(box.x + 330, box.y + 330);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Hi');
  await editor.press('Enter');
  await expect
    .poll(async () => (await boardElements(page)).length)
    .toBe(2);

  // Select both (text sits inside the ellipse bounds) and rotate 90° about
  // the ellipse centre (360,340).
  await dragWith(page, box, { x: 280, y: 280 }, { x: 440, y: 400 });
  await dragWith(page, box, { x: 360, y: 310 }, { x: 390, y: 340 }, ['q', 'Shift']);
  await expect
    .poll(async () => {
      const all = await boardElements(page);
      return all
        .map((el) => Math.round(el.rotation ?? 0))
        .sort((a, b) => a - b);
    })
    .toEqual([90, 90]);

  const xml = await exportDrawio(page);
  expect((xml.match(/rotation=90/g) ?? []).length).toBeGreaterThanOrEqual(2);
});

test('undo restores the rotation', async ({ page }) => {
  await page.goto('/?as=rotate-undo');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);

  await dragWith(page, box, { x: 360, y: 310 }, { x: 390, y: 340 }, ['q', 'Shift']);
  await expect.poll(async () => rotationOf((await rects(page))[0])).toBe(90);

  await page.keyboard.press('Control+z');
  await expect.poll(async () => rotationOf((await rects(page))[0])).toBe(0);
});

test('shift snapping pins an off-grid element to the 15° grid including 0', async ({ page }) => {
  await page.goto('/?as=rotate-snap-offgrid');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 300, y: 300 });
  await expect.poll(async () => (await rects(page)).length).toBe(1);
  // Free-rotate ~36.9°: centre (360,340), start (360,300) = -90°,
  // end (384,308) ≈ -53.1°.
  await dragWith(page, box, { x: 360, y: 300 }, { x: 384, y: 308 }, ['q']);
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      if (!r) return null;
      const rotated = Math.round(r.rotation ?? 0);
      return rotated > 0 && rotated % 15 !== 0;
    })
    .toBe(true);
  // Shift-drag back: start -90°, end (336,308) ≈ -126.9° → desired ≈ 0°;
  // absolute snap must yield exactly 0° (relative snap would leave an offset).
  await dragWith(page, box, { x: 360, y: 300 }, { x: 336, y: 308 }, ['q', 'Shift']);
  await expect
    .poll(async () => {
      const r = (await rects(page))[0];
      return r ? Math.round(r.rotation ?? 0) % 360 : null;
    })
    .toBe(0);
});

test('Q+drag rotates a multi-selection rigidly around its bounds centre', async ({ page }) => {
  await page.goto('/?as=rotate-group-rigid');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 100, height: 80 });
  await drawRect(page, box, { x: 400, y: 300 }, { width: 100, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(2);

  // Marquee both rectangles: (180,180) → (520,400).
  await dragWith(page, box, { x: 180, y: 180 }, { x: 520, y: 400 });
  // Selection bounds x 200..500, y 200..380 → centre (350,290).
  // Grab the centre of the left box (250,240) and swing 90° clockwise
  // (its centre orbits to (400,190)).
  await dragWith(page, box, { x: 250, y: 240 }, { x: 400, y: 190 }, ['q', 'Shift']);

  await expect
    .poll(async () =>
      (await rects(page))
        .map((r) => ({
          x: Math.round(r.x ?? 0),
          y: Math.round(r.y ?? 0),
          rotation: Math.round(r.rotation ?? 0),
        }))
        .sort((a, b) => a.x - b.x),
    )
    .toEqual([
      { x: 250, y: 350, rotation: 90 },
      { x: 350, y: 150, rotation: 90 },
    ]);
});

test('a selected free connector rotates rigidly with the group', async ({ page }) => {
  await page.goto('/?as=rotate-group-line');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 100, height: 80 });
  await page.getByRole('button', { name: 'Line' }).click();
  await page.mouse.move(box.x + 400, box.y + 300);
  await page.mouse.down();
  await page.mouse.move(box.x + 500, box.y + 300, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await boardElements(page)).length).toBe(2);

  // Marquee both; selection bounds x 200..500, y 200..300 → centre (350,250).
  await dragWith(page, box, { x: 150, y: 150 }, { x: 550, y: 350 });
  await dragWith(page, box, { x: 250, y: 240 }, { x: 360, y: 150 }, ['q', 'Shift']);

  await expect
    .poll(async () => {
      const all = await boardElements(page);
      const rect = all.find((element) => element.type === 'rectangle');
      const line = all.find((element) => element.type === 'line');
      return {
        rect: {
          x: Math.round(rect?.x ?? 0),
          y: Math.round(rect?.y ?? 0),
          rotation: Math.round(rect?.rotation ?? 0),
        },
        line: (line?.points ?? []).map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) })),
      };
    })
    .toEqual({
      rect: { x: 310, y: 110, rotation: 90 },
      line: [
        { x: 300, y: 300 },
        { x: 300, y: 400 },
      ],
    });
});

test('a connector bound to group targets reflows rigidly with them', async ({ page }) => {
  await page.goto('/?as=rotate-group-bound');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 150, y: 300 }, { width: 100, height: 80 });
  await drawRect(page, box, { x: 450, y: 300 }, { width: 100, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(2);

  await page.getByRole('button', { name: 'Arrow' }).click();
  await page.mouse.move(box.x + 200, box.y + 340);
  await page.mouse.down();
  await page.mouse.move(box.x + 500, box.y + 340, { steps: 8 });
  await page.mouse.up();

  const [left, right] = (await rects(page)).sort((a, b) => (a.x ?? 0) - (b.x ?? 0));
  await expect
    .poll(async () => {
      const line = (await boardElements(page)).find((element) => element.type === 'line');
      return [line?.startBinding?.elementId, line?.endBinding?.elementId];
    })
    .toEqual([left!.id, right!.id]);
  const lineBefore = (await boardElements(page)).find((element) => element.type === 'line');
  const [startBefore, endBefore] = lineBefore!.points!;

  // Select both rectangles (not the arrow): click left, Shift-click right.
  await page.mouse.click(box.x + 200, box.y + 320);
  await page.keyboard.down('Shift');
  await page.mouse.click(box.x + 500, box.y + 320);
  await page.keyboard.up('Shift');

  // Selection bounds x 150..550, y 300..380 → centre (350,340).
  await dragWith(page, box, { x: 200, y: 320 }, { x: 370, y: 190 }, ['q', 'Shift']);
  await expect
    .poll(async () => (await rects(page)).map(rotationOf).sort((a, b) => a - b))
    .toEqual([90, 90]);

  const pivot = { x: 350, y: 340 };
  const expectedStart = rotate90(startBefore!, pivot);
  const expectedEnd = rotate90(endBefore!, pivot);
  await expect
    .poll(async () => {
      const updated = await boardElements(page);
      const line = updated.find((element) => element.type === 'line');
      const [start, end] = line?.points ?? [];
      return {
        bindings: [line?.startBinding?.elementId, line?.endBinding?.elementId],
        withinTolerance:
          !!start &&
          !!end &&
          Math.abs(start.x - expectedStart.x) < 1 &&
          Math.abs(start.y - expectedStart.y) < 1 &&
          Math.abs(end.x - expectedEnd.x) < 1 &&
          Math.abs(end.y - expectedEnd.y) < 1,
      };
    })
    .toEqual({ bindings: [left!.id, right!.id], withinTolerance: true });
});

test('a bound connector stays rigid with overlapping rotated shapes and after reload', async ({
  page,
}) => {
  await page.goto('/?as=rotate-group-overlap');
  const box = await canvasBox(page);
  // Two overlapping 100×80 boxes: (150,300) and (230,320).
  await drawRect(page, box, { x: 150, y: 300 }, { width: 100, height: 80 });
  await drawRect(page, box, { x: 230, y: 320 }, { width: 100, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(2);

  // Auto-bound arrow centre-to-centre: (200,340) → (280,360).
  await page.getByRole('button', { name: 'Arrow' }).click();
  await page.mouse.move(box.x + 200, box.y + 340);
  await page.mouse.down();
  await page.mouse.move(box.x + 280, box.y + 360, { steps: 8 });
  await page.mouse.up();

  const [left, right] = (await rects(page)).sort((a, b) => (a.x ?? 0) - (b.x ?? 0));
  await expect
    .poll(async () => {
      const line = (await boardElements(page)).find((element) => element.type === 'line');
      return [line?.startBinding?.elementId, line?.endBinding?.elementId];
    })
    .toEqual([left!.id, right!.id]);
  const lineBefore = (await boardElements(page)).find((element) => element.type === 'line');
  const [startBefore, endBefore] = lineBefore!.points!;

  // Select both rectangles (not the arrow).
  await page.mouse.click(box.x + 160, box.y + 310);
  await page.keyboard.down('Shift');
  await page.mouse.click(box.x + 310, box.y + 390);
  await page.keyboard.up('Shift');

  // Selection bounds x 150..330, y 300..400 → centre (240,350).
  const pivot = { x: 240, y: 350 };
  const expectedStart = rotate90(startBefore!, pivot);
  const expectedEnd = rotate90(endBefore!, pivot);
  // Start inside the left box (away from the arrow), swing 90° clockwise.
  await dragWith(page, box, { x: 160, y: 310 }, { x: 280, y: 270 }, ['q', 'Shift']);
  await expect
    .poll(async () => (await rects(page)).map(rotationOf).sort((a, b) => a - b))
    .toEqual([90, 90]);

  const near = async () => {
    const updated = await boardElements(page);
    const line = updated.find((element) => element.type === 'line');
    const [start, end] = line?.points ?? [];
    return {
      bindings: [line?.startBinding?.elementId, line?.endBinding?.elementId],
      withinTolerance:
        !!start &&
        !!end &&
        Math.abs(start.x - expectedStart.x) < 1 &&
        Math.abs(start.y - expectedStart.y) < 1 &&
        Math.abs(end.x - expectedEnd.x) < 1 &&
        Math.abs(end.y - expectedEnd.y) < 1,
    };
  };
  await expect.poll(near).toEqual({
    bindings: [left!.id, right!.id],
    withinTolerance: true,
  });

  // Reflow on reload must be idempotent: the endpoints do not drift.
  await page.reload();
  await expect.poll(async () => (await rects(page)).length).toBe(2);
  await expect.poll(near).toEqual({
    bindings: [left!.id, right!.id],
    withinTolerance: true,
  });
});

test('undo restores a multi-selection rotation', async ({ page }) => {
  await page.goto('/?as=rotate-group-undo');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 100, height: 80 });
  await drawRect(page, box, { x: 400, y: 300 }, { width: 100, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(2);

  await dragWith(page, box, { x: 180, y: 180 }, { x: 520, y: 400 });
  await dragWith(page, box, { x: 250, y: 240 }, { x: 400, y: 190 }, ['q', 'Shift']);
  await expect
    .poll(async () => (await rects(page)).map(rotationOf).sort((a, b) => a - b))
    .toEqual([90, 90]);

  await page.keyboard.press('Control+z');
  await expect
    .poll(async () =>
      (await rects(page))
        .map((r) => ({
          x: Math.round(r.x ?? 0),
          y: Math.round(r.y ?? 0),
          rotation: Math.round(r.rotation ?? 0),
        }))
        .sort((a, b) => a.x - b.x),
    )
    .toEqual([
      { x: 200, y: 200, rotation: 0 },
      { x: 400, y: 300, rotation: 0 },
    ]);
});

test('redo restores a multi-selection rotation', async ({ page }) => {
  await page.goto('/?as=rotate-group-redo');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 100, height: 80 });
  await drawRect(page, box, { x: 400, y: 300 }, { width: 100, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(2);

  await dragWith(page, box, { x: 180, y: 180 }, { x: 520, y: 400 });
  await dragWith(page, box, { x: 250, y: 240 }, { x: 400, y: 190 }, ['q', 'Shift']);
  const rotated = async () =>
    (await rects(page))
      .map((r) => ({
        x: Math.round(r.x ?? 0),
        y: Math.round(r.y ?? 0),
        rotation: Math.round(r.rotation ?? 0),
      }))
      .sort((a, b) => a.x - b.x);
  await expect.poll(rotated).toEqual([
    { x: 250, y: 350, rotation: 90 },
    { x: 350, y: 150, rotation: 90 },
  ]);

  await page.keyboard.press('Control+z');
  await expect.poll(rotated).toEqual([
    { x: 200, y: 200, rotation: 0 },
    { x: 400, y: 300, rotation: 0 },
  ]);
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(rotated).toEqual([
    { x: 250, y: 350, rotation: 90 },
    { x: 350, y: 150, rotation: 90 },
  ]);
});

test('delayed own edit echoes do not break redo', async ({ page }) => {
  // Hold server APPLY frames so stale echoes of the user's own earlier edits
  // land after undo; with no dedupe they roll local state back and suppress the
  // redo edit, leaving the server unrotated.
  await page.addInitScript(() => {
    const held: Array<() => void> = [];
    const api = window as unknown as {
      __heldApplies: () => number;
      __releaseApplies: (count: number) => void;
    };
    api.__heldApplies = () => held.length;
    api.__releaseApplies = (count) => {
      for (let index = 0; index < Math.min(count, held.length); index += 1) {
        held.shift()!();
      }
    };
    const Original = window.WebSocket;
    class HeldWebSocket extends Original {
      set onmessage(handler: ((this: WebSocket, ev: MessageEvent) => unknown) | null) {
        if (!handler) {
          super.onmessage = null;
          return;
        }
        super.onmessage = (ev: MessageEvent) => {
          if (ev.data instanceof ArrayBuffer && ev.data.byteLength >= 8) {
            const view = new DataView(ev.data);
            if (view.getUint8(2) === 5) {
              const copy = ev.data.slice(0);
              held.push(() => {
                handler.call(this, new MessageEvent('message', { data: copy }));
              });
              return;
            }
          }
          handler.call(this, ev);
        };
      }
      get onmessage() {
        return super.onmessage;
      }
    }
    // @ts-expect-error test override
    window.WebSocket = HeldWebSocket;
  });

  await page.goto('/?as=rotate-group-redo-echo');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 100, height: 80 });
  await drawRect(page, box, { x: 400, y: 300 }, { width: 100, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(2);

  await dragWith(page, box, { x: 180, y: 180 }, { x: 520, y: 400 });
  await dragWith(page, box, { x: 250, y: 240 }, { x: 400, y: 190 }, ['q', 'Shift']);
  const rotated = async () =>
    (await rects(page))
      .map((r) => ({
        x: Math.round(r.x ?? 0),
        y: Math.round(r.y ?? 0),
        rotation: Math.round(r.rotation ?? 0),
      }))
      .sort((a, b) => a.x - b.x);
  await expect.poll(rotated).toEqual([
    { x: 250, y: 350, rotation: 90 },
    { x: 350, y: 150, rotation: 90 },
  ]);
  // Two creation echoes + two rotation echoes are now queued.
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as { __heldApplies: () => number }).__heldApplies()),
    )
    .toBe(4);
  const beforeUndo = 4;

  await page.keyboard.press('Control+z');
  await expect.poll(rotated).toEqual([
    { x: 200, y: 200, rotation: 0 },
    { x: 400, y: 300, rotation: 0 },
  ]);

  await page.evaluate(
    (count) =>
      (window as unknown as { __releaseApplies: (n: number) => void }).__releaseApplies(count),
    beforeUndo,
  );
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(rotated).toEqual([
    { x: 250, y: 350, rotation: 90 },
    { x: 350, y: 150, rotation: 90 },
  ]);
});

test('alt+Q remaps cloned bound connectors to the cloned shapes', async ({ page }) => {
  await page.goto('/?as=rotate-group-alt-bound');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 150, y: 300 }, { width: 100, height: 80 });
  await drawRect(page, box, { x: 450, y: 300 }, { width: 100, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(2);

  await page.getByRole('button', { name: 'Arrow' }).click();
  await page.mouse.move(box.x + 200, box.y + 340);
  await page.mouse.down();
  await page.mouse.move(box.x + 500, box.y + 340, { steps: 8 });
  await page.mouse.up();
  const originalRects = await rects(page);
  const [left, right] = originalRects.sort((a, b) => (a.x ?? 0) - (b.x ?? 0));
  await expect
    .poll(async () => {
      const line = (await boardElements(page)).find((element) => element.type === 'line');
      return [line?.startBinding?.elementId, line?.endBinding?.elementId];
    })
    .toEqual([left!.id, right!.id]);

  // Marquee the shapes and their connecting arrow, then Alt+Q rotate.
  await dragWith(page, box, { x: 130, y: 280 }, { x: 570, y: 400 });
  await dragWith(page, box, { x: 200, y: 320 }, { x: 370, y: 190 }, ['q', 'Alt', 'Shift']);
  await expect.poll(async () => (await boardElements(page)).length).toBe(6);

  const all = await boardElements(page);
  const allRects = all.filter((el) => el.type === 'rectangle');
  const allLines = all.filter((el) => el.type === 'line');
  expect(allRects).toHaveLength(4);
  expect(allLines).toHaveLength(2);
  const originalIds = new Set([left!.id, right!.id]);
  const cloneRects = allRects.filter((r) => !originalIds.has(r.id));
  expect(cloneRects).toHaveLength(2);
  expect(
    cloneRects
      .map((r) => ({
        x: Math.round(r.x ?? 0),
        y: Math.round(r.y ?? 0),
        rotation: Math.round(r.rotation ?? 0),
      }))
      .sort((a, b) => a.y - b.y),
  ).toEqual([
    { x: 300, y: 150, rotation: 90 },
    { x: 300, y: 450, rotation: 90 },
  ]);
  const cloneIds = new Set(cloneRects.map((r) => r.id));
  const boundTo = (line: BoardElement) => [
    line.startBinding?.elementId,
    line.endBinding?.elementId,
  ];
  const originalLine = allLines.find((line) => originalIds.has(line.startBinding?.elementId ?? ''));
  const cloneLine = allLines.find((line) => cloneIds.has(line.startBinding?.elementId ?? ''));
  expect(originalLine).toBeDefined();
  expect(cloneLine).toBeDefined();
  expect(boundTo(originalLine!).sort()).toEqual([...originalIds].sort());
  expect(boundTo(cloneLine!).sort()).toEqual([...cloneIds].sort());
});

test('mixed ellipse/text/already-rotated selection keeps relative angles when snapped', async ({
  page,
}) => {
  await page.goto('/?as=rotate-mixed-group');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 150, y: 300 }, { width: 100, height: 80 });
  await page.getByRole('button', { name: 'Ellipse' }).click();
  await page.mouse.move(box.x + 350, box.y + 300);
  await page.mouse.down();
  await page.mouse.move(box.x + 450, box.y + 380, { steps: 5 });
  await page.mouse.up();
  await page.getByRole('button', { name: 'Text' }).click();
  await page.mouse.click(box.x + 260, box.y + 320);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Hi');
  await editor.press('Enter');
  await expect.poll(async () => (await boardElements(page)).length).toBe(3);

  // Rotate the ellipse 45° first: centre (400,340), -90° → -45°.
  await page.mouse.click(box.x + 400, box.y + 340);
  await dragWith(page, box, { x: 400, y: 310 }, { x: 421, y: 319 }, ['q', 'Shift']);
  const rotationOfType = async (type: string) => {
    const el = (await boardElements(page)).find((e) => e.type === type);
    return Math.round(el?.rotation ?? 0);
  };
  await expect.poll(() => rotationOfType('ellipse')).toBe(45);

  // Select all three. The 45° ellipse's world bounds expand the selection box to
  // x 150..463.64, y 276.36..403.64 → centre ≈ (306.82, 340); anchor on the
  // unrotated rectangle (0°) and snap +90° — ellipse keeps its 45° lead (135°),
  // text turns to 90°.
  await dragWith(page, box, { x: 130, y: 280 }, { x: 470, y: 400 });
  await dragWith(page, box, { x: 200, y: 340 }, { x: 300, y: 240 }, ['q', 'Shift']);
  await expect
    .poll(async () => {
      const all = await boardElements(page);
      const rotation = (type: string) =>
        Math.round(all.find((e) => e.type === type)?.rotation ?? 0);
      const rect = all.find((e) => e.type === 'rectangle');
      const ellipse = all.find((e) => e.type === 'ellipse');
      return {
        rotations: [rotation('rectangle'), rotation('ellipse'), rotation('text')],
        rect: { x: Math.round(rect?.x ?? 0), y: Math.round(rect?.y ?? 0) },
        ellipse: { x: Math.round(ellipse?.x ?? 0), y: Math.round(ellipse?.y ?? 0) },
      };
    })
    .toEqual({
      rotations: [90, 135, 90],
      rect: { x: 257, y: 193 },
      ellipse: { x: 257, y: 393 },
    });
});

test('alt+Q duplicates a multi-selection and rotates the copy rigidly', async ({ page }) => {
  await page.goto('/?as=rotate-group-alt');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 100, height: 80 });
  await drawRect(page, box, { x: 400, y: 300 }, { width: 100, height: 80 });
  await expect.poll(async () => (await rects(page)).length).toBe(2);

  await dragWith(page, box, { x: 180, y: 180 }, { x: 520, y: 400 });
  await dragWith(page, box, { x: 250, y: 240 }, { x: 400, y: 190 }, ['q', 'Alt', 'Shift']);

  await expect
    .poll(async () =>
      (await rects(page))
        .map((r) => ({
          x: Math.round(r.x ?? 0),
          y: Math.round(r.y ?? 0),
          rotation: Math.round(r.rotation ?? 0),
        }))
        .sort((a, b) => a.x - b.x),
    )
    .toEqual([
      { x: 200, y: 200, rotation: 0 },
      { x: 250, y: 350, rotation: 90 },
      { x: 350, y: 150, rotation: 90 },
      { x: 400, y: 300, rotation: 0 },
    ]);
});
