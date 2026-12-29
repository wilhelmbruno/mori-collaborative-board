import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Locator, type Page } from '@playwright/test';

import { DEFAULT_FILL_PALETTE } from '../src/palette';
import { CANVAS_BACKGROUND, TEXT_COLOR, transformFill } from '../src/theme/colors';

// WCAG 2.2 AA automated checks on the UI chrome, keyboard-only journeys on
// menus/dialogs, and colour-contrast checks for text drawn on the canvas.
// Canvas content itself is a bitmap and is not fully screen-reader accessible;
// the chrome and exported formats are the accessible path (see
// docs/architecture/client-technology.md).

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

async function expectNoAxeViolations(page: Page, label: string): Promise<void> {
  const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
  if (violations.length > 0) {
    const details = violations
      .map(
        (violation) =>
          `${violation.id} (${violation.impact}): ${violation.help} — ${violation.nodes
            .map((node) => `${node.target.join(' ')} (${node.failureSummary ?? ''})`)
            .join('; ')}`,
      )
      .join('\n');
    throw new Error(`${label}: ${violations.length} axe violation(s)\n${details}`);
  }
}

test('board load has no WCAG A/AA violations in light and dark themes', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/?as=a11y-board');
  await expect(page.getByRole('button', { name: 'Rectangle' })).toBeVisible();
  await expectNoAxeViolations(page, 'board (light)');

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.reload();
  await expect(page.getByRole('button', { name: 'Rectangle' })).toBeVisible();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await expect(page.locator('canvas')).toHaveAttribute('data-canvas-theme', 'dark');
  await expectNoAxeViolations(page, 'board (dark)');
});

test('menu and every dialog have no WCAG A/AA violations', async ({ page }) => {
  await page.goto('/?as=a11y-dialogs');
  const menuButton = page.getByRole('button', { name: 'Menu' });
  await expect(menuButton).toBeVisible();

  await menuButton.click();
  await expect(page.getByRole('menuitem', { name: 'Export' })).toBeVisible();
  // Let the open animation settle so axe measures final colors.
  await page.waitForTimeout(250);
  await expectNoAxeViolations(page, 'menu');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);

  const cases: { item: string; label: string; ready: (page: Page) => Locator }[] = [
    { item: 'Drawings', label: 'drawings dialog', ready: (p) => p.getByTestId('boards-dialog') },
    {
      item: 'New',
      label: 'new drawing dialog',
      ready: (p) => p.getByRole('heading', { name: 'New drawing' }),
    },
    {
      item: 'Rename',
      label: 'rename drawing dialog',
      ready: (p) => p.getByRole('heading', { name: 'Rename drawing' }),
    },
    {
      item: 'Export',
      label: 'export dialog',
      ready: (p) => p.getByRole('heading', { name: 'Export drawing' }),
    },
    {
      item: 'Invite link',
      label: 'invite dialog',
      ready: (p) => p.getByRole('textbox', { name: 'Invite link' }),
    },
    {
      item: 'Agent token',
      label: 'agent token dialog',
      ready: (p) => p.getByRole('heading', { name: 'Agent token' }),
    },
    {
      item: 'Appearance',
      label: 'appearance dialog',
      ready: (p) => p.getByRole('heading', { name: 'Appearance' }),
    },
    {
      item: 'Shortcuts',
      label: 'shortcuts dialog',
      ready: (p) => p.getByTestId('shortcuts-dialog'),
    },
  ];

  for (const entry of cases) {
    await page.getByRole('button', { name: 'Menu' }).click();
    await page.getByRole('menuitem', { name: entry.item }).click();
    await expect(entry.ready(page)).toBeVisible();
    // Let the open animation settle so axe measures final colors.
    await page.waitForTimeout(300);
    await expectNoAxeViolations(page, entry.label);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  }
});

test('keyboard-only journey opens a menu and dialog, traps focus, and restores focus', async ({
  page,
}) => {
  await page.goto('/?as=a11y-keyboard');
  await expect(page.getByRole('button', { name: 'Rectangle' })).toBeVisible();

  // Tab reaches the Menu button and changes its computed style for a visible focus ring.
  const menuButton = page.getByRole('button', { name: 'Menu' });
  const focusStyle = () =>
    menuButton.evaluate((el) => {
      const style = getComputedStyle(el);
      return { outline: style.outlineStyle, shadow: style.boxShadow };
    });
  const unfocused = await focusStyle();
  await page.keyboard.press('Tab');
  await expect(menuButton).toBeFocused();
  const focused = await focusStyle();
  expect(focused).not.toEqual(unfocused);
  expect(focused.outline !== 'none' || focused.shadow !== 'none').toBe(true);

  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu')).toBeVisible();

  const activeText = () => page.evaluate(() => document.activeElement?.textContent ?? '');
  for (let i = 0; i < 20; i++) {
    if ((await activeText()).includes('Appearance')) break;
    await page.keyboard.press('ArrowDown');
    // Radix moves roving focus on the next tick.
    await page.waitForTimeout(50);
  }
  expect(await activeText()).toContain('Appearance');
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Appearance' })).toBeVisible();

  // Tab cycles within the dialog rather than escaping to the page behind it.
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(
      () => !!document.activeElement?.closest('[role="dialog"]'),
    );
    expect(inside).toBe(true);
  }

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(menuButton).toBeFocused();
});

test('shortcuts dialog opens with ? and closes with Escape', async ({ page }) => {
  await page.goto('/?as=a11y-shortcuts');
  await expect(page.getByRole('button', { name: 'Rectangle' })).toBeVisible();

  await page.keyboard.press('?');
  const dialog = page.getByTestId('shortcuts-dialog');
  await expect(dialog).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

function parseHex(color: string): [number, number, number] {
  const hex = color.trim().replace(/^#/, '');
  if (hex.length === 3) {
    return [0, 1, 2].map((i) => Number.parseInt(hex[i]! + hex[i]!, 16)) as [
      number,
      number,
      number,
    ];
  }
  return [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)) as [
    number,
    number,
    number,
  ];
}

function relativeLuminance(color: string): number {
  const [r, g, b] = parseHex(color).map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const first = relativeLuminance(a);
  const second = relativeLuminance(b);
  const [lighter, darker] = first > second ? [first, second] : [second, first];
  return (lighter + 0.05) / (darker + 0.05);
}

test('canvas text meets WCAG AA contrast in both appearances', () => {
  const failures: string[] = [];
  const check = (label: string, fg: string, bg: string) => {
    const ratio = contrastRatio(fg, bg);
    if (ratio < 4.5) failures.push(`${label}: ${fg} on ${bg} = ${ratio.toFixed(2)}`);
  };

  check('light text on canvas background', TEXT_COLOR.light, CANVAS_BACKGROUND.light);
  check('dark text on canvas background', TEXT_COLOR.dark, CANVAS_BACKGROUND.dark);
  for (const fill of DEFAULT_FILL_PALETTE) {
    check(`light label on fill ${fill}`, TEXT_COLOR.light, fill);
    check(
      `dark label on fill ${fill}`,
      TEXT_COLOR.dark,
      transformFill(fill, 'dark'),
    );
  }
  expect(failures).toEqual([]);
});
