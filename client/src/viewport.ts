/**
 * Client-local canvas camera.
 *
 * The camera maps board coordinates to screen coordinates as
 * `screen = board * zoom + { x, y }`, so panning is an offset and zooming is a
 * scale about a fixed board point. The board model and wire protocol stay in
 * board coordinates; the camera only affects how the client renders and
 * hit-tests.
 */

import type { Point } from './model/board';

export interface Viewport {
  /** Horizontal screen offset, in pixels. */
  x: number;
  /** Vertical screen offset, in pixels. */
  y: number;
  /** Zoom factor; `1` is 100%. */
  zoom: number;
}

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 1;

/** Clamp a raw zoom factor into the allowed range. */
export function clampZoom(zoom: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** Map a board point to screen coordinates. */
export function boardToScreen(viewport: Viewport, point: Point): Point {
  return {
    x: point.x * viewport.zoom + viewport.x,
    y: point.y * viewport.zoom + viewport.y,
  };
}

/** Map a screen point to board coordinates. */
export function screenToBoard(viewport: Viewport, point: Point): Point {
  return {
    x: (point.x - viewport.x) / viewport.zoom,
    y: (point.y - viewport.y) / viewport.zoom,
  };
}

/**
 * Return the viewport that renders at `nextZoom` (clamped) while the board
 * point currently under `screenPoint` stays fixed at that screen position.
 * This is pointer-anchored zooming: the thing you're pointing at doesn't move.
 */
export function zoomAt(viewport: Viewport, screenPoint: Point, nextZoom: number): Viewport {
  const zoom = clampZoom(nextZoom);
  const board = screenToBoard(viewport, screenPoint);
  return {
    zoom,
    x: screenPoint.x - board.x * zoom,
    y: screenPoint.y - board.y * zoom,
  };
}
