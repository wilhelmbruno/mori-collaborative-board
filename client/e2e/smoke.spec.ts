import { test, expect } from '@playwright/test';

// Smoke tests for the dev-auth test harness. The server runs in `dev` auth mode
// against a throwaway DB (see scripts/serve-test.mjs), so no identity provider
// is needed.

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
