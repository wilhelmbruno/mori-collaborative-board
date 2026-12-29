import { test, expect, type Page } from '@playwright/test';

/**
 * Post-it note extension (a plugin, not core). The note is a rectangle element
 * tagged `meta.extension = "postit"`; these tests cover the tool gesture, the
 * immediate label editor, the folded corner, persistence and copy/paste.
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

/** Drag a note with the active post-it tool. */
async function drawNote(
  page: Page,
  box: { x: number; y: number },
  from: { x: number; y: number },
  to: { x: number; y: number },
  shift = false,
): Promise<void> {
  if (shift) await page.keyboard.down('Shift');
  await page.mouse.move(box.x + from.x, box.y + from.y);
  await page.mouse.down();
  await page.mouse.move(box.x + to.x, box.y + to.y, { steps: 5 });
  await page.mouse.up();
  if (shift) await page.keyboard.up('Shift');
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

test('the post-it tool creates a light yellow note and starts typing immediately', async ({
  page,
}) => {
  await page.goto('/?as=postit-create');
  await page.getByRole('button', { name: 'Post-it note' }).click();

  const box = await canvasBox(page);
  await drawNote(page, box, { x: 200, y: 200 }, { x: 360, y: 320 });

  // The label editor opens on its own, before any double-click.
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Ship it');
  await editor.press('Enter');

  await expect
    .poll(async () => {
      const note = (await boardElements(page)).find((element) => element.type === 'rectangle');
      return note
        ? {
            fill: note.fill?.color,
            text: typeof note.text === 'string' ? note.text : note.text?.text,
            marker: note.meta?.extension,
            box: [note.x, note.y, note.width, note.height],
          }
        : null;
    })
    .toEqual({
      fill: '#fff3bf',
      text: 'Ship it',
      marker: 'postit',
      box: [200, 200, 160, 120],
    });

  // Like the built-in shape tools, the tool hands back to Select.
  await expect(page.getByRole('button', { name: 'Select' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
});

test('the note draws a folded corner and keeps it across a reload', async ({ page }) => {
  await page.goto('/?as=postit-corner');

  // The toolbar hotkey selects the tool, like the built-ins (wait for the
  // toolbar first: the app mounts after its board bootstrap).
  await page.getByRole('button', { name: 'Post-it note' }).waitFor();
  await page.keyboard.press('n');
  await expect(page.getByRole('button', { name: 'Post-it note' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  const box = await canvasBox(page);
  await drawNote(page, box, { x: 200, y: 200 }, { x: 400, y: 350 });
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.press('Escape'); // dismiss the editor, keep the note
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);

  // Body is the light yellow; the cut corner is canvas background.
  const body = await pixelAt(page, { x: box.x + 230, y: box.y + 330 });
  const corner = await pixelAt(page, { x: box.x + 392, y: box.y + 208 });
  expect(body).toBe('#fff3bf');
  expect(corner).toBe('#ffffff');

  await page.reload();
  await page.getByRole('button', { name: 'Post-it note' }).waitFor();

  // The toolbar mounts from the bootstrapped board, but the canvas fills in
  // from the WebSocket WELCOME snapshot; wait for the note to be painted.
  await expect
    .poll(() => pixelAt(page, { x: box.x + 230, y: box.y + 330 }))
    .toBe('#fff3bf');
  expect(await pixelAt(page, { x: box.x + 392, y: box.y + 208 })).toBe('#ffffff');
});

test('shift keeps the note square', async ({ page }) => {
  await page.goto('/?as=postit-square');
  await page.getByRole('button', { name: 'Post-it note' }).click();

  const box = await canvasBox(page);
  await drawNote(page, box, { x: 200, y: 200 }, { x: 360, y: 300 }, true);

  await expect
    .poll(async () => {
      const note = (await boardElements(page)).find((element) => element.type === 'rectangle');
      return note ? { width: note.width, height: note.height } : null;
    })
    .toEqual({ width: 160, height: 160 });
});

test('editing and clearing the label keeps the folded corner', async ({ page }) => {
  await page.goto('/?as=postit-relabel');
  await page.getByRole('button', { name: 'Post-it note' }).click();

  const box = await canvasBox(page);
  await drawNote(page, box, { x: 200, y: 200 }, { x: 460, y: 400 });
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('One');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  // Re-open the note and change its text.
  await page.mouse.dblclick(box.x + 240, box.y + 240);
  await expect(editor).toBeVisible();
  await editor.fill('Two');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  // Deselect so resize handles cannot cover the corner, then look.
  await page.mouse.click(box.x + 700, box.y + 600);
  expect(await pixelAt(page, { x: box.x + 450, y: box.y + 208 })).toBe('#ffffff');
  expect(await pixelAt(page, { x: box.x + 230, y: box.y + 330 })).toBe('#fff3bf');

  // Blank the label: the note must stay a note.
  await page.mouse.dblclick(box.x + 240, box.y + 240);
  await expect(editor).toBeVisible();
  await editor.fill('');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  await expect
    .poll(async () => {
      const note = (await boardElements(page)).find((element) => element.type === 'rectangle');
      return note ? { marker: note.meta?.extension, text: note.text ?? null } : null;
    })
    .toEqual({ marker: 'postit', text: null });

  await page.mouse.click(box.x + 700, box.y + 600);
  expect(await pixelAt(page, { x: box.x + 450, y: box.y + 208 })).toBe('#ffffff');
});

test('a pasted note keeps its note marker', async ({ page }) => {
  await page.goto('/?as=postit-paste');
  await page.getByRole('button', { name: 'Post-it note' }).click();

  const box = await canvasBox(page);
  await drawNote(page, box, { x: 200, y: 200 }, { x: 360, y: 320 });
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.press('Escape');
  await expect(editor).toHaveCount(0);
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);

  await page.mouse.click(box.x + 250, box.y + 250);
  await page.keyboard.press('Control+c');
  await page.keyboard.press('Control+v');

  await expect
    .poll(async () =>
      (await boardElements(page))
        .filter((element) => element.type === 'rectangle')
        .map((element) => element.meta?.extension),
    )
    .toEqual(['postit', 'postit']);
});
