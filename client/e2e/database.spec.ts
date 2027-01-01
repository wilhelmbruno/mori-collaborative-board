import { test, expect, type Page } from '@playwright/test';

/**
 * Database extension (a plugin, not core). A database is an ordinary rectangle
 * tagged `meta.extension = "database"`; the plugin paints a stylized barrel and
 * leaves the label optional (core owns the label editor and persistence).
 */

interface BoardElement {
  id?: string;
  type: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  text?: string | { text: string };
  fill?: { color?: string };
  meta?: Record<string, unknown>;
}

/** Read the persisted elements of the current user's board via the REST API. */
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

/** Drag a database barrel with the active database tool. */
async function drawDatabase(
  page: Page,
  box: { x: number; y: number },
  from: { x: number; y: number },
  to: { x: number; y: number },
): Promise<void> {
  await page.mouse.move(box.x + from.x, box.y + from.y);
  await page.mouse.down();
  await page.mouse.move(box.x + to.x, box.y + to.y, { steps: 5 });
  await page.mouse.up();
}

/** Color of one canvas pixel, addressed in client (screen) coordinates. */
async function pixelAt(page: Page, point: { x: number; y: number }): Promise<string> {
  return page.evaluate(({ x, y }) => {
    const canvas = document.querySelector('canvas');
    if (!canvas) throw new Error('no canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no 2d context');
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const data = context.getImageData(
      Math.round((x - rect.left) * scaleX),
      Math.round((y - rect.top) * scaleY),
      1,
      1,
    ).data;
    const hex = (value: number) => value.toString(16).padStart(2, '0');
    return `#${hex(data[0]!)}${hex(data[1]!)}${hex(data[2]!)}`;
  }, point);
}

test('the database tool creates a labeled barrel and returns to select', async ({ page }) => {
  await page.goto('/?as=database-create');
  await page.getByRole('button', { name: 'Database' }).click();

  const box = await canvasBox(page);
  await drawDatabase(page, box, { x: 200, y: 200 }, { x: 400, y: 360 });

  // Optional text: the label editor opens on drop and can be filled or dismissed.
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Users');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  await expect
    .poll(async () => {
      const shape = (await boardElements(page)).find((element) => element.type === 'rectangle');
      return shape
        ? {
            fill: shape.fill?.color,
            text: typeof shape.text === 'string' ? shape.text : shape.text?.text,
            marker: shape.meta?.extension,
            box: [shape.x, shape.y, shape.width, shape.height],
          }
        : null;
    })
    .toEqual({
      fill: '#a5d8ff',
      text: 'Users',
      marker: 'database',
      box: [200, 200, 200, 160],
    });

  await expect(page.getByRole('button', { name: 'Select' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

test('the barrel keeps its stylized shape across a reload', async ({ page }) => {
  await page.goto('/?as=database-render');

  // The toolbar hotkey selects the tool, like the built-ins.
  await page.getByRole('button', { name: 'Database' }).waitFor();
  await page.keyboard.press('d');
  await expect(page.getByRole('button', { name: 'Database' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  const box = await canvasBox(page);
  await drawDatabase(page, box, { x: 200, y: 200 }, { x: 400, y: 360 });
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);

  // Barrel body is the palette blue; the rounded top corner is canvas background.
  expect(await pixelAt(page, { x: box.x + 300, y: box.y + 290 })).toBe('#a5d8ff');
  expect(await pixelAt(page, { x: box.x + 202, y: box.y + 202 })).toBe('#ffffff');

  await page.reload();
  await page.getByRole('button', { name: 'Database' }).waitFor();

  await expect
    .poll(() => pixelAt(page, { x: box.x + 300, y: box.y + 290 }))
    .toBe('#a5d8ff');
  expect(await pixelAt(page, { x: box.x + 202, y: box.y + 202 })).toBe('#ffffff');
});

test('editing and clearing the label keeps the barrel', async ({ page }) => {
  await page.goto('/?as=database-relabel');
  await page.getByRole('button', { name: 'Database' }).click();

  const box = await canvasBox(page);
  await drawDatabase(page, box, { x: 200, y: 200 }, { x: 400, y: 360 });
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Primary');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  // Re-open and replace the optional label.
  await page.mouse.dblclick(box.x + 300, box.y + 280);
  await expect(editor).toBeVisible();
  await editor.fill('Replica');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  // Clearing the label keeps the database shape and marker.
  await page.mouse.dblclick(box.x + 300, box.y + 280);
  await expect(editor).toBeVisible();
  await editor.fill('');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  await expect
    .poll(async () => {
      const shape = (await boardElements(page)).find((element) => element.type === 'rectangle');
      return shape ? { marker: shape.meta?.extension, text: shape.text ?? null } : null;
    })
    .toEqual({ marker: 'database', text: null });

  await page.mouse.click(box.x + 700, box.y + 600);
  expect(await pixelAt(page, { x: box.x + 300, y: box.y + 290 })).toBe('#a5d8ff');
});

test('a pasted database keeps its extension marker', async ({ page }) => {
  await page.goto('/?as=database-paste');
  await page.getByRole('button', { name: 'Database' }).click();

  const box = await canvasBox(page);
  await drawDatabase(page, box, { x: 200, y: 200 }, { x: 400, y: 360 });
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);

  await page.mouse.click(box.x + 300, box.y + 280);
  await page.keyboard.press('Control+c');
  await page.keyboard.press('Control+v');

  await expect
    .poll(async () =>
      (await boardElements(page))
        .filter((element) => element.type === 'rectangle')
        .map((element) => element.meta?.extension),
    )
    .toEqual(['database', 'database']);
});
