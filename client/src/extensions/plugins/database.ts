/**
 * Database icon.
 *
 * A database is an ordinary `rectangle` element tagged
 * `meta.extension = "database"`. The server persists `meta` verbatim, so the
 * tag survives reloads, undo/redo and copy/paste; this extension owns how
 * tagged elements look (a stylized barrel/cylinder) through the generic
 * `drawShape` hook. Optional text uses Mori's ordinary shape label.
 */
import { Database } from 'lucide-react';

import { defineExtension, type ToolContext } from '../api';
import type { Point, Rectangle } from '../../model/board';

/** Palette blue, matching the default fill swatch family. */
const FILL = '#a5d8ff';
const INK = '#1e1e1e';
const MIN_SIZE = 2;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The drag in progress, if any (one canvas per page, like the core tools). */
let draft: { start: Point; current: Point } | null = null;

function normalize(start: Point, end: Point): Box {
  return {
    x: Math.min(start.x, end.x),
    y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x),
    height: Math.abs(end.y - start.y),
  };
}

/** Vertical radius of the top/bottom ellipse for a barrel inside `box`. */
function ellipseRadius(box: Box): number {
  return Math.max(1, Math.min(box.height * 0.16, box.width * 0.22, box.height / 2));
}

/** Paint a stylized database barrel: rounded ends, two hoops and a top rim. */
function paint(
  ctx: CanvasRenderingContext2D,
  context: ToolContext,
  box: Box,
  fillColor: string,
  strokeColor: string,
): void {
  const { x, y, width, height } = box;
  const cx = x + width / 2;
  const rx = width / 2;
  const ry = ellipseRadius(box);
  const bodyTop = y + ry;
  const bodyBottom = y + height - ry;
  const bodyHeight = Math.max(0, height - 2 * ry);
  const fill = context.themeFill(fillColor);
  const stroke = context.themeStroke(strokeColor);

  ctx.save();
  ctx.lineWidth = 2;
  ctx.strokeStyle = stroke;

  // Body: vertical sides joined by the lower half of the bottom ellipse.
  ctx.beginPath();
  ctx.moveTo(x, bodyTop);
  ctx.lineTo(x, bodyBottom);
  ctx.ellipse(cx, bodyBottom, rx, ry, 0, Math.PI, 0, true);
  ctx.lineTo(x + width, bodyTop);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();

  // Outline only the sides and bottom; the top ellipse paints the top seam.
  ctx.beginPath();
  ctx.moveTo(x, bodyTop);
  ctx.lineTo(x, bodyBottom);
  ctx.ellipse(cx, bodyBottom, rx, ry, 0, Math.PI, 0, true);
  ctx.lineTo(x + width, bodyTop);
  ctx.stroke();

  // Two curved hoops give the cylinder its barrel-like stack look.
  const hoopRy = Math.max(1, ry * 0.55);
  ctx.globalAlpha = 0.55;
  ctx.lineWidth = 1.5;
  for (const fraction of [0.34, 0.67]) {
    const hoopY = bodyTop + bodyHeight * fraction;
    ctx.beginPath();
    ctx.moveTo(x, hoopY);
    ctx.ellipse(cx, hoopY, rx, hoopRy, 0, Math.PI, 0, true);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.lineWidth = 2;

  // Top rim.
  ctx.beginPath();
  ctx.ellipse(cx, bodyTop, rx, ry, 0, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.stroke();

  // Subtle sheen inside the top rim.
  ctx.beginPath();
  ctx.ellipse(cx, bodyTop, rx * 0.68, ry * 0.52, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.3)';
  ctx.fill();
  ctx.restore();
}

export default defineExtension({
  id: 'database',

  tools: [
    {
      id: 'database',
      label: 'Database',
      key: 'd',
      icon: Database,
      cursor: 'crosshair',

      onPointerDown(_context, event) {
        draft = { start: event.point, current: event.point };
      },

      onPointerMove(context, event) {
        if (!draft) return;
        draft = { ...draft, current: event.point };
        context.requestRender();
      },

      onPointerUp(context, event) {
        const start = draft?.start ?? event.point;
        draft = null;
        const box = normalize(start, event.point);
        if (box.width < MIN_SIZE || box.height < MIN_SIZE) {
          context.requestRender();
          return;
        }
        const shape: Rectangle = {
          id: context.newId(),
          type: 'rectangle',
          ...box,
          stroke: { color: INK, width: 2, opacity: 1 },
          fill: { color: FILL, opacity: 1 },
          meta: { extension: 'database' },
        };
        context.upsert(shape);
        context.setTool('select');
        // Invite an optional label; Escape keeps the unlabeled barrel.
        context.editLabel(shape.id);
      },

      drawOverlay(ctx, context) {
        if (!draft) return;
        const box = normalize(draft.start, draft.current);
        if (box.width < MIN_SIZE || box.height < MIN_SIZE) return;
        paint(ctx, context, box, FILL, INK);
      },
    },
  ],

  drawShape(ctx, element, context) {
    if (element.type !== 'rectangle') return false;
    paint(
      ctx,
      context,
      { x: element.x, y: element.y, width: element.width, height: element.height },
      element.fill?.color ?? FILL,
      element.stroke?.color ?? INK,
    );
    return true;
  },
});
