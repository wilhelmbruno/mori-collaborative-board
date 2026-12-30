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
 * Adjust a translation delta so the moved box's top-left corner lands on the
 * grid when it is already within `threshold` board units of an intersection.
 * Returns the (possibly unchanged) delta.
 */
export function snapBoxDelta(
  bounds: DragRect,
  dx: number,
  dy: number,
  threshold: number,
): { dx: number; dy: number } {
  const target = snapPointToGrid({ x: bounds.x + dx, y: bounds.y + dy }, threshold);
  return { dx: target.x - bounds.x, dy: target.y - bounds.y };
}
