/**
 * Magnetic grid helpers.
 *
 * The grid is a pure client-local aid: grid lines are `GRID_SIZE` board units
 * apart, and pointer input is attracted to them within `SNAP_RADIUS` screen
 * pixels. Nothing here touches the board model or wire protocol — grid and
 * zoom are never exported.
 */

import type { Point } from './model/board';
import type { DragRect } from './canvas';

/** Grid spacing in board units. */
export const GRID_SIZE = 20;

/** Magnetic snap attraction radius in screen pixels. */
export const SNAP_RADIUS = 8;

/**
 * Grid line spacing in board units for a zoom level. Once the on-screen
 * spacing of the base grid drops below `SNAP_RADIUS` the lines get too dense,
 * so every 4th line (80 units) is used instead.
 */
export function gridStepForZoom(zoom: number): number {
  return GRID_SIZE * zoom >= SNAP_RADIUS ? GRID_SIZE : GRID_SIZE * 4;
}

/**
 * Snap a single coordinate to the nearest grid line, but only when it is
 * already within `threshold` board units. Magnetic, never hard quantisation:
 * a value far from any line is returned unchanged.
 */
export function snapValue(value: number, threshold: number): number {
  const snapped = Math.round(value / GRID_SIZE) * GRID_SIZE;
  return Math.abs(snapped - value) <= threshold ? snapped : value;
}

/** Snap a board point to the nearest grid intersection (magnetic only). */
export function snapPointToGrid(point: Point, threshold: number): Point {
  return {
    x: snapValue(point.x, threshold),
    y: snapValue(point.y, threshold),
  };
}

/**
 * Adjust a translation delta so a moved box edge lands on the grid when it is
 * already within `threshold` board units of a line. The x axis evaluates the
 * moved left/right edges and the y axis the top/bottom edges, each choosing the
 * smallest-magnitude adjustment (an edge already on a line contributes 0).
 * Ties are broken by scanning left, then right (and top, then bottom), keeping
 * the first strict minimum. Returns the (possibly unchanged) delta.
 */
export function snapBoxDelta(
  bounds: DragRect,
  dx: number,
  dy: number,
  threshold: number,
): { dx: number; dy: number } {
  const left = bounds.x + dx;
  const right = bounds.x + bounds.width + dx;
  const top = bounds.y + dy;
  const bottom = bounds.y + bounds.height + dy;
  return {
    dx: dx + nearestEdgeAdjustment([left, right], threshold),
    dy: dy + nearestEdgeAdjustment([top, bottom], threshold),
  };
}

/**
 * The snap adjustment for the edge among `edges` that is nearest a grid line,
 * scanning left-to-right and keeping the first strict minimum. Edges outside
 * the threshold are skipped; an edge already on a line yields 0.
 */
function nearestEdgeAdjustment(edges: number[], threshold: number): number {
  let best = 0;
  let bestMagnitude = Infinity;
  for (const edge of edges) {
    const snapped = Math.round(edge / GRID_SIZE) * GRID_SIZE;
    const adjustment = snapped - edge;
    const magnitude = Math.abs(adjustment);
    if (magnitude <= threshold && magnitude < bestMagnitude) {
      best = adjustment;
      bestMagnitude = magnitude;
    }
  }
  return best;
}
