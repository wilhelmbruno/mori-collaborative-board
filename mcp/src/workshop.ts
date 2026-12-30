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

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/**
 * Rendered axis-aligned bounds for layout. Shapes with `rotation` rotate about
 * their box centre, so take the AABB of the four rotated corners.
 */
function measureBounds(element: ElementRecord): Box | null {
  const bounds = anchors.elementBounds(element);
  if (!bounds) return null;
  const rotatable =
    element.type === 'rectangle' || element.type === 'ellipse' || element.type === 'text';
  const degrees = rotatable ? finiteNumber(element.rotation) : 0;
  if (degrees === 0) return bounds;

  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const hw = bounds.width / 2;
  const hh = bounds.height / 2;
  const corners = [
    { x: -hw, y: -hh },
    { x: hw, y: -hh },
    { x: hw, y: hh },
    { x: -hw, y: hh },
  ].map(({ x, y }) => ({
    x: cx + x * cos - y * sin,
    y: cy + x * sin + y * cos,
  }));
  const xs = corners.map((point) => point.x);
  const ys = corners.map((point) => point.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return {
    x: minX,
    y: minY,
    width: Math.max(...xs) - minX,
    height: Math.max(...ys) - minY,
  };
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

  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) {
      throw new Error(`duplicate id: ${id}`);
    }
    seen.add(id);
  }

  const columns = options.columns ?? Math.ceil(Math.sqrt(ids.length));
  if (!Number.isInteger(columns) || columns <= 0) {
    throw new Error('columns must be a positive integer');
  }
  const gapX = options.gapX ?? DEFAULT_GAP;
  const gapY = options.gapY ?? DEFAULT_GAP;
  if (!Number.isFinite(gapX) || gapX < 0) {
    throw new Error('gapX must be a non-negative finite number');
  }
  if (!Number.isFinite(gapY) || gapY < 0) {
    throw new Error('gapY must be a non-negative finite number');
  }

  const byId = new Map(boardElements.map((element) => [String(element.id), element]));
  const selected: ElementRecord[] = ids.map((id) => {
    const element = byId.get(id);
    if (!element) throw new Error(`Element not found for id: ${id}`);
    return element;
  });

  const measured = selected.map((element, index) => {
    const bounds = measureBounds(element);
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
    const current = measureBounds(clone);
    if (!current) {
      throw new Error(`Element ${ids[index]} has no measurable bounds`);
    }
    // Align the rendered (rotated) footprint's top-left to the cell.
    shapes.translate(clone, cellX - current.x, cellY - current.y);

    const finalBounds = measureBounds(clone);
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
    const bounds = measureBounds(element);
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
