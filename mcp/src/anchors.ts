/**
 * Connector anchoring for the MCP adapter.
 *
 * Mirrors the client's resolution rules (see ADR-0011): a bound endpoint is
 * derived from its target — an exact normalized `anchor`, a pinned edge
 * midpoint (`side`), or the auto outline point facing the other end. The
 * adapter reflows after moving or deleting geometry, so the persisted board
 * stays truthful even when no browser is open to heal it.
 */

import type { ElementRecord } from './moriClient.js';

export type ConnectorSide = 'top' | 'right' | 'bottom' | 'left' | 'center';

interface Point {
  x: number;
  y: number;
}

interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

function clamp01(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

function number(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Shapes that rotate about their own centre; connectors carry geometry in points. */
function isRotatable(element: ElementRecord): boolean {
  return element.type === 'rectangle' || element.type === 'ellipse' || element.type === 'text';
}

function rotationRad(element: ElementRecord): number {
  return (number(element.rotation) * Math.PI) / 180;
}

function rotatePoint(point: Point, centre: Point, radians: number): Point {
  if (radians === 0) return { ...point };
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const dx = point.x - centre.x;
  const dy = point.y - centre.y;
  return {
    x: centre.x + dx * cos - dy * sin,
    y: centre.y + dx * sin + dy * cos,
  };
}

/** Approximate bounds. Text is estimated — the adapter cannot measure fonts. */
export function elementBounds(element: ElementRecord): Bounds | null {
  if (Array.isArray(element.points)) {
    const points = element.points as Point[];
    if (points.length === 0) return null;
    const xs = points.map((point) => number(point.x));
    const ys = points.map((point) => number(point.y));
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
  }
  if (element.type === 'text') {
    const size = number(element.fontSize, 20);
    const lines = String(element.text ?? '').split('\n');
    return {
      x: number(element.x),
      y: number(element.y),
      width: number(
        element.width,
        Math.max(40, Math.max(...lines.map((line) => line.length)) * size * 0.55),
      ),
      height: number(element.height, Math.max(size * 1.5, lines.length * size * 1.25)),
    };
  }
  if (element.type === 'rectangle' || element.type === 'ellipse') {
    return {
      x: number(element.x),
      y: number(element.y),
      width: number(element.width),
      height: number(element.height),
    };
  }
  return null;
}

export function centerOf(element: ElementRecord): Point | null {
  const bounds = elementBounds(element);
  if (!bounds) return null;
  return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
}

/**
 * Where a bound endpoint meets its target. `anchor` wins (normalized spot),
 * then a pinned edge midpoint, then the outline point facing `toward`
 * (pegged to the ellipse curve for ellipses).
 */
export function attachmentPoint(
  target: ElementRecord,
  toward: Point,
  side?: string,
  anchor?: Point,
): Point | null {
  const bounds = elementBounds(target);
  if (!bounds) return null;
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const centre = { x: cx, y: cy };
  const rad = isRotatable(target) ? rotationRad(target) : 0;
  // Aim in the target's own frame, then rotate the landing point back out, so a
  // bound end stays on the rotated outline.
  const aim = rad === 0 ? toward : rotatePoint(toward, centre, -rad);

  let local: Point;
  if (anchor) {
    local = {
      x: bounds.x + clamp01(number(anchor.x)) * bounds.width,
      y: bounds.y + clamp01(number(anchor.y)) * bounds.height,
    };
  } else {
    switch (side) {
      case 'top':
        local = { x: cx, y: bounds.y };
        break;
      case 'right':
        local = { x: bounds.x + bounds.width, y: cy };
        break;
      case 'bottom':
        local = { x: cx, y: bounds.y + bounds.height };
        break;
      case 'left':
        local = { x: bounds.x, y: cy };
        break;
      default: {
        const dx = aim.x - cx;
        const dy = aim.y - cy;
        if (dx === 0 && dy === 0) {
          local = { x: cx, y: cy };
        } else if (target.type === 'ellipse') {
          const rx = Math.max(bounds.width / 2, 0.01);
          const ry = Math.max(bounds.height / 2, 0.01);
          const scale = 1 / Math.hypot(dx / rx, dy / ry);
          local = { x: cx + dx * scale, y: cy + dy * scale };
        } else {
          const hw = Math.max(bounds.width / 2, 0.01);
          const hh = Math.max(bounds.height / 2, 0.01);
          const tx = dx === 0 ? Number.POSITIVE_INFINITY : hw / Math.abs(dx);
          const ty = dy === 0 ? Number.POSITIVE_INFINITY : hh / Math.abs(dy);
          const scale = Math.min(tx, ty);
          local = { x: cx + dx * scale, y: cy + dy * scale };
        }
      }
    }
  }

  return rad === 0 ? local : rotatePoint(local, centre, rad);
}

/** Attach one end of a connector to `target` (`side` pins an edge, `anchor` a spot). */
export function bindEnd(
  line: ElementRecord,
  target: ElementRecord,
  end: 'start' | 'end',
  side?: ConnectorSide,
  anchor?: { x: number; y: number },
): void {
  const points = line.points as Point[] | undefined;
  if (!points || points.length !== 2) throw new Error('line must have two points');
  const index = end === 'start' ? 0 : 1;
  const toward = points[index === 0 ? 1 : 0];
  const point = attachmentPoint(target, toward, side, anchor);
  if (!point) throw new Error(`element ${target.id} has no bounds to attach to`);
  points[index] = point;
  const binding: Record<string, unknown> = { elementId: target.id };
  if (side) binding.side = side;
  if (anchor) binding.anchor = { x: clamp01(number(anchor.x)), y: clamp01(number(anchor.y)) };
  if (end === 'start') line.startBinding = binding;
  else line.endBinding = binding;
}

/** Resolve one connector; returns the same object when nothing changed. */
function resolveConnector(
  line: ElementRecord,
  byId: Map<string, ElementRecord>,
): ElementRecord {
  if (!line.startBinding && !line.endBinding) return line;
  const points = (line.points as Point[]).map((point) => ({ ...point }));
  let changed = false;

  const resolve = (binding: Record<string, any> | undefined, index: 0 | 1) => {
    if (!binding) return undefined;
    const target = byId.get(binding.elementId);
    if (!target || target.id === line.id || target.type === 'line') return undefined;
    const toward = points[index === 0 ? 1 : 0]!;
    const point = attachmentPoint(target, toward, binding.side, binding.anchor);
    if (!point) return undefined;
    if (point.x !== points[index]!.x || point.y !== points[index]!.y) {
      points[index] = point;
      changed = true;
    }
    return binding;
  };

  const start = resolve(line.startBinding, 0);
  const end = resolve(line.endBinding, 1);
  const dropped = (start === undefined) !== (line.startBinding === undefined) ||
    (end === undefined) !== (line.endBinding === undefined);
  if (!changed && !dropped) return line;

  const next: ElementRecord = { ...line, points };
  if (start) next.startBinding = start;
  else delete next.startBinding;
  if (end) next.endBinding = end;
  else delete next.endBinding;
  return next;
}

/**
 * Recompute every attached endpoint in the board (in place) and return the
 * connectors that changed, so the caller can persist them. Endpoints whose
 * target vanished are detached.
 */
export function reflowConnectors(board: { elements: ElementRecord[] }): ElementRecord[] {
  const byId = new Map(board.elements.map((element) => [element.id, element]));
  const changed: ElementRecord[] = [];
  board.elements = board.elements.map((element) => {
    if (element.type !== 'line') return element;
    const next = resolveConnector(element, byId);
    if (next !== element) changed.push(next);
    return next;
  });
  return changed;
}
