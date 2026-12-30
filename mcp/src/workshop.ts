/**
 * Pure helpers for generic workshop regions and batch arrangement.
 *
 * Regions are visual only: an ordinary rectangle plus a standalone header
 * text, grouped together with shared `meta.regionId` / `meta.regionLabel`.
 * Arrangement computes deterministic grid placement for any selected elements.
 */

import { randomUUID } from 'node:crypto';

import * as anchors from './anchors.js';
import * as shapes from './elements.js';
import type { ElementRecord } from './moriClient.js';
import type { Box } from './spatial.js';

export const REGION_META_ID = 'regionId';
export const REGION_META_LABEL = 'regionLabel';
export const DEFAULT_GAP = 20;

export interface RegionSpec {
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  strokeColor?: string;
  fillColor?: string;
}

export interface RegionResult {
  label: string;
  rectangleId: string;
  headerId: string;
  groupId: string;
  bounds: Box;
}

/** Build a grouped visual box with a standalone header text above its top-left. */
export function createRegion(spec: RegionSpec): {
  rectangle: ElementRecord;
  header: ElementRecord;
  result: RegionResult;
} {
  const groupId = randomUUID();
  const meta = {
    [REGION_META_ID]: groupId,
    [REGION_META_LABEL]: spec.label,
  };

  const rectangle = shapes.rectangle({
    x: spec.x,
    y: spec.y,
    width: spec.width,
    height: spec.height,
    strokeColor: spec.strokeColor,
    fillColor: spec.fillColor,
  });
  rectangle.groupId = groupId;
  rectangle.meta = { ...(rectangle.meta ?? {}), ...meta };

  const header = shapes.text({
    x: spec.x,
    y: spec.y - 32,
    text: spec.label,
  });
  header.groupId = groupId;
  header.meta = { ...(header.meta ?? {}), ...meta };

  const result: RegionResult = {
    label: spec.label,
    rectangleId: String(rectangle.id),
    headerId: String(header.id),
    groupId,
    bounds: { x: spec.x, y: spec.y, width: spec.width, height: spec.height },
  };
  return { rectangle, header, result };
}

export interface ArrangeOptions {
  ids: string[];
  x: number;
  y: number;
  columns?: number;
  gapX?: number;
  gapY?: number;
}

export interface ArrangeResult {
  elements: ElementRecord[];
  placed: Array<{ id: string; x: number; y: number }>;
  bounds: Box;
}

/**
 * Pack the selected elements into a uniform-cell grid anchored at `x`/`y`.
 * Input elements are not mutated; moved clones are returned in `ids` order.
 */
export function arrangeElements(
  boardElements: ElementRecord[],
  options: ArrangeOptions,
): ArrangeResult {
  const { ids, x, y } = options;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('arrangeElements requires a non-empty ids array');
  }

  const columns = options.columns ?? Math.ceil(Math.sqrt(ids.length));
  if (!Number.isInteger(columns) || columns <= 0) {
    throw new Error('columns must be a positive integer');
  }
  const gapX = options.gapX ?? DEFAULT_GAP;
  const gapY = options.gapY ?? DEFAULT_GAP;

  const byId = new Map(boardElements.map((element) => [String(element.id), element]));
  const selected: ElementRecord[] = ids.map((id) => {
    const element = byId.get(id);
    if (!element) throw new Error(`Element not found for id: ${id}`);
    return element;
  });

  const measured = selected.map((element, index) => {
    const bounds = anchors.elementBounds(element);
    if (!bounds) {
      throw new Error(`Element ${ids[index]} has no measurable bounds`);
    }
    return bounds;
  });

  const maxWidth = Math.max(...measured.map((bounds) => bounds.width));
  const maxHeight = Math.max(...measured.map((bounds) => bounds.height));
  const cellWidth = maxWidth + gapX;
  const cellHeight = maxHeight + gapY;

  const elements: ElementRecord[] = [];
  const placed: Array<{ id: string; x: number; y: number }> = [];

  selected.forEach((element, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const cellX = x + column * cellWidth;
    const cellY = y + row * cellHeight;

    const clone = structuredClone(element);
    const origin = shapes.elementOrigin(clone);
    shapes.translate(clone, cellX - origin.x, cellY - origin.y);

    const finalBounds = anchors.elementBounds(clone);
    if (!finalBounds) {
      throw new Error(`Element ${ids[index]} has no measurable bounds`);
    }
    elements.push(clone);
    placed.push({ id: ids[index]!, x: finalBounds.x, y: finalBounds.y });
  });

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const element of elements) {
    const bounds = anchors.elementBounds(element);
    if (!bounds) continue;
    minX = Math.min(minX, bounds.x);
    minY = Math.min(minY, bounds.y);
    maxX = Math.max(maxX, bounds.x + bounds.width);
    maxY = Math.max(maxY, bounds.y + bounds.height);
  }
  if (!Number.isFinite(minX)) {
    throw new Error('arrangeElements could not compute bounds');
  }

  return {
    elements,
    placed,
    bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
  };
}
