import { test, expect, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import WebSocket from 'ws';

// Smoke tests for the dev-auth test harness. The server runs in `dev` auth mode
// against a throwaway DB (see scripts/serve-test.mjs), so no identity provider
// is needed.

interface BoardElement {
  id?: string;
  type: string;
  text?: string | { text: string; fontSize?: number };
  fontSize?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  points?: { x: number; y: number }[];
  fill?: { color?: string };
  startBinding?: { elementId: string; side?: string };
  endBinding?: { elementId: string; side?: string };
}

/** Read the persisted elements of the current user's board via the REST API. */
async function boardElements(page: Page): Promise<BoardElement[]> {
  return page.evaluate(async () => {
    const as = new URLSearchParams(location.search).get('as');
    const q = as ? `?as=${encodeURIComponent(as)}` : '';
    const boards = (await (await fetch(`/api/boards${q}`)).json()) as { id: string }[];
    if (boards.length === 0) return [];
    const board = (await (await fetch(`/api/boards/${boards[0].id}${q}`)).json()) as {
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

test('loads and shows the tool bar in dev auth', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Rectangle' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Select' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Eraser' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Menu' })).toBeVisible();
});

test('two dev identities load side by side', async ({ browser }) => {
  const alice = await browser.newContext();
  const bob = await browser.newContext();
  const alicePage = await alice.newPage();
  const bobPage = await bob.newPage();

  await alicePage.goto('/?as=alice');
  await bobPage.goto('/?as=bob');

  await expect(alicePage.getByRole('button', { name: 'Rectangle' })).toBeVisible();
  await expect(bobPage.getByRole('button', { name: 'Rectangle' })).toBeVisible();

  await alice.close();
  await bob.close();
});

test('shows the current user in the presence bar', async ({ page }) => {
  await page.goto('/');

  const presence = page.getByTestId('presence-visible');
  await expect(presence.getByText('Dev User', { exact: true })).toBeVisible();
  await expect(presence.locator('[aria-current="true"]')).toHaveCount(1);
});

test('an agent connection brings its own presence badge', async ({ page }) => {
  await page.goto('/?as=presence-agent');
  const presence = page.getByTestId('presence-visible');
  await expect(presence.locator('[data-kind="user"]')).toHaveCount(1);
  await expect(presence.locator('[data-kind="agent"]')).toHaveCount(0);

  const agent = await connectAgent(page);
  try {
    // The agent acts for the same user, but keeps a distinct badge.
    await expect(presence.locator('[data-kind="agent"]')).toHaveCount(1);
    await expect(presence.locator('[data-kind="user"]')).toHaveCount(1);
  } finally {
    agent.close();
  }
  await expect(presence.locator('[data-kind="agent"]')).toHaveCount(0);
});

test('collapses presence badges to initials when space is tight', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 700 });
  await page.goto('/?as=Alexandria-Cassandra-Montgomery');

  const presence = page.getByTestId('presence-visible');
  await expect(presence.getByText('AM', { exact: true })).toBeVisible();
});

test('owner can open an invite link from the menu', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Invite link' }).click();

  const input = page.getByRole('textbox', { name: 'Invite link' });
  await expect(input).toBeVisible();
  await expect(input).toHaveValue(/\/invite\/.+/);
});

test('owner can create an agent token from the menu', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Agent token' }).click();
  await page.getByRole('button', { name: 'Create' }).click();

  const created = page.getByTestId('created-token');
  await expect(created).toBeVisible();
  await expect(created).toHaveValue(/^mori_pat_/);

  const packageUrl = page.getByTestId('mcp-tarball-url');
  await expect(packageUrl).toBeVisible();
  await expect(packageUrl).toHaveValue(/\/downloads\/mori-mcp\.tgz$/);
});

test('an invited user joins the board and appears in presence', async ({ browser }) => {
  const aliceContext = await browser.newContext();
  const alice = await aliceContext.newPage();
  await alice.goto('/');
  await alice.getByRole('button', { name: 'Menu' }).click();
  await alice.getByRole('menuitem', { name: 'Invite link' }).click();
  const inviteUrl = new URL(
    await alice.getByRole('textbox', { name: 'Invite link' }).inputValue(),
  );

  const bobContext = await browser.newContext();
  const bob = await bobContext.newPage();
  inviteUrl.searchParams.set('as', 'bob');
  await bob.goto(inviteUrl.toString());

  await expect(bob.getByRole('button', { name: 'Rectangle' })).toBeVisible();
  await expect(
    alice.getByTestId('presence-visible').getByText('bob', { exact: true }),
  ).toBeVisible();

  await bob.mouse.move(320, 240);
  await expect(alice.getByTestId('remote-cursor')).toHaveAttribute('data-display-name', 'bob');

  await aliceContext.close();
  await bobContext.close();
});

test('a text element is hit-tested on its glyphs, not the font line box', async ({ page }) => {
  await page.goto('/?as=text-bounds');
  await page.getByRole('button', { name: 'Text' }).click();

  const box = await canvasBox(page);
  await page.mouse.click(box.x + 200, box.y + 200);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Hello');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);
  await expect
    .poll(async () => (await boardElements(page)).find((el) => el.type === 'text')?.text)
    .toBe('Hello');

  const texts = async () => (await boardElements(page)).filter((el) => el.type === 'text').length;
  // A single-line text used to include an extra line height, so the box reached
  // ~28px below y=200. The drawn glyphs (and the tight bounds) end ~221.
  await page.mouse.click(box.x + 210, box.y + 227);
  await page.keyboard.press('Delete');
  await expect.poll(texts).toBe(1);

  // Clicking on the glyphs still selects, so Delete removes it.
  await page.mouse.click(box.x + 210, box.y + 210);
  await page.keyboard.press('Delete');
  await expect.poll(texts).toBe(0);
});

test('text tool creates a text element and returns to select', async ({ page }) => {
  await page.goto('/?as=text-tool');
  await page.getByRole('button', { name: 'Text' }).click();
  await expect(page.getByRole('button', { name: 'Text' })).toHaveAttribute('aria-pressed', 'true');

  const box = await canvasBox(page);
  await page.mouse.click(box.x + 160, box.y + 140);

  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await expect(editor).toBeFocused();

  await editor.fill('Hello Mori');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  // Drawing a text element switches back to the select tool.
  await expect(page.getByRole('button', { name: 'Select' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await expect
    .poll(async () => (await boardElements(page)).find((el) => el.type === 'text')?.text)
    .toBe('Hello Mori');
});

test('drawing text uses the bundled font by default', async ({ page }) => {
  await page.goto('/?as=font-default');
  await page.getByRole('button', { name: 'Text' }).click();

  const box = await canvasBox(page);
  await page.mouse.click(box.x + 200, box.y + 160);

  // The inline editor shares the canvas font resolution, so this covers the
  // default end of the `--mori-drawing-font` override used by customer CSS.
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  const family = await editor.evaluate((el) => getComputedStyle(el).fontFamily);
  expect(family).toContain('Comic Relief');
  // The bundled webfont is actually loaded, not just named in the stylesheet.
  await expect
    .poll(async () => page.evaluate(() => document.fonts.check('20px "Comic Relief"')))
    .toBe(true);
});

test('standalone text supports explicit newlines', async ({ page }) => {
  await page.goto('/?as=text-newline');
  await page.getByRole('button', { name: 'Text' }).click();

  const box = await canvasBox(page);
  await page.mouse.click(box.x + 180, box.y + 160);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();

  await editor.fill('First line');
  await editor.press('Shift+Enter');
  await editor.pressSequentially('Second line');
  await expect(editor).toHaveValue('First line\nSecond line');

  await editor.press('Enter');
  await expect(editor).toHaveCount(0);
  await expect
    .poll(async () => (await boardElements(page)).find((el) => el.type === 'text')?.text)
    .toBe('First line\nSecond line');
});

test('shift constrains rectangles to squares and returns to select', async ({ page }) => {
  await page.goto('/?as=shift-box');
  await page.getByRole('button', { name: 'Rectangle' }).click();

  const box = await canvasBox(page);
  await page.keyboard.down('Shift');
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 280, box.y + 230, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Shift');

  await expect(page.getByRole('button', { name: 'Select' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await expect
    .poll(async () => {
      const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
      if (!rect || rect.width === undefined || rect.height === undefined) return null;
      return Math.round(Math.abs(rect.width) - Math.abs(rect.height));
    })
    .toBe(0);
});

test('shift snaps line angles to 45 degree increments', async ({ page }) => {
  await page.goto('/?as=shift-line');
  await page.getByRole('button', { name: 'Line' }).click();

  const box = await canvasBox(page);
  await page.keyboard.down('Shift');
  await page.mouse.move(box.x + 200, box.y + 300);
  await page.mouse.down();
  await page.mouse.move(box.x + 280, box.y + 330, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Shift');

  await expect
    .poll(async () => {
      const line = (await boardElements(page)).find((el) => el.type === 'line');
      if (!line || !line.points || line.points.length < 2) return null;
      // A ~20° drag snaps to horizontal, so both endpoints share a y value.
      return Math.round(Math.abs(line.points[1].y - line.points[0].y));
    })
    .toBe(0);
});

test('shift preserves the aspect ratio when resizing a rectangle', async ({ page }) => {
  await page.goto('/?as=shift-resize-box');
  await page.getByRole('button', { name: 'Rectangle' }).click();

  const box = await canvasBox(page);
  const x = box.x + 200;
  const y = box.y + 200;

  // Draw a 160x80 rectangle.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 160, y + 80, { steps: 5 });
  await page.mouse.up();

  // Select it, then Shift-drag the south-east handle diagonally.
  await page.mouse.click(x + 80, y + 40);
  await page.mouse.move(x + 160, y + 80);
  await page.keyboard.down('Shift');
  await page.mouse.down();
  await page.mouse.move(x + 280, y + 100, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Shift');

  await expect
    .poll(async () => {
      const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
      if (!rect || !rect.width || !rect.height) return null;
      return Math.round((rect.width / rect.height) * 100);
    })
    .toBe(200);
});

test('shift snaps a line endpoint to 45 degree increments when resizing', async ({ page }) => {
  await page.goto('/?as=shift-resize-line');
  await page.getByRole('button', { name: 'Line' }).click();

  const box = await canvasBox(page);
  const x = box.x + 200;
  const y = box.y + 300;

  // Draw a 45° line, select it, then Shift-drag the end handle off-axis.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 100, y + 100, { steps: 5 });
  await page.mouse.up();

  await page.mouse.click(x + 50, y + 50);
  await page.mouse.move(x + 100, y + 100);
  await page.keyboard.down('Shift');
  await page.mouse.down();
  await page.mouse.move(x + 220, y + 80, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Shift');

  await expect
    .poll(async () => {
      const line = (await boardElements(page)).find((el) => el.type === 'line');
      if (!line || !line.points || line.points.length < 2) return null;
      // The ~20° endpoint drag snaps flat, so both endpoints share a y value.
      return Math.round(Math.abs(line.points[1].y - line.points[0].y));
    })
    .toBe(0);
});

test('labels wrap and shrink to fit inside a small rectangle', async ({ page }) => {
  await page.goto('/?as=label-wrap');
  await page.getByRole('button', { name: 'Rectangle' }).click();

  const box = await canvasBox(page);
  const x = box.x + 200;
  const y = box.y + 200;

  // Draw a small 160x80 rectangle.
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 160, y + 80, { steps: 5 });
  await page.mouse.up();

  // Double-click to edit the label.
  await page.mouse.dblclick(x + 80, y + 40);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();

  const initialSize = await editor.evaluate(
    (el) => parseFloat(getComputedStyle(el).fontSize),
  );

  const long = 'A label that is long enough to wrap across several lines';
  await editor.fill(long);

  const metrics = await editor.evaluate((el) => ({
    fontSize: parseFloat(getComputedStyle(el).fontSize),
    whiteSpace: getComputedStyle(el).whiteSpace,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }));
  // The editor wraps (no horizontal scrolling) and shrinks the font to fit.
  expect(metrics.fontSize).toBeLessThan(initialSize);
  expect(metrics.whiteSpace).toBe('pre-wrap');
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);

  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  await expect
    .poll(async () => {
      const label = (await boardElements(page)).find((el) => el.type === 'rectangle')?.text;
      return typeof label === 'string' ? label : label?.text;
    })
    .toBe(long);

  // Reopening the label shows the same text at the fitted size.
  await page.mouse.dblclick(x + 80, y + 40);
  const reopened = page.locator('textarea');
  await expect(reopened).toHaveValue(long);
  const reopenedSize = await reopened.evaluate((el) =>
    parseFloat(getComputedStyle(el).fontSize),
  );
  expect(reopenedSize).toBe(metrics.fontSize);
  await reopened.press('Escape');
});

test('shift+enter inserts a line break in shape labels', async ({ page }) => {
  await page.goto('/?as=label-newline');
  await page.getByRole('button', { name: 'Rectangle' }).click();

  const box = await canvasBox(page);
  const x = box.x + 200;
  const y = box.y + 200;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 180, y + 120, { steps: 5 });
  await page.mouse.up();

  await page.mouse.dblclick(x + 90, y + 60);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('First line');
  await editor.press('Shift+Enter');
  await editor.pressSequentially('Second line');
  await expect(editor).toHaveValue('First line\nSecond line');

  await editor.press('Enter');
  await expect(editor).toHaveCount(0);
  await expect
    .poll(async () => {
      const label = (await boardElements(page)).find((el) => el.type === 'rectangle')?.text;
      return typeof label === 'string' ? label : label?.text;
    })
    .toBe('First line\nSecond line');
});

test('browser tab shows the drawing title', async ({ page }) => {
  await page.goto('/?as=tab-title');
  await expect(page).toHaveTitle('Mori - Untitled');
});

test('new drawing creates a named board and updates the tab title', async ({ page }) => {
  await page.goto('/?as=new-drawing');
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: /New/ }).click();

  const input = page.getByLabel('Drawing name');
  await expect(input).toHaveValue('Untitled');
  await input.fill('Design Review');
  await page.getByRole('button', { name: 'Create' }).click();

  await expect(page).toHaveTitle('Mori - Design Review');
  await expect(page).toHaveURL(/\?board=.+&as=new-drawing/);
});

test('rename updates the drawing name and tab title', async ({ page }) => {
  await page.goto('/?as=rename-drawing');
  await expect(page).toHaveTitle('Mori - Untitled');

  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();

  const input = page.getByLabel('Drawing name');
  await expect(input).toHaveValue('Untitled');
  await input.fill('Product Roadmap');
  await page.getByRole('button', { name: 'Save' }).click();

  await expect(page).toHaveTitle('Mori - Product Roadmap');

  // The name is persisted and survives a reload.
  await page.reload();
  await expect(page).toHaveTitle('Mori - Product Roadmap');
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Rename' }).click();
  await expect(page.getByLabel('Drawing name')).toHaveValue('Product Roadmap');
});

test('export dialog offers PNG, draw.io and native JSON', async ({ page }) => {
  await page.goto('/?as=export-dialog');
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Export' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: /PNG image/ })).toBeVisible();
  await expect(dialog.getByRole('button', { name: /draw\.io/ })).toBeVisible();
  await expect(dialog.getByRole('button', { name: /Native JSON/ })).toBeVisible();
});

test('exports PNG, draw.io and native JSON files', async ({ page }) => {
  await page.goto('/?as=export-files');
  await page.getByRole('button', { name: 'Rectangle' }).click();

  const box = await canvasBox(page);
  const x = box.x + 220;
  const y = box.y + 200;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 180, y + 100, { steps: 5 });
  await page.mouse.up();

  // Add a label so the exports have content to assert against.
  await page.mouse.dblclick(x + 90, y + 50);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Export me');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  // PNG
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Export' }).click();
  const pngDialog = page.getByRole('dialog');
  await pngDialog.getByRole('button', { name: /PNG image/ }).click();
  const pngPromise = page.waitForEvent('download');
  await pngDialog.getByRole('button', { name: 'Export' }).click();
  const png = await pngPromise;
  expect(png.suggestedFilename()).toMatch(/\.png$/);
  const pngPath = await png.path();
  expect(pngPath).not.toBeNull();
  const pngBytes = await readFile(pngPath as string);
  expect(Array.from(pngBytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

  // draw.io
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Export' }).click();
  const drawioDialog = page.getByRole('dialog');
  await drawioDialog.getByRole('button', { name: /draw\.io/ }).click();
  const drawioPromise = page.waitForEvent('download');
  await drawioDialog.getByRole('button', { name: 'Export' }).click();
  const drawio = await drawioPromise;
  expect(drawio.suggestedFilename()).toMatch(/\.drawio$/);
  const drawioPath = await drawio.path();
  expect(drawioPath).not.toBeNull();
  const xml = await readFile(drawioPath as string, 'utf8');
  expect(xml).toContain('<mxfile');
  expect(xml).toContain('Export me');
  expect(xml).toContain('fillColor=');

  // Native JSON
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Export' }).click();
  const jsonDialog = page.getByRole('dialog');
  await jsonDialog.getByRole('button', { name: /Native JSON/ }).click();
  const jsonPromise = page.waitForEvent('download');
  await jsonDialog.getByRole('button', { name: 'Export' }).click();
  const json = await jsonPromise;
  expect(json.suggestedFilename()).toMatch(/\.mori\.json$/);
  const jsonPath = await json.path();
  expect(jsonPath).not.toBeNull();
  const exported = JSON.parse(await readFile(jsonPath as string, 'utf8')) as { type: string };
  expect(exported.type).toBe('mori.board');
});

test('keyboard shortcut opens the new drawing dialog', async ({ page }) => {
  await page.goto('/?as=shortcut-new');
  await expect(page.getByRole('button', { name: 'Menu' })).toBeVisible();
  // Browser-level Cmd/Ctrl+N is often reserved, so dispatch the key event the
  // app listens for directly.
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }));
  });
  await expect(page.getByRole('heading', { name: 'New drawing' })).toBeVisible();
  await expect(page.getByLabel('Drawing name')).toHaveValue('Untitled');
});

test('system dark preference themes app and canvas', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/?as=theme-system-dark');
  await expect(page.locator('html')).toHaveClass(/dark/);
  await expect(page.locator('canvas')).toHaveAttribute('data-canvas-theme', 'dark');

  // Preferences are still `system`, so a live OS change is followed.
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('html')).not.toHaveClass(/dark/);
  await expect(page.locator('canvas')).toHaveAttribute('data-canvas-theme', 'light');
});

test('app and canvas appearance can be overridden and persist', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/?as=theme-override');
  await expect(page.locator('html')).not.toHaveClass(/dark/);
  await expect(page.locator('canvas')).toHaveAttribute('data-canvas-theme', 'light');

  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Appearance' }).click();
  const dialog = page.getByRole('dialog');

  // The canvas can go dark while the app chrome stays light.
  await dialog.getByRole('button', { name: 'Canvas: Dark' }).click();
  await expect(page.locator('canvas')).toHaveAttribute('data-canvas-theme', 'dark');
  await expect(page.locator('html')).not.toHaveClass(/dark/);

  await dialog.getByRole('button', { name: 'App theme: Dark' }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await dialog.getByRole('button', { name: 'Done' }).click();

  // Both choices survive a reload.
  await page.reload();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await expect(page.locator('canvas')).toHaveAttribute('data-canvas-theme', 'dark');
});

test('per-user presence colors adapt to the app theme', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/?as=theme-presence');

  // The colored dot is the first span inside the current user's badge.
  const dot = page
    .getByTestId('presence-visible')
    .locator('[aria-current="true"] span')
    .first();
  const light = await dot.evaluate((el) => getComputedStyle(el).backgroundColor);

  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Appearance' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'App theme: Dark' }).click();
  await dialog.getByRole('button', { name: 'Done' }).click();

  await expect
    .poll(async () => dot.evaluate((el) => getComputedStyle(el).backgroundColor))
    .not.toBe(light);
});

test('shortcuts dialog lists every keybinding and opens with "?"', async ({ page }) => {
  await page.goto('/?as=shortcuts-help');
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Shortcuts' }).click();

  const dialog = page.getByTestId('shortcuts-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Group / ungroup')).toBeVisible();
  await expect(dialog.getByText('Bring to front')).toBeVisible();
  await expect(dialog.getByText('Send to back')).toBeVisible();
  await expect(dialog.getByText('Constrain the move to 45° steps')).toBeVisible();
  await expect(dialog.getByText('Duplicate instead of moving')).toBeVisible();
  await expect(dialog.getByText('Undo')).toBeVisible();
  // Tools come from the toolbar registry, so they are listed here too.
  await expect(dialog.getByText('Rectangle')).toBeVisible();
  await expect(dialog.getByText('Arrow')).toBeVisible();

  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByTestId('shortcuts-dialog')).toHaveCount(0);

  await page.keyboard.press('Shift+Slash');
  await expect(page.getByTestId('shortcuts-dialog')).toBeVisible();
});

test('fill palette offers light tints of the same outline colors', async ({ page }) => {
  await page.goto('/?as=fill-palette');
  await page.getByRole('button', { name: 'Rectangle' }).click();

  const box = await canvasBox(page);
  const x = box.x + 220;
  const y = box.y + 200;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 180, y + 110, { steps: 5 });
  await page.mouse.up();

  // Right-click selects the shape and opens the palette.
  await page.mouse.click(x + 90, y + 55, { button: 'right' });
  await expect(page.getByRole('menu')).toBeVisible();

  const outline = page.getByTestId('stroke-palette');
  const fill = page.getByTestId('fill-palette');
  await expect(outline.getByRole('button')).toHaveCount(10);
  // Fill has the ten tints plus the existing "No fill" swatch.
  await expect(fill.getByRole('button')).toHaveCount(11);
  await expect(outline.getByRole('button').first()).toHaveAttribute('title', '#1e1e1e');
  await expect(fill.getByRole('button').first()).toHaveAttribute('title', '#e9ecef');

  // Pick the light red tint and verify it lands on the shape's fill.
  await page.getByTitle('#ffc9c9').click();
  await expect
    .poll(async () => {
      const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
      return rect?.fill?.color;
    })
    .toBe('#ffc9c9');
});

test('hand tool pans the board and keeps board coordinates stable', async ({ page }) => {
  await page.goto('/?as=hand-pan');
  await page.getByRole('button', { name: 'Rectangle' }).click();

  const box = await canvasBox(page);
  const x = box.x + 200;
  const y = box.y + 200;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 160, y + 80, { steps: 5 });
  await page.mouse.up();

  // Pan by (+100, +100) with the hand tool.
  await page.keyboard.press('h');
  await expect(page.getByRole('button', { name: 'Hand' })).toHaveAttribute('aria-pressed', 'true');
  await page.mouse.move(box.x + 500, box.y + 500);
  await page.mouse.down();
  await page.mouse.move(box.x + 600, box.y + 600, { steps: 5 });
  await page.mouse.up();

  // The rectangle is drawn 100px up/left of its screen position; drag it 50px
  // right on screen and verify the persisted board coordinate moved by 50.
  await page.keyboard.press('v');
  await page.mouse.move(box.x + 350, box.y + 330);
  await page.mouse.down();
  await page.mouse.move(box.x + 400, box.y + 330, { steps: 5 });
  await page.mouse.up();

  await expect
    .poll(async () => {
      const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
      return rect ? { x: rect.x, y: rect.y } : null;
    })
    .toEqual({ x: 250, y: 200 });
});

test('panning allows elements outside the initial screen bounds', async ({ page }) => {
  await page.goto('/?as=hand-outside');
  const box = await canvasBox(page);

  // Pan up/left by 400 so board coordinates past the viewport are visible.
  await page.keyboard.press('h');
  await page.mouse.move(box.x + 600, box.y + 600);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 200, { steps: 5 });
  await page.mouse.up();

  await page.keyboard.press('r');
  await page.mouse.move(box.x + 1150, box.y + 650);
  await page.mouse.down();
  await page.mouse.move(box.x + 1250, box.y + 710, { steps: 5 });
  await page.mouse.up();

  await expect
    .poll(async () => {
      const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
      return rect ? { x: rect.x, y: rect.y } : null;
    })
    .toEqual({ x: 1550, y: 1050 });
});

test('two-finger scroll pans the board without the hand tool', async ({ page }) => {
  await page.goto('/?as=wheel-pan');
  await page.getByRole('button', { name: 'Rectangle' }).click();

  const box = await canvasBox(page);
  const x = box.x + 200;
  const y = box.y + 200;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 160, y + 80, { steps: 5 });
  await page.mouse.up();

  // Scroll down/right over the canvas. The viewport moves by (-100, -100),
  // so the shape now renders 100px up/left of its board position.
  await page.mouse.move(box.x + 500, box.y + 500);
  await page.mouse.wheel(100, 100);

  // Select and drag at the shape's shifted screen position.
  await page.mouse.move(box.x + 150, box.y + 150);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 150, { steps: 5 });
  await page.mouse.up();

  await expect
    .poll(async () => {
      const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
      return rect ? { x: rect.x, y: rect.y } : null;
    })
    .toEqual({ x: 250, y: 200 });
});

test('fit drawing fits the view on the content bounds', async ({ page }) => {
  await page.goto('/?as=center-view');
  await page.getByRole('button', { name: 'Rectangle' }).click();

  const box = await canvasBox(page);
  const x = box.x + 200;
  const y = box.y + 200;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 160, y + 80, { steps: 5 });
  await page.mouse.up();

  // Pan away, then fit from the toolbar.
  await page.mouse.move(box.x + 500, box.y + 500);
  await page.mouse.wheel(100, 100);
  await page.getByRole('button', { name: 'Fit drawing' }).click();

  // The drawing's center is now at the viewport center; drag from there.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 50, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
      return rect ? { x: rect.x, y: rect.y } : null;
    })
    .toEqual({ x: 250, y: 200 });

  // Pan again and recenter with the 0 shortcut.
  await page.mouse.move(box.x + 500, box.y + 500);
  await page.mouse.wheel(100, 100);
  await page.keyboard.press('0');

  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 50, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect
    .poll(async () => {
      const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
      return rect ? { x: rect.x, y: rect.y } : null;
    })
    .toEqual({ x: 300, y: 200 });
});

/**
 * Undo (Cmd/Ctrl+Z) reverts the newest local action through the authoritative
 * edit path. Each test uses its own identity so boards stay isolated.
 */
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

test('undo removes the shape that was just drawn', async ({ page }) => {
  await page.goto('/?as=undo-create');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });

  await expect.poll(async () => (await boardElements(page)).length).toBe(1);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await boardElements(page)).length).toBe(0);
});

test('undo restores the position of a moved shape', async ({ page }) => {
  await page.goto('/?as=undo-move');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);

  await page.mouse.move(box.x + 260, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 320, box.y + 280, { steps: 5 });
  await page.mouse.up();

  const position = async () => {
    const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
    return rect ? { x: rect.x, y: rect.y } : null;
  };
  await expect.poll(position).toEqual({ x: 260, y: 240 });

  await page.keyboard.press('Control+z');
  await expect.poll(position).toEqual({ x: 200, y: 200 });
});

test('undo restores a deleted shape and its z-order', async ({ page }) => {
  await page.goto('/?as=undo-delete');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await drawRect(page, box, { x: 260, y: 240 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(2);

  const ids = async () => (await boardElements(page)).map((el) => el.id);
  const before = await ids();

  // The second (top) rectangle covers the point below.
  await page.mouse.click(box.x + 300, box.y + 260);
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);

  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await boardElements(page)).length).toBe(2);
  // The element came back in its old stacking position, not on top.
  await expect.poll(ids).toEqual(before);
});

test('undo restores the z-order after bring-to-front', async ({ page }) => {
  await page.goto('/?as=undo-reorder');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await drawRect(page, box, { x: 260, y: 240 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(2);

  const ids = async () => (await boardElements(page)).map((el) => el.id);
  const [bottom, top] = await ids();

  // Select the bottom rectangle where the top one does not cover it.
  await page.mouse.click(box.x + 210, box.y + 210);
  await page.keyboard.press('Equal'); // '+'
  await expect.poll(ids).toEqual([top, bottom]);

  await page.keyboard.press('Control+z');
  await expect.poll(ids).toEqual([bottom, top]);
});

test('undo steps back one action at a time with no length limit', async ({ page }) => {
  await page.goto('/?as=undo-many');
  const box = await canvasBox(page);
  for (let index = 0; index < 4; index += 1) {
    await drawRect(page, box, { x: 150 + index * 90, y: 150 + index * 60 }, { width: 60, height: 40 });
    await expect.poll(async () => (await boardElements(page)).length).toBe(index + 1);
  }

  for (let remaining = 3; remaining >= 0; remaining -= 1) {
    await page.keyboard.press('Control+z');
    await expect.poll(async () => (await boardElements(page)).length).toBe(remaining);
  }

  // An empty history is a no-op rather than an error.
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await boardElements(page)).length).toBe(0);
});

test('undo reverts an inline text edit', async ({ page }) => {
  await page.goto('/?as=undo-text');
  const box = await canvasBox(page);
  await page.getByRole('button', { name: 'Text' }).click();
  await page.mouse.click(box.x + 200, box.y + 160);

  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('One');
  await editor.press('Enter');

  const text = async () => {
    const element = (await boardElements(page)).find((el) => el.type === 'text');
    return element?.text;
  };
  await expect.poll(text).toBe('One');

  // Double-click the text to edit it again.
  await page.mouse.dblclick(box.x + 210, box.y + 170);
  await expect(editor).toBeVisible();
  await editor.fill('Two');
  await editor.press('Enter');
  await expect.poll(text).toBe('Two');

  await page.keyboard.press('Control+z');
  await expect.poll(text).toBe('One');
});

test('redo re-applies an undone shape', async ({ page }) => {
  await page.goto('/?as=redo-create');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);

  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await boardElements(page)).length).toBe(0);

  await page.keyboard.press('Control+Shift+z');
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);
});

test('redo restores a move and a new action clears the redo branch', async ({ page }) => {
  await page.goto('/?as=redo-move');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);

  await page.mouse.move(box.x + 260, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 320, box.y + 280, { steps: 5 });
  await page.mouse.up();

  const position = async () => {
    const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
    return rect ? { x: rect.x, y: rect.y } : null;
  };
  await expect.poll(position).toEqual({ x: 260, y: 240 });

  await page.keyboard.press('Control+z');
  await expect.poll(position).toEqual({ x: 200, y: 200 });
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(position).toEqual({ x: 260, y: 240 });

  // Undo, then perform a new action: the redo branch is dropped.
  await page.keyboard.press('Control+z');
  await expect.poll(position).toEqual({ x: 200, y: 200 });
  await drawRect(page, box, { x: 400, y: 300 }, { width: 60, height: 40 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(2);

  await page.keyboard.press('Control+Shift+z');
  await expect.poll(position).toEqual({ x: 200, y: 200 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(2);
});

/**
 * Undo also reaches agent edits. An API-token connection is a different actor,
 * so the client records its edits as reverse patches and Cmd+Z takes them back
 * before the user's own history. These helpers drive a real agent connection
 * over a raw WebSocket (browsers cannot send the bearer header).
 */
const MSG = { HELLO: 1, WELCOME: 2, EDIT: 4, APPLY: 5 } as const;

function encodeFrame(msgType: number, payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const frame = Buffer.alloc(8 + json.length);
  frame.writeUInt16BE(1, 0);
  frame.writeUInt8(msgType, 2);
  frame.writeUInt32BE(json.length, 3);
  frame.writeUInt8(0, 7);
  json.copy(frame, 8);
  return frame;
}

function agentRect(id: string, x: number, y: number) {
  return {
    type: 'rectangle',
    id,
    x,
    y,
    width: 120,
    height: 80,
    stroke: { color: '#1e1e1e', width: 2, opacity: 1 },
    fill: { color: 'transparent', opacity: 1 },
  };
}

/** Connect as an agent (API token) and expose a synchronous edit helper. */
async function connectAgent(page: Page): Promise<{
  apply: (edit: unknown) => Promise<void>;
  close: () => void;
}> {
  const setup = await page.evaluate(async () => {
    const as = new URLSearchParams(location.search).get('as');
    const query = as ? `?as=${encodeURIComponent(as)}` : '';
    const boards = (await (await fetch(`/api/boards${query}`)).json()) as { id: string }[];
    const boardId = boards[0]?.id;
    if (!boardId) throw new Error('no board to attach to');
    const created = (await (
      await fetch(`/api/tokens${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'agent-undo', boardId, expiresInDays: 1 }),
      })
    ).json()) as { token: string };
    return { boardId, token: created.token, origin: location.origin };
  });

  const origin = setup.origin.replace(/^http/, 'ws');
  const socket = new WebSocket(`${origin}/ws?board=${setup.boardId}`, {
    headers: { authorization: `Bearer ${setup.token}` },
  });

  const pending: { msgType: number; payload: unknown }[] = [];
  let wake: (() => void) | null = null;
  socket.on('message', (data: Buffer | ArrayBuffer) => {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const length = buffer.readUInt32BE(3);
    pending.push({
      msgType: buffer.readUInt8(2),
      payload: JSON.parse(buffer.subarray(8, 8 + length).toString('utf8')),
    });
    wake?.();
  });

  const waitFor = async (msgType: number): Promise<void> => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const index = pending.findIndex((frame) => frame.msgType === msgType);
      if (index >= 0) {
        pending.splice(index, 1);
        return;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for frame ${msgType}`);
      await new Promise<void>((resolve) => {
        wake = resolve;
        setTimeout(resolve, 50);
      });
    }
  };

  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  socket.send(encodeFrame(MSG.HELLO, { clientVersion: 1 }));
  await waitFor(MSG.WELCOME);

  return {
    async apply(edit: unknown) {
      socket.send(encodeFrame(MSG.EDIT, edit));
      await waitFor(MSG.APPLY);
    },
    close: () => socket.close(),
  };
}

test('undo removes an agent edit', async ({ page }) => {
  await page.goto('/?as=undo-agent');
  await expect(page.getByRole('button', { name: 'Rectangle' })).toBeVisible();

  const agent = await connectAgent(page);
  try {
    await agent.apply({ op: 'upsert_element', element: agentRect('agent-edit-1', 420, 320) });
    await expect.poll(async () => (await boardElements(page)).length).toBe(1);

    // The page receives the same broadcast; let it apply before undoing.
    await page.waitForTimeout(200);
    await page.keyboard.press('Control+z');
    await expect.poll(async () => (await boardElements(page)).length).toBe(0);
  } finally {
    agent.close();
  }
});

test('a batched agent edit is one undo step', async ({ page }) => {
  await page.goto('/?as=undo-agent-batch');
  await expect(page.getByRole('button', { name: 'Rectangle' })).toBeVisible();

  const agent = await connectAgent(page);
  try {
    // One logical agent action: two elements in a single atomic batch.
    await agent.apply({
      op: 'batch',
      edits: [
        { op: 'upsert_element', element: agentRect('agent-batch-a', 420, 320) },
        { op: 'upsert_element', element: agentRect('agent-batch-b', 600, 320) },
      ],
    });
    await expect.poll(async () => (await boardElements(page)).length).toBe(2);

    await page.waitForTimeout(200);
    // A single undo takes the whole batch back, not one element at a time.
    await page.keyboard.press('Control+z');
    await expect.poll(async () => (await boardElements(page)).length).toBe(0);
  } finally {
    agent.close();
  }
});

test('undo takes back a newer agent edit before the user action', async ({ page }) => {
  await page.goto('/?as=undo-agent-order');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);

  const agent = await connectAgent(page);
  try {
    await agent.apply({ op: 'upsert_element', element: agentRect('agent-edit-2', 500, 380) });
    await expect.poll(async () => (await boardElements(page)).length).toBe(2);
    await page.waitForTimeout(200);

    // The agent edit is newer than the drawn rectangle, so it goes first.
    await page.keyboard.press('Control+z');
    await expect.poll(async () => (await boardElements(page)).length).toBe(1);
    await page.keyboard.press('Control+z');
    await expect.poll(async () => (await boardElements(page)).length).toBe(0);
  } finally {
    agent.close();
  }
});

test('an agent edit that lands mid-drag stays out of the drag undo step', async ({ page }) => {
  await page.goto('/?as=agent-mid-drag');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);
  await drawRect(page, box, { x: 400, y: 300 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(2);

  const victim = (await boardElements(page)).find((element) => element.x === 400);
  if (!victim?.id) throw new Error('victim rectangle not found');

  const agent = await connectAgent(page);
  try {
    // Grab the first rectangle and start dragging it.
    await page.mouse.move(box.x + 260, box.y + 240);
    await page.mouse.down();
    await page.mouse.move(box.x + 300, box.y + 270, { steps: 3 });

    // The agent deletes the other rectangle while the drag is still in flight.
    await agent.apply({ op: 'delete_element', id: victim.id });
    await page.waitForTimeout(200);

    await page.mouse.move(box.x + 320, box.y + 280, { steps: 3 });
    await page.mouse.up();

    const count = async () => (await boardElements(page)).length;
    const dragged = async () => {
      const rect = (await boardElements(page)).find((element) => element.id !== victim.id);
      return rect ? { x: rect.x, y: rect.y } : null;
    };
    await expect.poll(dragged).toEqual({ x: 260, y: 240 });
    await expect.poll(count).toBe(1);

    // Undo 1: the agent's delete, leaving the drag where the user dropped it.
    await page.keyboard.press('Control+z');
    await expect.poll(count).toBe(2);
    await expect.poll(dragged).toEqual({ x: 260, y: 240 });

    // Undo 2: the drag itself.
    await page.keyboard.press('Control+z');
    await expect.poll(dragged).toEqual({ x: 200, y: 200 });
    await expect.poll(count).toBe(2);

    // Redo the drag only: the agent's delete is still undone at this point.
    await page.keyboard.press('Control+Shift+z');
    await expect.poll(dragged).toEqual({ x: 260, y: 240 });
    await expect.poll(count).toBe(2);

    // Redo the agent's delete.
    await page.keyboard.press('Control+Shift+z');
    await expect.poll(count).toBe(1);
  } finally {
    agent.close();
  }
});

test('optimistic edits survive a delayed WELCOME snapshot', async ({ page }) => {
  let releaseWelcome: (() => void) | null = null;
  let released = false;
  let sawEditAfterRelease = false;
  const pageMsgTypes: number[] = [];
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const frame = Buffer.isBuffer(message) ? message : Buffer.from(message);
      const msgType = frame.readUInt8(2);
      if (released && msgType === 4) sawEditAfterRelease = true;
      pageMsgTypes.push(msgType);
      server.send(frame);
    });
    server.onMessage((message) => {
      const frame = Buffer.isBuffer(message) ? message : Buffer.from(message);
      const msgType = frame.readUInt8(2);
      if (msgType === 2 && releaseWelcome === null) {
        releaseWelcome = () => {
          released = true;
          ws.send(frame);
        };
        return;
      }
      // Drop echoes of edits sent before WELCOME; the optimistic edit must
      // survive because it is replayed after the snapshot, not by luck.
      if (!sawEditAfterRelease && msgType === 5) return;
      ws.send(frame);
    });
  });

  await page.goto('/?as=welcome-race');
  const box = await canvasBox(page);
  await expect.poll(() => releaseWelcome !== null).toBe(true);
  // HELLO is sent only once the page WebSocket reaches OPEN.
  await expect.poll(() => pageMsgTypes.includes(1)).toBe(true);

  // Make an optimistic edit while the server's initial WELCOME is still in flight.
  await page.getByRole('button', { name: 'Text' }).click();
  await page.mouse.click(box.x + 200, box.y + 160);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Before welcome');
  await editor.press('Enter');
  await expect(page.getByTestId('connection-status')).toBeVisible();

  // Now let the stale snapshot reach the page; the optimistic edit must survive.
  releaseWelcome!();
  await expect(page.getByTestId('connection-status')).toBeHidden();
  await expect
    .poll(async () => {
      const text = (await boardElements(page)).find((el) => el.type === 'text');
      return typeof text?.text === 'string' ? text.text : text?.text?.text;
    })
    .toBe('Before welcome');

  await page.mouse.click(box.x + 210, box.y + 175);
  await page.keyboard.press('Control+Shift+Period');
  await expect
    .poll(async () => {
      const text = (await boardElements(page)).find((el) => el.type === 'text');
      return text?.fontSize;
    })
    .toBe(24);
});

test('delayed own echoes do not roll back newer local edits', async ({ page }) => {
  let heldApply: Buffer | null = null;
  let releaseApply: (() => void) | null = null;
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    server.onMessage((message) => {
      const frame = Buffer.isBuffer(message) ? message : Buffer.from(message);
      const msgType = frame.readUInt8(2);
      if (msgType === 5 && releaseApply === null) {
        heldApply = frame;
        releaseApply = () => ws.send(frame);
        return;
      }
      ws.send(frame);
    });
  });

  await page.goto('/?as=delayed-own-echo');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 180, height: 90 });
  await expect.poll(() => heldApply !== null).toBe(true);

  // Add a label while the shape's creation echo is still in flight.
  await page.mouse.dblclick(box.x + 290, box.y + 245);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Label');
  await editor.press('Enter');
  await expect(editor).toHaveCount(0);

  const labelSize = async () => {
    const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
    return typeof rect?.text === 'object' ? rect.text.fontSize : undefined;
  };
  await expect.poll(labelSize).toBe(20);

  // Select the shape, then deliver the stale creation echo before the shortcut.
  await page.mouse.click(box.x + 215, box.y + 215);
  releaseApply!();
  await page.waitForTimeout(100);

  await page.keyboard.press('Control+Shift+Period');
  await expect.poll(labelSize).toBe(24);
});

test('font size shortcuts grow and shrink a standalone text', async ({ page }) => {
  await page.goto('/?as=font-size-text');
  const box = await canvasBox(page);
  await page.getByRole('button', { name: 'Text' }).click();
  await page.mouse.click(box.x + 200, box.y + 160);

  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Size');
  await editor.press('Enter');

  const size = async () => {
    const element = (await boardElements(page)).find((el) => el.type === 'text');
    return element?.fontSize;
  };
  await expect.poll(size).toBe(20);

  // Select the text by clicking it, then step the size up and down.
  await page.mouse.click(box.x + 210, box.y + 175);
  await page.keyboard.press('Control+Shift+Period');
  await expect.poll(size).toBe(24);

  await page.keyboard.press('Control+Shift+Comma');
  await page.keyboard.press('Control+Shift+Comma');
  await expect.poll(size).toBe(18);

  // Each step is its own undo entry.
  await page.keyboard.press('Control+z');
  await expect.poll(size).toBe(20);
});

test('font size shortcuts affect a shape label', async ({ page }) => {
  await page.goto('/?as=font-size-label');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 180, height: 90 });

  // Double-click the shape to add a label.
  await page.mouse.dblclick(box.x + 290, box.y + 245);
  const editor = page.locator('textarea');
  await expect(editor).toBeVisible();
  await editor.fill('Label');
  await editor.press('Enter');

  const labelSize = async () => {
    const rect = (await boardElements(page)).find((el) => el.type === 'rectangle');
    return typeof rect?.text === 'object' ? rect.text.fontSize : undefined;
  };
  await expect.poll(labelSize).toBe(20);

  await page.mouse.click(box.x + 215, box.y + 215);
  await page.keyboard.press('Control+Shift+Period');
  await expect.poll(labelSize).toBe(24);

  await page.keyboard.press('Control+z');
  await expect.poll(labelSize).toBe(20);
});

/**
 * Connector anchoring, phase 1: dragging a line/arrow endpoint onto an element
 * attaches it (auto anchor), and the attached end follows the element.
 */
const round1 = (value: number | undefined) =>
  value === undefined ? null : Math.round(value * 10) / 10;

async function drawArrow(
  page: Page,
  box: { x: number; y: number },
  from: { x: number; y: number },
  to: { x: number; y: number },
): Promise<void> {
  await page.getByRole('button', { name: 'Arrow' }).click();
  await page.mouse.move(box.x + from.x, box.y + from.y);
  await page.mouse.down();
  await page.mouse.move(box.x + to.x, box.y + to.y, { steps: 5 });
  await page.mouse.up();
  // The tool returns to Select; click the line body to select it.
  await page.mouse.click(box.x + (from.x + to.x) / 2, box.y + (from.y + to.y) / 2);
}

async function boardOfType(page: Page, type: string) {
  return (await boardElements(page)).find((el) => el.type === type);
}

/** Wait until the drawn rectangle is persisted, then return its id. */
async function persistedRectId(page: Page): Promise<string> {
  let id: string | undefined;
  await expect
    .poll(async () => {
      id = (await boardOfType(page, 'rectangle'))?.id;
      return id;
    })
    .toBeDefined();
  if (!id) throw new Error('rectangle was not persisted');
  return id;
}

test('an arrow endpoint attaches to a shape and follows it', async ({ page }) => {
  await page.goto('/?as=attach-follow');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await drawArrow(page, box, { x: 500, y: 400 }, { x: 600, y: 450 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(2);

  // Drag the arrow's start endpoint onto the rectangle.
  await page.mouse.move(box.x + 500, box.y + 400);
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 240, { steps: 5 });
  await page.mouse.up();

  const rectId = await persistedRectId(page);
  await expect.poll(async () => (await boardOfType(page, 'line'))?.startBinding?.elementId).toBe(
    rectId,
  );
  // Released inside the shape, away from any anchor handle: auto anchoring.
  expect((await boardOfType(page, 'line'))?.startBinding?.side).toBeUndefined();

  const attached = (await boardOfType(page, 'line'))?.points?.[0];
  const rect = await boardOfType(page, 'rectangle');
  expect(attached).toBeDefined();
  // The attached end sits on the rectangle's boundary, facing the other end.
  const onBoundary = (point: { x: number; y: number }, el: BoardElement) => {
    const x = el.x ?? 0;
    const y = el.y ?? 0;
    const w = el.width ?? 0;
    const h = el.height ?? 0;
    return (
      Math.abs(point.x - x) < 0.6 ||
      Math.abs(point.x - (x + w)) < 0.6 ||
      Math.abs(point.y - y) < 0.6 ||
      Math.abs(point.y - (y + h)) < 0.6
    );
  };
  expect(onBoundary(attached!, rect!)).toBe(true);

  // Move the rectangle: the attached endpoint travels with it.
  await page.mouse.move(box.x + 230, box.y + 215);
  await page.mouse.down();
  await page.mouse.move(box.x + 270, box.y + 235, { steps: 5 });
  await page.mouse.up();

  await expect.poll(async () => (await boardOfType(page, 'rectangle'))?.x).toBe(240);
  const moved = (await boardOfType(page, 'line'))?.points?.[0];
  expect(moved!.x).toBeGreaterThan(attached!.x);
  expect(moved!.y).toBeGreaterThan(attached!.y);
  expect(onBoundary(moved!, await boardOfType(page, 'rectangle'))).toBe(true);

  // Undo restores both the rectangle and the connector.
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await boardOfType(page, 'rectangle'))?.x).toBe(200);
  await expect
    .poll(async () => round1((await boardOfType(page, 'line'))?.points?.[0]?.x))
    .toBe(round1(attached!.x));
  await expect
    .poll(async () => round1((await boardOfType(page, 'line'))?.points?.[0]?.y))
    .toBe(round1(attached!.y));
});

test('dragging an attached endpoint away detaches it', async ({ page }) => {
  await page.goto('/?as=attach-detach');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await drawArrow(page, box, { x: 500, y: 400 }, { x: 600, y: 450 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(2);

  await page.mouse.move(box.x + 500, box.y + 400);
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 240, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await boardOfType(page, 'line'))?.startBinding).toBeDefined();

  const attached = (await boardOfType(page, 'line'))?.points?.[0];
  // Re-select the arrow, then drag the attached end into open space.
  await page.mouse.click(box.x + 500, box.y + 380);
  await page.mouse.move(box.x + attached!.x, box.y + attached!.y);
  await page.mouse.down();
  await page.mouse.move(box.x + 700, box.y + 520, { steps: 5 });
  await page.mouse.up();

  await expect.poll(async () => (await boardOfType(page, 'line'))?.startBinding).toBeUndefined();
  const detached = (await boardOfType(page, 'line'))?.points?.[0];
  await expect.poll(async () => round1(detached?.x)).not.toBe(round1(attached!.x));
});

test('deleting a bound shape detaches the arrow and undo restores the binding', async ({
  page,
}) => {
  await page.goto('/?as=attach-delete');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await drawArrow(page, box, { x: 500, y: 400 }, { x: 600, y: 450 });
  await expect.poll(async () => (await boardElements(page)).length).toBe(2);

  await page.mouse.move(box.x + 500, box.y + 400);
  await page.mouse.down();
  await page.mouse.move(box.x + 300, box.y + 240, { steps: 5 });
  await page.mouse.up();

  const rectId = await persistedRectId(page);
  await expect.poll(async () => (await boardOfType(page, 'line'))?.startBinding?.elementId).toBe(
    rectId,
  );

  await page.mouse.click(box.x + 230, box.y + 215);
  await page.keyboard.press('Delete');
  await expect.poll(async () => (await boardElements(page)).length).toBe(1);
  await expect.poll(async () => (await boardOfType(page, 'line'))?.startBinding).toBeUndefined();

  // Undo brings the shape back together with the connection.
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await boardOfType(page, 'rectangle'))?.id).toBe(rectId);
  await expect.poll(async () => (await boardOfType(page, 'line'))?.startBinding?.elementId).toBe(
    rectId,
  );
});

test('drawing an arrow from a shape attaches its start end', async ({ page }) => {
  await page.goto('/?as=attach-create-start');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });

  // Start the drag inside the rectangle, release in open space.
  await page.getByRole('button', { name: 'Arrow' }).click();
  await page.mouse.move(box.x + 230, box.y + 215);
  await page.mouse.down();
  await page.mouse.move(box.x + 500, box.y + 400, { steps: 5 });
  await page.mouse.up();

  const rectId = await persistedRectId(page);
  await expect.poll(async () => (await boardOfType(page, 'line'))?.startBinding?.elementId).toBe(
    rectId,
  );
  await expect.poll(async () => (await boardOfType(page, 'line'))?.endBinding).toBeUndefined();

  // The start snapped to the rectangle's boundary facing the free end.
  const start = (await boardOfType(page, 'line'))?.points?.[0];
  await expect.poll(async () => round1(start?.y)).toBe(280);

  // Moving the rectangle drags the attached end along.
  await page.mouse.move(box.x + 230, box.y + 215);
  await page.mouse.down();
  await page.mouse.move(box.x + 270, box.y + 245, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await boardOfType(page, 'rectangle'))?.y).toBe(230);
  const movedStart = (await boardOfType(page, 'line'))?.points?.[0];
  expect(movedStart!.y).toBeGreaterThan(start!.y);
});

test('drawing an arrow onto a shape attaches its end', async ({ page }) => {
  await page.goto('/?as=attach-create-end');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });

  await page.getByRole('button', { name: 'Line' }).click();
  await page.mouse.move(box.x + 500, box.y + 400);
  await page.mouse.down();
  await page.mouse.move(box.x + 230, box.y + 215, { steps: 5 });
  await page.mouse.up();

  const rectId = await persistedRectId(page);
  await expect.poll(async () => (await boardOfType(page, 'line'))?.endBinding?.elementId).toBe(
    rectId,
  );
  await expect.poll(async () => (await boardOfType(page, 'line'))?.startBinding).toBeUndefined();
});

test('a line drawn inside a single shape stays free', async ({ page }) => {
  await page.goto('/?as=attach-create-inside');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 240, height: 140 });

  await page.getByRole('button', { name: 'Line' }).click();
  await page.mouse.move(box.x + 230, box.y + 230);
  await page.mouse.down();
  await page.mouse.move(box.x + 330, box.y + 290, { steps: 5 });
  await page.mouse.up();

  await expect.poll(async () => (await boardOfType(page, 'line'))?.startBinding).toBeUndefined();
  await expect.poll(async () => (await boardOfType(page, 'line'))?.endBinding).toBeUndefined();
});

/** Draw a rectangle plus a vertical arrow below it, and select the arrow. */
async function setupArrowBelowShape(
  page: Page,
  box: { x: number; y: number },
): Promise<void> {
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });
  await page.getByRole('button', { name: 'Arrow' }).click();
  await page.mouse.move(box.x + 280, box.y + 450);
  await page.mouse.down();
  await page.mouse.move(box.x + 280, box.y + 520, { steps: 5 });
  await page.mouse.up();
  // Select the arrow by its body.
  await page.mouse.click(box.x + 280, box.y + 485);
}

test('releasing on an anchor handle pins that edge midpoint', async ({ page }) => {
  await page.goto('/?as=attach-side-top');
  const box = await canvasBox(page);
  await setupArrowBelowShape(page, box);

  // Drag the start endpoint onto the top anchor handle of the rectangle.
  await page.mouse.move(box.x + 280, box.y + 450);
  await page.mouse.down();
  await page.mouse.move(box.x + 280, box.y + 200, { steps: 6 });
  await page.mouse.up();

  const rectId = await persistedRectId(page);
  await expect
    .poll(async () => (await boardOfType(page, 'line'))?.startBinding)
    .toEqual({ elementId: rectId, side: 'top' });
  // The endpoint sits exactly where the handle was, not somewhere along the edge.
  await expect.poll(async () => (await boardOfType(page, 'line'))?.points?.[0]).toEqual({
    x: 280,
    y: 200,
  });

  // Moving the shape keeps the endpoint at the new top edge midpoint.
  await page.mouse.move(box.x + 230, box.y + 215);
  await page.mouse.down();
  await page.mouse.move(box.x + 270, box.y + 235, { steps: 5 });
  await page.mouse.up();

  await expect.poll(async () => (await boardOfType(page, 'rectangle'))?.x).toBe(240);
  await expect.poll(async () => (await boardOfType(page, 'line'))?.points?.[0]).toEqual({
    x: 320,
    y: 220,
  });
});

test('releasing inside the shape keeps auto anchoring on the outline', async ({ page }) => {
  await page.goto('/?as=attach-inside-auto');
  const box = await canvasBox(page);
  await setupArrowBelowShape(page, box);

  // The centre of the rectangle, away from every edge handle.
  await page.mouse.move(box.x + 280, box.y + 450);
  await page.mouse.down();
  await page.mouse.move(box.x + 280, box.y + 240, { steps: 6 });
  await page.mouse.up();

  const rectId = await persistedRectId(page);
  await expect
    .poll(async () => (await boardOfType(page, 'line'))?.startBinding)
    .toEqual({ elementId: rectId });
  // Auto: the outline point facing the other end (straight down -> bottom edge).
  await expect.poll(async () => (await boardOfType(page, 'line'))?.points?.[0]).toEqual({
    x: 280,
    y: 280,
  });
});

test('drawing from an anchor handle pins that side on creation', async ({ page }) => {
  await page.goto('/?as=attach-create-side');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });

  // Start the arrow exactly on the rectangle's right anchor handle.
  await page.getByRole('button', { name: 'Arrow' }).click();
  await page.mouse.move(box.x + 360, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 600, box.y + 240, { steps: 5 });
  await page.mouse.up();

  const rectId = await persistedRectId(page);
  await expect
    .poll(async () => (await boardOfType(page, 'line'))?.startBinding)
    .toEqual({ elementId: rectId, side: 'right' });
  await expect.poll(async () => (await boardOfType(page, 'line'))?.points?.[0]).toEqual({
    x: 360,
    y: 240,
  });
});

test('releasing near an edge pins a continuous anchor', async ({ page }) => {
  await page.goto('/?as=anchor-offset');
  const box = await canvasBox(page);
  await setupArrowBelowShape(page, box);

  // Drop the endpoint a few pixels inside the left edge, away from the handles.
  await page.mouse.move(box.x + 280, box.y + 450);
  await page.mouse.down();
  await page.mouse.move(box.x + 203, box.y + 225, { steps: 6 });
  await page.mouse.up();

  const rectId = await persistedRectId(page);
  await expect
    .poll(async () => (await boardOfType(page, 'line'))?.startBinding)
    .toEqual({ elementId: rectId, side: 'left', anchor: { x: 0, y: 0.3125 } });
  await expect.poll(async () => (await boardOfType(page, 'line'))?.points?.[0]).toEqual({
    x: 200,
    y: 225,
  });

  // The pinned spot keeps its relative position when the shape moves.
  await page.mouse.move(box.x + 300, box.y + 250);
  await page.mouse.down();
  await page.mouse.move(box.x + 340, box.y + 270, { steps: 5 });
  await page.mouse.up();

  await expect.poll(async () => (await boardOfType(page, 'rectangle'))?.x).toBe(240);
  await expect.poll(async () => (await boardOfType(page, 'line'))?.points?.[0]).toEqual({
    x: 240,
    y: 245,
  });
});

test('draw.io export links attached connectors to their shapes', async ({ page }) => {
  await page.goto('/?as=anchor-export');
  const box = await canvasBox(page);
  await drawRect(page, box, { x: 200, y: 200 }, { width: 160, height: 80 });

  // Draw an arrow from the rectangle's right anchor handle.
  await page.getByRole('button', { name: 'Arrow' }).click();
  await page.mouse.move(box.x + 360, box.y + 240);
  await page.mouse.down();
  await page.mouse.move(box.x + 600, box.y + 240, { steps: 5 });
  await page.mouse.up();

  const rectId = await persistedRectId(page);
  await expect.poll(async () => (await boardOfType(page, 'line'))?.startBinding?.side).toBe(
    'right',
  );

  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Export' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /draw\.io/ }).click();
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export' }).click();
  const path = await (await download).path();
  expect(path).not.toBeNull();
  const xml = await readFile(path as string, 'utf8');

  // The edge is linked to the shape, leaving from its right edge midpoint.
  expect(xml).toContain(`source="cell-${rectId}"`);
  expect(xml).toContain('exitX=1');
  expect(xml).toContain('exitY=0.5');
  expect(xml).toContain('exitPerimeter=0');
  expect(xml).not.toContain('entryX=');
});
