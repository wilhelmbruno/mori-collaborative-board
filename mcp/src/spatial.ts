/**
 * Incremental spatial edits: "put this beside that", "align these".
 *
 * Both are expressed relative to element bounds, so an agent never has to
 * recompute coordinates it did not choose. Translation itself lives in
 * `elements.ts`; this module only answers "by how much".
 */

import * as anchors from './anchors.js';
import type { ElementRecord } from './moriClient.js';

export type Side = 'top' | 'right' | 'bottom' | 'left';
export type AlignAxis = 'left' | 'right' | 'top' | 'bottom' | 'center-x' | 'center-y';
/** Alignment along the shared axis when placing beside another element. */
export type AlignMode = 'start' | 'center' | 'end';

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Union of the elements' bounds, or null when none of them has geometry. */
export function boundsOf(elements: ElementRecord[]): Box | null {
  let box: Box | null = null;
  for (const element of elements) {
    const next = anchors.elementBounds(element);
    if (!next) continue;
    if (!box) {
      box = { ...next };
      continue;
    }
    const right = Math.max(box.x + box.width, next.x + next.width);
    const bottom = Math.max(box.y + box.height, next.y + next.height);
    box = {
      x: Math.min(box.x, next.x),
      y: Math.min(box.y, next.y),
      width: right - Math.min(box.x, next.x),
      height: bottom - Math.min(box.y, next.y),
    };
  }
  return box;
}

/** Offset that puts `moved` beside `target` on the given side. */
export function offsetBeside(
  moved: Box,
  target: Box,
  side: Side,
  gap: number,
  align: AlignMode,
): { dx: number; dy: number } {
  const share = (value: number, size: number, base: number, baseSize: number): number =>
    align === 'start'
      ? base - value
      : align === 'end'
        ? base + baseSize - (value + size)
        : base + baseSize / 2 - (value + size / 2);

  switch (side) {
    case 'right':
      return {
        dx: target.x + target.width + gap - moved.x,
        dy: share(moved.y, moved.height, target.y, target.height),
      };
    case 'left':
      return {
        dx: target.x - gap - (moved.x + moved.width),
        dy: share(moved.y, moved.height, target.y, target.height),
      };
    case 'bottom':
      return {
        dx: share(moved.x, moved.width, target.x, target.width),
        dy: target.y + target.height + gap - moved.y,
      };
    case 'top':
      return {
        dx: share(moved.x, moved.width, target.x, target.width),
        dy: target.y - gap - (moved.y + moved.height),
      };
  }
}

/** Offset that aligns `box` to `reference` on one axis. */
export function offsetAlign(box: Box, reference: Box, axis: AlignAxis): { dx: number; dy: number } {
  switch (axis) {
    case 'left':
      return { dx: reference.x - box.x, dy: 0 };
    case 'right':
      return { dx: reference.x + reference.width - (box.x + box.width), dy: 0 };
    case 'center-x':
      return { dx: reference.x + reference.width / 2 - (box.x + box.width / 2), dy: 0 };
    case 'top':
      return { dx: 0, dy: reference.y - box.y };
    case 'bottom':
      return { dx: 0, dy: reference.y + reference.height - (box.y + box.height) };
    case 'center-y':
      return { dx: 0, dy: reference.y + reference.height / 2 - (box.y + box.height / 2) };
  }
}
