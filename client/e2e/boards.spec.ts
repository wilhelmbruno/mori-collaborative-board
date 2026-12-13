import { test, expect, type Page } from '@playwright/test';

// Board management: list drawings, open one, and delete (with confirmation).
// These run against the dev-auth harness, so each `?as=<name>` is an isolated
// user with its own set of boards.

interface BoardLike {
  id: string;
  title: string;
}

/** Preserve the dev/test identity (`?as=`) when calling the REST API directly. */
async function createBoardViaApi(page: Page, title: string): Promise<BoardLike> {
  return page.evaluate(async (boardTitle) => {
    const as = new URLSearchParams(location.search).get('as');
    const q = as ? `?as=${encodeURIComponent(as)}` : '';
    const res = await fetch(`/api/boards${q}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: boardTitle }),
    });
    return (await res.json()) as BoardLike;
  }, title);
}

async function boardTitles(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const as = new URLSearchParams(location.search).get('as');
    const q = as ? `?as=${encodeURIComponent(as)}` : '';
    const boards = (await (await fetch(`/api/boards${q}`)).json()) as { title: string }[];
    return boards.map((board) => board.title);
  });
}

async function openBoardsDialog(page: Page) {
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('menuitem', { name: 'Drawings' }).click();
  return page.getByTestId('boards-dialog');
}

test('the drawings dialog lists the current board', async ({ page }) => {
  await page.goto('/?as=boards-list');
  // Wait for the app to settle on its initial (Untitled) board first.
  await expect(page).toHaveTitle('Mori - Untitled');

  const dialog = await openBoardsDialog(page);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText('Untitled', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Current', { exact: true })).toBeVisible();
});

test('clicking a drawing opens it', async ({ page }) => {
  await page.goto('/?as=boards-open');
  await expect(page).toHaveTitle('Mori - Untitled');
  const second = await createBoardViaApi(page, 'Second drawing');

  const dialog = await openBoardsDialog(page);
  await dialog.getByRole('button', { name: /^Second drawing/ }).click();

  await expect(page).toHaveURL(new RegExp(`board=${second.id}`));
  await expect(page).toHaveTitle('Mori - Second drawing');
});

test('deleting a non-current drawing removes it', async ({ page }) => {
  await page.goto('/?as=boards-delete-other');
  await expect(page).toHaveTitle('Mori - Untitled');
  await createBoardViaApi(page, 'Disposable');

  const dialog = await openBoardsDialog(page);
  await expect(dialog.getByText('Disposable', { exact: true })).toBeVisible();

  await dialog.getByRole('button', { name: 'Delete Disposable' }).click();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();

  await expect(dialog.getByText('Disposable', { exact: true })).toHaveCount(0);
  expect(await boardTitles(page)).not.toContain('Disposable');
});

test('cancelling a delete keeps the drawing', async ({ page }) => {
  await page.goto('/?as=boards-cancel');
  await expect(page).toHaveTitle('Mori - Untitled');
  await createBoardViaApi(page, 'Keep me');

  const dialog = await openBoardsDialog(page);
  await dialog.getByRole('button', { name: 'Delete Keep me' }).click();
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await expect(dialog.getByText('Keep me', { exact: true })).toBeVisible();
  expect(await boardTitles(page)).toContain('Keep me');
});

test('deleting the current drawing opens another one', async ({ page }) => {
  await page.goto('/?as=boards-delete-current');
  await expect(page).toHaveTitle('Mori - Untitled');
  const second = await createBoardViaApi(page, 'Survivor');

  const dialog = await openBoardsDialog(page);
  // The loaded board is the Untitled one; deleting it must land on Survivor.
  await dialog.getByRole('button', { name: 'Delete Untitled' }).click();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();

  await expect(page).toHaveURL(new RegExp(`board=${second.id}`));
  await expect(page).toHaveTitle('Mori - Survivor');
});
