/**
 * Post-it notes.
 *
 * A note is an ordinary `rectangle` element tagged `meta.extension = "postit"`.
 * The server persists `meta` verbatim, so the tag survives reloads, undo/redo
 * and copy/paste; this extension owns how tagged elements look (a folded
 * top-right corner) through the generic `drawShape` hook. Nothing in core knows
 * what a post-it is.
 */
import { StickyNote } from 'lucide-react';

import { defineExtension, type ToolContext } from '../api';
import type { Point, Rectangle } from '../../model/board';

/** Light yellow, from the same family as the palette's fill tints. */
const FILL = '#fff3bf';
const INK = '#1e1e1e';
/** Dog-ear size in px, capped relative to the note for small notes. */
const EAR = 26;
const EAR_RATIO = 0.22;
const MIN_SIZE = 2;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The drag in progress, if any (one canvas per page, like the core tools). */
let draft: { start: Point; current: Point; square: boolean } | null = null;

function normalize(start: Point, end: Point, square: boolean): Box {
  let dx = end.x - start.x;
  let dy = end.y - start.y;
  if (square) {
    const size = Math.max(Math.abs(dx), Math.abs(dy));
    dx = (dx < 0 ? -1 : 1) * size;
    dy = (dy < 0 ? -1 : 1) * size;
  }
  return {
    x: Math.min(start.x, start.x + dx),
    y: Math.min(start.y, start.y + dy),
    width: Math.abs(dx),
    height: Math.abs(dy),
  };
}

function earSize(box: Box): number {
  return Math.max(6, Math.min(EAR, Math.round(Math.min(box.width, box.height) * EAR_RATIO)));
}

/** Paint a note: cut top-right corner, folded flap, then the outline. */
function paint(
  ctx: CanvasRenderingContext2D,
  context: ToolContext,
  box: Box,
  fillColor: string,
  strokeColor: string,
): void {
  const ear = earSize(box);
  const { x, y, width, height } = box;
  const fill = context.themeFill(fillColor);
  const stroke = context.themeStroke(strokeColor);

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x + width - ear, y);
  ctx.lineTo(x + width, y + ear);
  ctx.lineTo(x + width, y + height);
  ctx.lineTo(x, y + height);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = stroke;
  ctx.stroke();

  // The flap: same paper, shaded, with the two fold lines from the cut corner.
  ctx.beginPath();
  ctx.moveTo(x + width - ear, y);
  ctx.lineTo(x + width - ear, y + ear);
  ctx.lineTo(x + width, y + ear);
  ctx.closePath();
  ctx.fillStyle = fill;
  ctx.fill();
  // A fixed overlay keeps the fold visible in both canvas themes, where the
  // theme transform would otherwise collapse both colors into one.
  ctx.fillStyle = 'rgba(0, 0, 0, 0.16)';
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

export default defineExtension({
  id: 'postit',

  tools: [
    {
      id: 'postit',
      label: 'Post-it note',
      key: 'n',
      icon: StickyNote,
      cursor: 'crosshair',

      onPointerDown(_context, event) {
        draft = { start: event.point, current: event.point, square: event.shiftKey };
      },

      onPointerMove(context, event) {
        if (!draft) return;
        draft = { ...draft, current: event.point, square: event.shiftKey };
        context.requestRender();
      },

      onPointerUp(context, event) {
        const start = draft?.start ?? event.point;
        draft = null;
        const box = normalize(start, event.point, event.shiftKey);
        if (box.width < MIN_SIZE || box.height < MIN_SIZE) {
          context.requestRender();
          return;
        }
        const note: Rectangle = {
          id: context.newId(),
          type: 'rectangle',
          ...box,
          stroke: { color: INK, width: 2, opacity: 1 },
          fill: { color: FILL, opacity: 1 },
          meta: { extension: 'postit' },
        };
        context.upsert(note);
        context.setTool('select');
        // Drop straight into typing, like writing on a fresh sticky note.
        context.editLabel(note.id);
      },

      drawOverlay(ctx, context) {
        if (!draft) return;
        const box = normalize(draft.start, draft.current, draft.square);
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
