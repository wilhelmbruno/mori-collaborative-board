import { test, expect, type Page } from '@playwright/test';
import Ajv2020 from 'ajv/dist/2020.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The schema the client ships and the server serves. */
const schemaPath = fileURLToPath(
  new URL('../public/schemas/board-v1.json', import.meta.url),
);
// Typed loosely so the test can inspect the schema's $defs directly.
const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as any;

interface BoardPayload {
  elements: { id: string }[];
}

async function currentBoard(page: Page): Promise<BoardPayload> {
  return page.evaluate(async () => {
    const as = new URLSearchParams(location.search).get('as');
    const q = as ? `?as=${encodeURIComponent(as)}` : '';
    const boards = (await (await fetch(`/api/boards${q}`)).json()) as { id: string }[];
    const board = await (await fetch(`/api/boards/${boards[0]!.id}${q}`)).json();
    return board as BoardPayload;
  });
}

test('the published schema is served and validates a real board', async ({ page }) => {
  const response = await page.request.get('/schemas/board-v1.json');
  expect(response.ok()).toBe(true);
  const served = (await response.json()) as { title?: string };
  expect(served.title).toBe('Mori board');
  expect(served).toEqual(schema);

  // Guard the element union: every model variant must be representable.
  const variants: { $ref: string }[] = schema.$defs.element.allOf[1].oneOf;
  const types = variants.flatMap((ref) => {
    const name = ref.$ref.split('/').pop()!;
    const discriminator = schema.$defs[name].properties.type;
    return discriminator.const ? [discriminator.const] : discriminator.enum;
  });
  expect(types.sort()).toEqual(['ellipse', 'freehand', 'line', 'rectangle', 'text']);

  await page.goto('/?as=schema-validation');
  const box = await page.locator('canvas').boundingBox();
  if (!box) throw new Error('canvas has no bounding box');
  await page.getByRole('button', { name: 'Rectangle' }).click();
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 320, box.y + 280, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await currentBoard(page)).elements.length).toBe(1);

  const ajv = new Ajv2020({ strict: false, allErrors: true, validateFormats: false });
  const validate = ajv.compile(served);
  const valid = validate(await currentBoard(page));
  expect(valid, JSON.stringify(validate.errors, null, 2)).toBe(true);
});
