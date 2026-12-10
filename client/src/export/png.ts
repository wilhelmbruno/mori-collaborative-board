/** Client-side PNG export: rasterizes the native board model. */

import type { BoardCanvas } from '../canvas';
import { DRAWING_FONT } from '../fonts';

const PADDING = 24;
const SCALE = 2;
/** Conservative ceiling; some browsers cap canvas dimensions around 16k. */
const MAX_DIMENSION = 8192;

/**
 * Render the board's content bounds into a PNG. Exports are camera-independent
 * and never include selection handles, previews, or extension overlays.
 */
export async function exportPng(canvas: BoardCanvas): Promise<Blob> {
  await document.fonts.load(`20px "${DRAWING_FONT}"`);
  await document.fonts.ready;

  const bounds = canvas.getContentBounds();
  if (!bounds) throw new Error('There is nothing to export yet.');

  const contentWidth = Math.max(1, bounds.width + PADDING * 2);
  const contentHeight = Math.max(1, bounds.height + PADDING * 2);
  const scale = Math.min(
    SCALE,
    MAX_DIMENSION / contentWidth,
    MAX_DIMENSION / contentHeight,
  );
  const width = Math.max(1, Math.ceil(contentWidth * scale));
  const height = Math.max(1, Math.ceil(contentHeight * scale));

  const target = document.createElement('canvas');
  target.width = width;
  target.height = height;
  const ctx = target.getContext('2d');
  if (!ctx) throw new Error('Could not create the PNG canvas.');

  ctx.fillStyle = canvas.getBackgroundColor();
  ctx.fillRect(0, 0, width, height);
  canvas.renderToContext(ctx, {
    scale,
    offset: { x: -bounds.x + PADDING, y: -bounds.y + PADDING },
  });

  const blob = await new Promise<Blob | null>((resolve) => {
    target.toBlob(resolve, 'image/png');
  });
  if (!blob) throw new Error('Could not create the PNG image.');
  return blob;
}
