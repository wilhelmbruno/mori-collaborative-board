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
