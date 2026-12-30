/** Canvas 2D renderer + pointer interaction for the board. */

import type {
  Arrowhead,
  Board,
  ConnectorBinding,
  ConnectorSide,
  Element,
  Ellipse,
  Fill,
  Line,
  Point,
  Rectangle,
  Text,
  TextStyle,
} from './model/board';
import type { Tool, BuiltInTool } from './tools';
import { isBuiltInTool } from './tools';
import type { ToolContext, ToolExtension, ToolPointerEvent } from './extensions/api';
import { getExtension, getToolExtension } from './extensions/registry';
import {
  clampZoom,
  screenToBoard,
  zoomAt,
  type Viewport,
} from './viewport';
import {
  CANVAS_BACKGROUND,
  GRID_COLOR,
  HANDLE_FILL,
  PREVIEW_STROKE,
  SELECTION_COLOR,
  SELECTION_FILL,
  TEXT_COLOR,
  transformFill,
  transformStroke,
  type CanvasTheme,
} from './theme/colors';
import {
  gridStepForZoom,
  snapBoxDelta,
  snapPointToGrid,
  snapValue,
  SNAP_RADIUS,
} from './grid';
import { DRAWING_FONT, resolveDrawingFont } from './fonts';
import {
  boardUnchanged,
  buildUndoEntry,
  snapshotBoard,
  type BoardSnapshot,
  type Patch,
  type UndoEntry,
} from './undo';

/**
 * The board is drawn on an explicit "paper" surface. Its appearance is a
 * render-time transform over the stored (light-mode) colors, so the document
 * stays canonical while dark canvas derives dark fills and light text/strokes.
 */
const HANDLE_SIZE = 8;
const HANDLE_HIT = 7;
/** Hit radius for the anchor handles shown while attaching a connector. */
const ANCHOR_HIT = 9;
const ANCHOR_RADIUS = 4;
/** How close to the target's outline a dropped endpoint must be to pin a spot. */
const EDGE_BAND = 10;
const MIN_SIZE = 4;

/** Screen-pixel padding left around the drawing when fitting it to the view. */
const FIT_PADDING = 48;

/** Embedded-label layout: wrap to the container's interior and shrink to fit. */
const LABEL_MIN_FONT = 6;
const LABEL_LINE_HEIGHT = 1.2;
const LABEL_PADDING = 6;

/**
 * Where a bound connector endpoint meets its target.
 *
 * - `anchor`: an exact spot in the target's normalized box (`0..1`);
 * - `top`/`right`/`bottom`/`left`: the midpoint of that edge (where the handle is);
 * - `center` or none: the outline point on the line between the target's center
 *   and the other end ("aim at the middle", but the endpoint stays on the shape).
 */
function attachmentPoint(
  target: Element,
  toward: Point,
  side?: ConnectorSide,
  anchor?: Point,
): Point {
  const bounds = elementBounds(target);
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const centre = { x: cx, y: cy };
  const rad = isRotatable(target) ? rotationRad(target) : 0;
  // Aim in the target's own frame, then rotate the landing point back out, so a
  // bound end stays on the rotated outline instead of the unrotated one.
  const aim = rad === 0 ? toward : rotatePoint(toward, centre, -rad);

  let local: Point;
  if (anchor) {
    local = {
      x: bounds.x + clamp01(anchor.x) * bounds.width,
      y: bounds.y + clamp01(anchor.y) * bounds.height,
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
          // Boxes (and text): stop at whichever edge the direction reaches first.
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

/** A spot on an element's outline, in normalized target coordinates. */
interface BoundaryHit {
  side: ConnectorSide;
  anchor: Point;
  /** Distance from the queried point to the outline, in board units. */
  distance: number;
}

function clamp01(value: number): number {
  return Math.min(Math.max(value, 0), 1);
}

/**
 * Project a point onto the nearest point of an element's outline. Rectangles and
 * text project to the closest edge; ellipses project along the ray from the
 * center so the stored anchor still lands on the curve.
 */
function nearestBoundary(target: Element, point: Point): BoundaryHit {
  const bounds = elementBounds(target);
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  const rad = isRotatable(target) ? rotationRad(target) : 0;
  // Work in the target's own frame; rotation is an isometry, so the returned
  // distance is still correct in board units.
  const p = rad === 0 ? point : rotatePoint(point, { x: cx, y: cy }, -rad);
  const nx = bounds.width === 0 ? 0.5 : clamp01((p.x - bounds.x) / bounds.width);
  const ny = bounds.height === 0 ? 0.5 : clamp01((p.y - bounds.y) / bounds.height);

  if (target.type === 'ellipse') {
    const rx = Math.max(bounds.width / 2, 0.01);
    const ry = Math.max(bounds.height / 2, 0.01);
    const dx = p.x - cx;
    const dy = p.y - cy;
    if (dx !== 0 || dy !== 0) {
      const scale = 1 / Math.hypot(dx / rx, dy / ry);
      const px = cx + dx * scale;
      const py = cy + dy * scale;
      const side: ConnectorSide =
        Math.abs(dx) / rx >= Math.abs(dy) / ry
          ? dx >= 0
            ? 'right'
            : 'left'
          : dy >= 0
            ? 'bottom'
            : 'top';
      return {
        side,
        anchor: {
          x: bounds.width === 0 ? 0.5 : clamp01((px - bounds.x) / bounds.width),
          y: bounds.height === 0 ? 0.5 : clamp01((py - bounds.y) / bounds.height),
        },
        distance: Math.hypot(p.x - px, p.y - py),
      };
    }
  }

  const candidates: BoundaryHit[] = [
    { side: 'top', anchor: { x: nx, y: 0 }, distance: Math.abs(p.y - bounds.y) },
    {
      side: 'bottom',
      anchor: { x: nx, y: 1 },
      distance: Math.abs(p.y - (bounds.y + bounds.height)),
    },
    { side: 'left', anchor: { x: 0, y: ny }, distance: Math.abs(p.x - bounds.x) },
    {
      side: 'right',
      anchor: { x: 1, y: ny },
      distance: Math.abs(p.x - (bounds.x + bounds.width)),
    },
  ];
  let best = candidates[0]!;
  for (const candidate of candidates) {
    if (candidate.distance < best.distance) best = candidate;
  }
  return best;
}

/** The four edge anchor handles on an element's bounds, in board coordinates. */
function anchorPositions(bounds: DragRect): { side: ConnectorSide; position: Point }[] {
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  return [
    { side: 'top', position: { x: cx, y: bounds.y } },
    { side: 'right', position: { x: bounds.x + bounds.width, y: cy } },
    { side: 'bottom', position: { x: cx, y: bounds.y + bounds.height } },
    { side: 'left', position: { x: bounds.x, y: cy } },
  ];
}

/**
 * Resolve a connector's bound endpoints against the current board. Returns the
 * same object when nothing changed; a binding whose target is gone (or is a
 * connector itself) is dropped, leaving the stored point in place.
 */
function resolveConnector(line: Line, byId: Map<string, Element>): Line {
  if (!line.startBinding && !line.endBinding) return line;

  const points: [Point, Point] = [{ ...line.points[0] }, { ...line.points[1] }];
  let changed = false;

  const resolve = (binding: ConnectorBinding | undefined, index: 0 | 1) => {
    if (!binding) return undefined;
    const target = byId.get(binding.elementId);
    if (!target || target.id === line.id || target.type === 'line') return undefined;
    const toward = points[index === 0 ? 1 : 0];
    const point = attachmentPoint(target, toward, binding.side, binding.anchor);
    if (
      Math.abs(point.x - points[index].x) > 1e-6 ||
      Math.abs(point.y - points[index].y) > 1e-6
    ) {
      points[index] = point;
      changed = true;
    }
    return binding;
  };

  // Resolve the start first so the end can aim at the updated start point.
  const start = resolve(line.startBinding, 0);
  const end = resolve(line.endBinding, 1);
  const bindingsChanged =
    (start === undefined) !== (line.startBinding === undefined) ||
    (end === undefined) !== (line.endBinding === undefined);
  if (!changed && !bindingsChanged) return line;

  const next: Line = { ...line, points };
  if (start) next.startBinding = start;
  else delete next.startBinding;
  if (end) next.endBinding = end;
  else delete next.endBinding;
  return next;
}

/** Line spacing for explicit `\n` breaks in standalone text. */
const TEXT_LINE_HEIGHT = 1.2;

/**
 * Font sizes the increase/decrease shortcuts step through. Snapping to a ladder
 * keeps sizes tidy even when the current value came from a resize or an agent.
 */
const FONT_SIZE_STEPS = [6, 8, 10, 12, 14, 16, 18, 20, 24, 28, 32, 40, 48, 64, 80, 96, 128];

/** The next (or previous) size on the ladder, clamped at both ends. */
function stepFontSize(size: number, direction: 1 | -1): number {
  if (direction > 0) {
    return FONT_SIZE_STEPS.find((step) => step > size) ?? FONT_SIZE_STEPS[FONT_SIZE_STEPS.length - 1] ?? size;
  }
  for (let index = FONT_SIZE_STEPS.length - 1; index >= 0; index -= 1) {
    const step = FONT_SIZE_STEPS[index];
    if (step !== undefined && step < size) return step;
  }
  return FONT_SIZE_STEPS[0] ?? size;
}

/** Offscreen context used for text measurement. */
let measureCtx: CanvasRenderingContext2D | null = null;
function getMeasureCtx(): CanvasRenderingContext2D | null {
  if (!measureCtx) {
    measureCtx = document.createElement('canvas').getContext('2d');
  }
  return measureCtx;
}

interface TextExtent {
  width: number;
  ascent: number;
  descent: number;
}

/** Measure a single-line text run with the same font used for rendering. */
function measureText(element: {
  text: string;
  fontSize?: number;
  fontWeight?: TextStyle['fontWeight'];
  fontFamily?: string;
}): TextExtent {
  const size = element.fontSize ?? 20;
  const ctx = getMeasureCtx();
  if (!ctx) {
    return { width: element.text.length * size * 0.6, ascent: size * 0.8, descent: size * 0.2 };
  }
  ctx.font = fontSpec(element.fontWeight, element.fontSize, element.fontFamily);
  const m = ctx.measureText(element.text);
  // Prefer the ink extent: `fontBoundingBox*` includes the font's line gap, which
  // can be nearly twice the visible height for a playful face like Comic Relief.
  // A space or empty run has no ink, so fall back to the font box to keep the
  // element selectable.
  const actualAscent = m.actualBoundingBoxAscent ?? 0;
  const actualDescent = m.actualBoundingBoxDescent ?? 0;
  const inked = actualAscent > 0 || actualDescent > 0;
  return {
    width: m.width,
    ascent: inked ? actualAscent : (m.fontBoundingBoxAscent ?? size * 0.8),
    descent: inked ? actualDescent : (m.fontBoundingBoxDescent ?? size * 0.2),
  };
}

interface LabelLayout {
  /** Font size that fits the container (capped at the preferred size). */
  size: number;
  lines: string[];
  lineHeight: number;
}

/** Measured extent of a standalone text element, including explicit newlines. */
function textMetrics(element: Text): {
  width: number;
  height: number;
  lineHeight: number;
  ascent: number;
  descent: number;
} {
  const size = element.fontSize ?? 20;
  const lineHeight = size * TEXT_LINE_HEIGHT;
  const lines = element.text.split('\n');
  let width = 0;
  let ascent = 0;
  let descent = 0;
  for (let i = 0; i < lines.length; i++) {
    const extent = measureText({ ...element, text: lines[i] ?? '' });
    width = Math.max(width, extent.width);
    // The box must contain every line's ink, not just the first line's.
    ascent = Math.max(ascent, extent.ascent);
    descent = Math.max(descent, extent.descent);
  }
  return {
    width,
    height: Math.max(0, lines.length - 1) * lineHeight + ascent + descent,
    lineHeight,
    ascent,
    descent,
  };
}

/**
 * Greedy word-wrap at `size`, preserving explicit newlines. Words wider than
 * `maxWidth` are broken by character so a single long token still fits.
 */
function wrapLabelText(
  style: { text: string; fontSize?: number; fontFamily?: string; fontWeight?: TextStyle['fontWeight'] },
  size: number,
  maxWidth: number,
): string[] {
  const width = Math.max(1, maxWidth);
  const measure = (text: string) =>
    measureText({ text, fontSize: size, fontFamily: style.fontFamily, fontWeight: style.fontWeight })
      .width;
  const lines: string[] = [];

  for (const paragraph of style.text.split('\n')) {
    if (paragraph === '') {
      lines.push('');
      continue;
    }
    let line = '';
    for (const word of paragraph.split(' ')) {
      const candidate = line === '' ? word : `${line} ${word}`;
      if (measure(candidate) <= width) {
        line = candidate;
        continue;
      }
      if (line !== '') {
        lines.push(line);
        line = '';
      }
      if (measure(word) <= width) {
        line = word;
        continue;
      }
      // Unbreakable token: split it across lines by character.
      let chunk = '';
      for (const char of word) {
        if (chunk !== '' && measure(chunk + char) > width) {
          lines.push(chunk);
          chunk = char;
        } else {
          chunk += char;
        }
      }
      line = chunk;
    }
    lines.push(line);
  }

  return lines.length > 0 ? lines : [''];
}

/** Find the largest font size (down to `LABEL_MIN_FONT`) whose wrapped text fits. */
function layoutLabel(
  style: { text: string; fontSize?: number; fontFamily?: string; fontWeight?: TextStyle['fontWeight'] },
  maxWidth: number,
  maxHeight: number,
): LabelLayout {
  const preferred = Math.max(LABEL_MIN_FONT, Math.round(style.fontSize ?? 20));
  const fits = (size: number) => {
    const lines = wrapLabelText(style, size, maxWidth);
    return lines.length * size * LABEL_LINE_HEIGHT <= maxHeight;
  };

  let lo = LABEL_MIN_FONT;
  let hi = preferred;
  let size = LABEL_MIN_FONT;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fits(mid)) {
      size = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return { size, lines: wrapLabelText(style, size, maxWidth), lineHeight: size * LABEL_LINE_HEIGHT };
}

/** The usable text area inside a bounding-box shape, in board coordinates. */
function labelInnerBox(element: Rectangle | Ellipse): DragRect {
  const b = elementBounds(element);
  // An ellipse's largest inscribed axis-aligned rectangle is scaled by 1/sqrt(2).
  const inset = element.type === 'ellipse' ? Math.SQRT1_2 : 1;
  return {
    x: b.x + (b.width * (1 - inset)) / 2 + LABEL_PADDING,
    y: b.y + (b.height * (1 - inset)) / 2 + LABEL_PADDING,
    width: Math.max(1, b.width * inset - LABEL_PADDING * 2),
    height: Math.max(1, b.height * inset - LABEL_PADDING * 2),
  };
}

export interface DragRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** An intent to create an element, produced by finishing a tool gesture. */
export type CreateIntent =
  | { kind: 'box'; shape: 'rectangle' | 'ellipse'; rect: DragRect }
  | {
      kind: 'line';
      from: Point;
      to: Point;
      arrow: boolean;
      /** Set when the end was drawn from/onto an element (auto anchoring). */
      startBinding?: ConnectorBinding;
      endBinding?: ConnectorBinding;
    }
  | { kind: 'text'; at: Point; text: string };

export interface CanvasHandlers {
  onCreate: (intent: CreateIntent) => void;
  onDelete: (ids: string[]) => void;
  /** Elements that were moved/resized and should be persisted. */
  onUpdate: (elements: Element[]) => void;
  /** Set or clear the group of the given elements. */
  onGroup: (ids: string[], groupId: string | null) => void;
  /** Move the given elements to the front or back of z-order. */
  onReorder: (ids: string[], position: 'front' | 'back') => void;
  /** Right-click (or long-press) requested a context menu for the selection. */
  onContextMenu: (request: { x: number; y: number; ids: string[] }) => void;
  /** Cmd/Ctrl+Z: revert the newest local action. */
  onUndo?: () => void;
  /** Cmd/Ctrl+Shift+Z: re-apply the newest undone action. */
  onRedo?: () => void;
  /** A local action was committed to the undo history. */
  onLocalCommit?: () => void;
  /**
   * No gesture or inline editor owns the board right now. Fired after pointer
   * gestures, inline edits (including cancelled ones) and tool changes, so the
   * host can apply work it deferred while the board was mid-action.
   */
  onSettled?: () => void;
  /** Pointer moved over the board, in board coordinates (ephemeral presence). */
  onCursorMove?: (point: Point) => void;
  /** The canvas requests a different active tool (e.g. back to select after drawing). */
  onToolChange?: (tool: Tool) => void;
  /** The canvas camera (pan offset + zoom) changed. */
  onViewportChange?: (viewport: Viewport) => void;
}

type Mode = 'idle' | 'draw' | 'move' | 'marquee' | 'resize' | 'rotate' | 'pan' | 'custom';
type Handle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

interface HandleSpec {
  id: string;
  position: Point;
  cursor: string;
}

const HANDLE_CURSORS: Record<Handle, string> = {
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize',
};

function normalize(a: Point, b: Point): DragRect {
  return {
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x),
    height: Math.abs(a.y - b.y),
  };
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

/**
 * Snap a drag delta to the nearest 45° direction (0°, 45°, 90°, …) and keep the
 * distance travelled along it. Shift-drag: axis-aligned moves stay on the axis,
 * and a rough diagonal becomes an exact one.
 */
function constrainToDirections(dx: number, dy: number): { dx: number; dy: number } {
  if (dx === 0 && dy === 0) return { dx: 0, dy: 0 };
  const step = Math.PI / 4;
  const index = ((Math.round(Math.atan2(dy, dx) / step) % 8) + 8) % 8;
  const diagonal = Math.SQRT1_2;
  const directions: Array<[number, number]> = [
    [1, 0],
    [diagonal, diagonal],
    [0, 1],
    [-diagonal, diagonal],
    [-1, 0],
    [-diagonal, -diagonal],
    [0, -1],
    [diagonal, -diagonal],
  ];
  const [ux, uy] = directions[index]!;
  const length = dx * ux + dy * uy;
  return { dx: length * ux, dy: length * uy };
}

function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return distance(p, a);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return distance(p, { x: a.x + t * dx, y: a.y + t * dy });
}

function bbox(points: Point[]): DragRect {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  }
  if (!Number.isFinite(minX)) return { x: 0, y: 0, width: 0, height: 0 };
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

/** Bounding box of any element. */
function elementBounds(element: Element): DragRect {
  switch (element.type) {
    case 'rectangle':
    case 'ellipse':
      return {
        x: Math.min(element.x, element.x + element.width),
        y: Math.min(element.y, element.y + element.height),
        width: Math.abs(element.width),
        height: Math.abs(element.height),
      };
    case 'line':
      return bbox(element.points);
    case 'text': {
      const extent = textMetrics(element);
      // `y` is the layout origin; the first baseline sits below it. Bounds start
      // at the first glyph's ink, so the selection frame hugs the visible text.
      const baseline = element.baseline ?? element.fontSize ?? 20;
      return {
        x: element.x,
        y: element.y + baseline - extent.ascent,
        width: element.width ?? extent.width,
        height: extent.height,
      };
    }
    case 'freehand':
      return bbox(element.points);
  }
}

/** True for the elements that rotate about their own centre. Connectors are
 * defined by their points, so they follow a rotated target rather than rotate. */
function isRotatable(element: Element): boolean {
  return element.type === 'rectangle' || element.type === 'ellipse' || element.type === 'text';
}

/** An element's rotation in radians (the model stores degrees, clockwise). */
function rotationRad(element: Element): number {
  return ((element.rotation ?? 0) * Math.PI) / 180;
}

/** Rotate `point` around `centre` by `radians` (clockwise in screen space). */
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

/** The centre an element rotates about (its own, unrotated, bounds centre). */
function elementCentre(element: Element): Point {
  const b = elementBounds(element);
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/** Normalise degrees into `[0, 360)`. */
function normaliseDegrees(degrees: number): number {
  return ((degrees % 360) + 360) % 360;
}

/**
 * Axis-aligned bounds of an element as it appears on the board, i.e. the box
 * around its rotated outline. `elementBounds` stays local so rendering, labels
 * and resizing keep working in the element's own frame.
 */
function worldBounds(element: Element): DragRect {
  const local = elementBounds(element);
  const rad = isRotatable(element) ? rotationRad(element) : 0;
  if (rad === 0) return local;
  const centre = elementCentre(element);
  return bbox(
    [
      { x: local.x, y: local.y },
      { x: local.x + local.width, y: local.y },
      { x: local.x + local.width, y: local.y + local.height },
      { x: local.x, y: local.y + local.height },
    ].map((corner) => rotatePoint(corner, centre, rad)),
  );
}

/** Union bounding box of several elements. */
function unionBounds(elements: Element[]): DragRect | null {
  if (elements.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const element of elements) {
    const b = worldBounds(element);
    minX = Math.min(minX, b.x);
    minY = Math.min(minY, b.y);
    maxX = Math.max(maxX, b.x + b.width);
    maxY = Math.max(maxY, b.y + b.height);
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function intersects(rect: DragRect, element: Element): boolean {
  const b = worldBounds(element);
  return (
    b.x < rect.x + rect.width &&
    b.x + b.width > rect.x &&
    b.y < rect.y + rect.height &&
    b.y + b.height > rect.y
  );
}

/** Rotate an element rigidly about `pivot` by `radians` (clockwise screen). */
function rotateElementAbout(element: Element, pivot: Point, radians: number): Element {
  switch (element.type) {
    case 'rectangle':
    case 'ellipse':
    case 'text': {
      const centre = elementCentre(element);
      const moved = rotatePoint(centre, pivot, radians);
      return {
        ...element,
        x: element.x + (moved.x - centre.x),
        y: element.y + (moved.y - centre.y),
        rotation: normaliseDegrees((element.rotation ?? 0) + (radians * 180) / Math.PI),
      };
    }
    case 'line': {
      const [a, b] = element.points;
      return {
        ...element,
        points: [rotatePoint(a, pivot, radians), rotatePoint(b, pivot, radians)],
      };
    }
    case 'freehand':
      return {
        ...element,
        points: element.points.map((point) => rotatePoint(point, pivot, radians)),
      };
  }
}

/** Translate an element by (dx, dy), returning a new element. */
function translateElement(element: Element, dx: number, dy: number): Element {
  switch (element.type) {
    case 'rectangle':
    case 'ellipse':
      return { ...element, x: element.x + dx, y: element.y + dy };
    case 'line': {
      const [a, b] = element.points;
      const points: [Point, Point] = [
        { x: a.x + dx, y: a.y + dy },
        { x: b.x + dx, y: b.y + dy },
      ];
      return { ...element, points };
    }
    case 'text':
      return { ...element, x: element.x + dx, y: element.y + dy };
    case 'freehand':
      return { ...element, points: element.points.map((p) => ({ x: p.x + dx, y: p.y + dy })) };
  }
}

/**
 * Scale an element from bounding box `from` into `to`. Used by both single and
 * multi-selection resize (non-uniform scale handled per axis).
 */
function scaleElement(element: Element, from: DragRect, to: DragRect): Element {
  const sx = from.width === 0 ? 1 : to.width / from.width;
  const sy = from.height === 0 ? 1 : to.height / from.height;
  const mx = (x: number) => to.x + (x - from.x) * sx;
  const my = (y: number) => to.y + (y - from.y) * sy;

  switch (element.type) {
    case 'rectangle':
    case 'ellipse':
      return {
        ...element,
        x: mx(element.x),
        y: my(element.y),
        width: element.width * sx,
        height: element.height * sy,
      };
    case 'line': {
      const [a, b] = element.points;
      const points: [Point, Point] = [
        { x: mx(a.x), y: my(a.y) },
        { x: mx(b.x), y: my(b.y) },
      ];
      return { ...element, points };
    }
    case 'text': {
      const size = element.fontSize ?? 20;
      const extent = textMetrics(element);
      const baseWidth = element.width ?? extent.width;
      const baseHeight = element.height ?? extent.height;
      return {
        ...element,
        x: mx(element.x),
        y: my(element.y),
        fontSize: size * sy,
        width: baseWidth * sx,
        height: baseHeight * sy,
      };
    }
    case 'freehand':
      return { ...element, points: element.points.map((p) => ({ x: mx(p.x), y: my(p.y) })) };
  }
}

/** Return a copy of `element` with the given stroke color. */
function withStroke(element: Element, color: string): Element {
  const stroke = {
    color,
    width: element.stroke?.width ?? 2,
    opacity: element.stroke?.opacity ?? 1,
  };
  switch (element.type) {
    case 'rectangle':
      return { ...element, stroke };
    case 'ellipse':
      return { ...element, stroke };
    case 'line':
      return { ...element, stroke };
    case 'text':
      return { ...element, stroke };
    case 'freehand':
      return { ...element, stroke };
  }
}

/** Return a copy of `element` with the given fill color, or null if it can't fill. */
function withFill(element: Element, color: string): Element | null {
  const fill = { color, opacity: element.fill?.opacity ?? 1 };
  switch (element.type) {
    case 'rectangle':
      return { ...element, fill };
    case 'ellipse':
      return { ...element, fill };
    default:
      return null;
  }
}

/** Handle positions (edge midpoints and corners) for a bounding box. */
function handlePositions(b: DragRect): [Handle, Point][] {
  const cx = b.x + b.width / 2;
  const cy = b.y + b.height / 2;
  const r = b.x + b.width;
  const bot = b.y + b.height;
  return [
    ['nw', { x: b.x, y: b.y }],
    ['n', { x: cx, y: b.y }],
    ['ne', { x: r, y: b.y }],
    ['e', { x: r, y: cy }],
    ['se', { x: r, y: bot }],
    ['s', { x: cx, y: bot }],
    ['sw', { x: b.x, y: bot }],
    ['w', { x: b.x, y: cy }],
  ];
}

/** Compute a new bounding box when dragging `handle` of `origin` by (dx, dy). */
function resizeBounds(origin: DragRect, handle: Handle, dx: number, dy: number): DragRect {
  let x = origin.x;
  let y = origin.y;
  let width = origin.width;
  let height = origin.height;

  if (handle.includes('w')) {
    x += dx;
    width -= dx;
  }
  if (handle.includes('e')) width += dx;
  if (handle.includes('n')) {
    y += dy;
    height -= dy;
  }
  if (handle.includes('s')) height += dy;

  if (width < 0) {
    x += width;
    width = -width;
  }
  if (height < 0) {
    y += height;
    height = -height;
  }

  return {
    x,
    y,
    width: Math.max(MIN_SIZE, width),
    height: Math.max(MIN_SIZE, height),
  };
}

/**
 * Compute Shift-constrained resize bounds: lock the origin's aspect ratio.
 * Corners scale from the opposite corner; edges scale the perpendicular axis
 * about the center so the un-dragged edge stays put.
 */
function constrainResize(origin: DragRect, handle: Handle, point: Point): DragRect {
  const ratio = origin.height > 0 ? origin.width / origin.height : 1;
  const ratioSafe = ratio > 0.0001 ? ratio : 1;
  const horizontal = handle.includes('e') || handle.includes('w');
  const vertical = handle.includes('n') || handle.includes('s');

  let x: number;
  let y: number;
  let width: number;
  let height: number;

  if (horizontal && vertical) {
    const anchorX = handle.includes('w') ? origin.x + origin.width : origin.x;
    const anchorY = handle.includes('n') ? origin.y + origin.height : origin.y;
    width = Math.abs(point.x - anchorX);
    height = Math.abs(point.y - anchorY);
    if (width / Math.max(height, 0.0001) > ratioSafe) height = width / ratioSafe;
    else width = height * ratioSafe;
    x = handle.includes('w') ? anchorX - width : anchorX;
    y = handle.includes('n') ? anchorY - height : anchorY;
  } else if (horizontal) {
    const anchorX = handle.includes('w') ? origin.x + origin.width : origin.x;
    width = Math.abs(point.x - anchorX);
    height = width / ratioSafe;
    x = handle.includes('w') ? anchorX - width : anchorX;
    y = origin.y + origin.height / 2 - height / 2;
  } else {
    const anchorY = handle.includes('n') ? origin.y + origin.height : origin.y;
    height = Math.abs(point.y - anchorY);
    width = height * ratioSafe;
    y = handle.includes('n') ? anchorY - height : anchorY;
    x = origin.x + origin.width / 2 - width / 2;
  }

  return {
    x,
    y,
    width: Math.max(MIN_SIZE, width),
    height: Math.max(MIN_SIZE, height),
  };
}

/** Draw an arrowhead at `to`, pointing away from `from`. */
function drawArrowhead(
  ctx: CanvasRenderingContext2D,
  from: Point,
  to: Point,
  style: Arrowhead,
  color: string,
  size: number,
): void {
  if (style === 'none') return;
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const a1 = angle + Math.PI * 0.85;
  const a2 = angle - Math.PI * 0.85;
  const p1 = { x: to.x + Math.cos(a1) * size, y: to.y + Math.sin(a1) * size };
  const p2 = { x: to.x + Math.cos(a2) * size, y: to.y + Math.sin(a2) * size };

  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.5;
  if (style === 'open') {
    ctx.beginPath();
    ctx.moveTo(p1.x, p1.y);
    ctx.lineTo(to.x, to.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.stroke();
  } else if (style === 'circle') {
    ctx.beginPath();
    ctx.arc(to.x, to.y, size * 0.5, 0, Math.PI * 2);
    ctx.fill();
  } else if (style === 'diamond') {
    const back = { x: to.x + Math.cos(angle) * size, y: to.y + Math.sin(angle) * size };
    const perp = angle + Math.PI / 2;
    ctx.beginPath();
    ctx.moveTo(to.x, to.y);
    ctx.lineTo(back.x + Math.cos(perp) * size * 0.5, back.y + Math.sin(perp) * size * 0.5);
    ctx.lineTo(back.x, back.y);
    ctx.lineTo(back.x - Math.cos(perp) * size * 0.5, back.y - Math.sin(perp) * size * 0.5);
    ctx.closePath();
    ctx.fill();
  } else {
    // solid
    ctx.beginPath();
    ctx.moveTo(to.x, to.y);
    ctx.lineTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

function emptyBoard(): Board {
  return {
    $schema: '/schemas/board-v1.json',
    type: 'mori.board',
    version: 1,
    id: '',
    title: '',
    createdAt: '',
    updatedAt: '',
    elements: [],
  };
}

const CURSORS: Record<BuiltInTool, string> = {
  select: 'default',
  hand: 'grab',
  rectangle: 'crosshair',
  ellipse: 'crosshair',
  line: 'crosshair',
  arrow: 'crosshair',
  text: 'text',
  eraser: 'not-allowed',
};

/** Circular-arrow cursor shown while Q (rotation) is active. */
const ROTATE_CURSOR_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="21" height="21" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" stroke="#fff" stroke-width="5"/>' +
  '<path d="M21 3v5h-5" stroke="#fff" stroke-width="5"/>' +
  '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" stroke="#111" stroke-width="2.5"/>' +
  '<path d="M21 3v5h-5" stroke="#111" stroke-width="2.5"/>' +
  '</svg>';
const ROTATE_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(ROTATE_CURSOR_SVG)}") 9 9, grab`;

export class BoardCanvas {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private board: Board = emptyBoard();
  private tool: Tool = 'rectangle';
  private mode: Mode = 'idle';
  /** Screen-space camera: `screen = board * zoom + {x, y}`. */
  private viewport: Viewport = { x: 0, y: 0, zoom: 1 };
  private panStart: Point | null = null;
  private panOrigin: Point = { x: 0, y: 0 };
  /** Non-null when the active tool is supplied by an extension. */
  private customTool: ToolExtension | null = null;
  private canvasTheme: CanvasTheme = 'light';
  /** Whether the magnetic grid lines are drawn (per-user, persisted). */
  private gridEnabled = false;
  private start: Point | null = null;
  private current: Point | null = null;
  private additive = false;
  private selected = new Set<string>();
  /** Active drag set snapshots (the original selection, or the live copy). */
  private dragOrigin = new Map<string, Element>();
  /** Gesture-start snapshots of the original selection (never the live copy). */
  private dragBase = new Map<string, Element>();
  /** Ids of the live duplicate copy created while Option/Alt is held. */
  private dragCloneIds: string[] = [];
  /** Shift is held during the current move/rotate gesture (applied live). */
  private dragShift = false;
  /** Shift is held during the current draw gesture (applied live). */
  private drawShift = false;
  /** Option/Alt is held before any movement: duplicate on the first real move. */
  private pendingDuplicate = false;
  /** Ids a Shift-click would toggle off; applied on release only if it was a click. */
  private pendingShiftDeselect: string[] | null = null;
  /** The delta the current move actually applied, after Shift constraints. */
  private appliedDelta = { x: 0, y: 0 };
  private clipboard: Element[] = [];
  private pasteCount = 0;
  private inlineEditor: HTMLTextAreaElement | null = null;
  /** The element whose text/label is currently hidden while editing inline. */
  private editing: { id: string; label: boolean } | null = null;
  /** Reverse/forward patches for local actions, oldest first. Unbounded. */
  private history: UndoEntry[] = [];
  /** How many entries in `history` are currently applied (the redo cursor). */
  private historyPosition = 0;
  /** Board before the action in progress, if one has been checkpointed. */
  private pendingCheckpoint: BoardSnapshot | null = null;
  /** Element whose anchor handles are shown during an attaching gesture. */
  private anchorTargetId: string | null = null;
  /** Where the dragged endpoint would land on that element (preview ring). */
  private anchorPreview: Point | null = null;

  private resizeKind: 'box' | 'line' | null = null;
  private resizeHandle: Handle | null = null;
  private resizeOrigin: DragRect | null = null;
  private resizeLineId: string | null = null;
  private resizeLineIndex: 0 | 1 | null = null;

  /** `Q` is held: dragging rotates the selection instead of moving it. */
  private qHeld = false;
  /** Alt/Option is held: dragging duplicates the selection. */
  private altHeld = false;
  /** Last pointer position over the canvas, used to refresh the cursor on key changes. */
  private hoverPoint: Point | null = null;
  /** The point the rotate gesture measures angles about (selection centre). */
  private rotateCentre: Point | null = null;
  /** Pointer angle at gesture start; `null` until the pointer leaves the centre. */
  private rotateStartAngle: number | null = null;
  /** Rotation of the clicked anchor element at gesture start (degrees). */
  private rotateAnchorStart = 0;
  /** Snapshots of unselected connectors attached to rotated targets at gesture start. */
  private rotateConnectorOrigins = new Map<string, Line>();
  /** Whether the current rotate gesture changed anything worth persisting. */
  private rotateChanged = false;

  /** Active touch points (identifier → screen point relative to the canvas). */
  private activeTouches = new Map<number, Point>();
  /** Two-finger pinch start state; non-null while a pinch is in progress. */
  private pinchStart: {
    startZoom: number;
    startDistance: number;
    startBoard: Point;
  } | null = null;
  /** Safari trackpad gesture start state; non-null while a gesture is active. */
  private safariGesture: { startZoom: number; startScale: number } | null = null;

  constructor(private readonly handlers: CanvasHandlers) {
    this.canvas = document.createElement('canvas');
    this.canvas.style.cssText = 'display:block;width:100vw;height:100vh';
    document.body.appendChild(this.canvas);

    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    this.ctx = ctx;

    // Per-user grid preference is restored before React mounts so the grid
    // layer is drawn on the first paint after a reload.
    try {
      this.gridEnabled = window.localStorage.getItem('mori.grid') === '1';
    } catch {
      this.gridEnabled = false;
    }

    this.setTool('rectangle');
    this.resize();
    window.addEventListener('resize', () => this.resize());
    this.canvas.addEventListener('mousedown', this.onDown);
    this.canvas.addEventListener('mouseleave', this.onLeave);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    window.addEventListener('mousemove', this.onMove);
    window.addEventListener('mouseup', this.onUp);
    window.addEventListener('keydown', this.onKey);
    window.addEventListener('keyup', this.onKeyUp);
    // A lost keyup (window blur, app switch) must not leave Q "stuck" on.
    window.addEventListener('blur', this.onBlur);
    this.canvas.addEventListener('contextmenu', this.onContextMenu);
    this.canvas.addEventListener('dblclick', this.onDoubleClick);
    // Tablet two-finger pinch: prevent the browser from panning/zooming the page.
    this.canvas.style.touchAction = 'none';
    this.canvas.addEventListener('touchstart', this.onTouchStart, { passive: false });
    this.canvas.addEventListener('touchmove', this.onTouchMove, { passive: false });
    this.canvas.addEventListener('touchend', this.onTouchEnd, { passive: false });
    this.canvas.addEventListener('touchcancel', this.onTouchCancel, { passive: false });
    // Mac Safari trackpad pinch (delivered as `gesture*` events, not ctrl-wheel).
    this.canvas.addEventListener('gesturestart', this.onGestureStart as EventListener, {
      passive: false,
    });
    this.canvas.addEventListener('gesturechange', this.onGestureChange as EventListener, {
      passive: false,
    });
    this.canvas.addEventListener('gestureend', this.onGestureEnd as EventListener, {
      passive: false,
    });
  }

  setTool(tool: Tool): void {
    this.tool = tool;
    this.customTool = isBuiltInTool(tool) ? null : getToolExtension(tool) ?? null;
    this.anchorTargetId = null;
    this.anchorPreview = null;
    // Keep the selection when returning to Select, but always end a pan or
    // custom-tool gesture.
    if (tool !== 'select' || this.mode === 'pan' || this.mode === 'custom') {
      this.mode = 'idle';
      this.start = null;
      this.current = null;
      this.panStart = null;
      // The gesture was abandoned rather than committed: its checkpoint no
      // longer describes this board, so drop it instead of letting it swallow
      // whatever happens next.
      this.pendingCheckpoint = null;
      this.pendingDuplicate = false;
      this.dragBase.clear();
      this.dragCloneIds = [];
      this.dragShift = false;
      this.pendingShiftDeselect = null;
      this.appliedDelta = { x: 0, y: 0 };
    }
    this.refreshCursor();
    this.render();
    this.settle();
  }

  /**
   * True while the board is mid-action: a pointer gesture that mutates geometry,
   * or an open inline editor. Panning does not count — it never touches elements.
   */
  isBusy(): boolean {
    return (
      (this.mode !== 'idle' && this.mode !== 'pan') ||
      this.inlineEditor !== null ||
      this.editing !== null
    );
  }

  /** Tell the host the board is no longer mid-action (see `isBusy`). */
  private settle(): void {
    this.handlers.onSettled?.();
  }

  /** CSS cursor for a tool id, including extension tools. */
  private cursorFor(tool: Tool): string {
    if (this.customTool) return this.customTool.cursor ?? 'crosshair';
    return isBuiltInTool(tool) ? CURSORS[tool] : 'default';
  }

  /**
   * Fit the whole drawing into the viewport, padded by `FIT_PADDING` screen
   * pixels on every side. The zoom is capped at 100% (small drawings stay at
   * their real size) and clamped to `MIN_ZOOM`; an empty board resets the
   * camera to `{0, 0, 1}`. The fitted content is centred.
   */
  fitToContent(): void {
    // Cancel any in-flight gesture so stale pan/draw state cannot undo this.
    this.mode = 'idle';
    this.start = null;
    this.current = null;
    this.panStart = null;
    this.refreshCursor();

    const bounds = unionBounds(this.board.elements);
    if (!bounds) {
      this.setViewport({ x: 0, y: 0, zoom: 1 });
      return;
    }

    const availableW = Math.max(1, this.canvas.width - FIT_PADDING * 2);
    const availableH = Math.max(1, this.canvas.height - FIT_PADDING * 2);
    const scaleX = bounds.width > 0 ? availableW / bounds.width : 1;
    const scaleY = bounds.height > 0 ? availableH / bounds.height : 1;
    // Cap at 100% (never zoom in to fit) and clamp the lower bound to MIN_ZOOM.
    const zoom = clampZoom(Math.min(scaleX, scaleY, 1));
    const centreX = bounds.x + bounds.width / 2;
    const centreY = bounds.y + bounds.height / 2;
    this.setViewport({
      zoom,
      x: this.canvas.width / 2 - centreX * zoom,
      y: this.canvas.height / 2 - centreY * zoom,
    });
  }

  /** Bounds of all elements, or null for an empty board (used by exports). */
  getContentBounds(): DragRect | null {
    return unionBounds(this.board.elements);
  }

  /** The current camera (pan offset + zoom). */
  getViewport(): Viewport {
    return { ...this.viewport };
  }

  /** Replace the camera, emit `onViewportChange`, and re-render. */
  setViewport(viewport: Viewport): void {
    this.viewport = { x: viewport.x, y: viewport.y, zoom: clampZoom(viewport.zoom) };
    this.handlers.onViewportChange?.(this.viewport);
    this.render();
  }

  /**
   * Zoom by `factor` (a multiplier on the current zoom), anchored at a screen
   * point (defaulting to the canvas centre) so the board point under it stays
   * put. Emits `onViewportChange` and re-renders.
   */
  zoomBy(factor: number, screenAnchor?: Point): void {
    const anchor = screenAnchor ?? {
      x: this.canvas.width / 2,
      y: this.canvas.height / 2,
    };
    this.setViewport(zoomAt(this.viewport, anchor, this.viewport.zoom * factor));
  }

  /**
   * Return to 100% zoom, keeping the board point under the viewport centre
   * fixed (zoom out/in around the middle of the screen).
   */
  resetZoom(): void {
    this.setViewport(
      zoomAt(this.viewport, { x: this.canvas.width / 2, y: this.canvas.height / 2 }, 1),
    );
  }

  /**
   * Render the board into another 2D context without selection UI or previews.
   * Used by PNG export; the caller owns the context and background.
   */
  renderToContext(
    ctx: CanvasRenderingContext2D,
    options: { scale: number; offset: Point },
  ): void {
    const previousCtx = this.ctx;
    const previousEditing = this.editing;
    this.ctx = ctx;
    this.editing = null;
    ctx.save();
    ctx.scale(options.scale, options.scale);
    ctx.translate(options.offset.x, options.offset.y);
    try {
      for (const element of this.board.elements) this.draw(element);
    } finally {
      ctx.restore();
      this.ctx = previousCtx;
      this.editing = previousEditing;
    }
  }

  setCanvasTheme(theme: CanvasTheme): void {
    this.canvas.dataset.canvasTheme = theme;
    if (theme === this.canvasTheme) return;
    this.canvasTheme = theme;
    this.render();
  }

  getCanvasTheme(): CanvasTheme {
    return this.canvasTheme;
  }

  /** Turn the magnetic grid layer on or off and re-render. */
  setGridEnabled(enabled: boolean): void {
    if (enabled === this.gridEnabled) return;
    this.gridEnabled = enabled;
    this.render();
  }

  isGridEnabled(): boolean {
    return this.gridEnabled;
  }

  getBackgroundColor(): string {
    return CANVAS_BACKGROUND[this.canvasTheme];
  }

  setBoard(board: Board): void {
    this.board = board;
    // A fresh authoritative snapshot: older patches may no longer fit.
    this.history = [];
    this.historyPosition = 0;
    this.pendingCheckpoint = null;
    const ids = new Set(board.elements.map((e) => e.id));
    for (const id of this.selected) if (!ids.has(id)) this.selected.delete(id);
    // Resolve attachments against the snapshot we just received.
    this.reflowConnectors();
    this.render();
  }

  /** The current board snapshot (for export). */
  getBoard(): Board {
    return this.board;
  }

  upsert(element: Element): void {
    const idx = this.board.elements.findIndex((e) => e.id === element.id);
    if (idx >= 0) this.board.elements[idx] = element;
    else this.board.elements.push(element);
    this.render();
  }

  /**
   * Capture the board before a local action so the action can be undone. Pair
   * every checkpoint with `commitCheckpoint`; a no-op action records nothing.
   */
  checkpoint(): void {
    if (this.pendingCheckpoint) return;
    this.pendingCheckpoint = snapshotBoard(this.board);
  }

  /** Finish a checkpointed action, keeping its patches if it changed anything. */
  commitCheckpoint(): void {
    const before = this.pendingCheckpoint;
    this.pendingCheckpoint = null;
    if (!before) return;
    if (!boardUnchanged(before, this.board)) {
      const entry = buildUndoEntry(before, this.board);
      if (entry) {
        // A new action after an undo discards the redo branch.
        this.history.length = this.historyPosition;
        this.history.push(entry);
        this.historyPosition = this.history.length;
        this.handlers.onLocalCommit?.();
      }
    }
    this.settle();
  }

  /** Move the cursor back one step and return its undo patch. */
  takeUndo(): UndoEntry | null {
    this.pendingCheckpoint = null;
    if (this.historyPosition === 0) return null;
    this.historyPosition -= 1;
    return this.history[this.historyPosition] ?? null;
  }

  /** Move the cursor forward one step and return its redo patch. */
  takeRedo(): UndoEntry | null {
    this.pendingCheckpoint = null;
    if (this.historyPosition >= this.history.length) return null;
    const entry = this.history[this.historyPosition] ?? null;
    this.historyPosition += 1;
    return entry;
  }

  /** Apply a patch locally (`order` is the one returned by `planPatch`). */
  applyPatch(patch: Patch, order: string[] | null): void {
    if (patch.remove.length > 0) {
      const remove = new Set(patch.remove);
      this.board.elements = this.board.elements.filter((e) => !remove.has(e.id));
    }
    for (const element of patch.restore) {
      const index = this.board.elements.findIndex((e) => e.id === element.id);
      if (index >= 0) this.board.elements[index] = element;
      else this.board.elements.push(element);
    }
    if (order) this.setOrder(order);
    this.syncGroups();
    const ids = new Set(this.board.elements.map((e) => e.id));
    for (const id of this.selected) if (!ids.has(id)) this.selected.delete(id);
    this.render();
  }

  /**
   * Order the listed elements as given, leaving each in one of the slots the
   * listed elements already occupy. Unlisted (e.g. newly added) elements keep
   * their position and relative order.
   */
  setOrder(ids: string[]): void {
    const rank = new Map(ids.map((id, index) => [id, index]));
    const listed = this.board.elements
      .filter((element) => rank.has(element.id))
      .sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
    let next = 0;
    for (let index = 0; index < this.board.elements.length; index += 1) {
      const element = this.board.elements[index];
      if (element && rank.has(element.id)) {
        this.board.elements[index] = listed[next] ?? element;
        next += 1;
      }
    }
    this.render();
  }

  /** Keep group definitions in step with the elements that use them. */
  private syncGroups(): void {
    const used = new Set(
      this.board.elements.map((e) => e.groupId).filter((g): g is string => !!g),
    );
    const groups = (this.board.groups ?? []).filter((group) => used.has(group.id));
    for (const id of used) {
      if (!groups.some((group) => group.id === id)) groups.push({ id });
    }
    this.board.groups = groups;
  }

  remove(id: string): void {
    this.board.elements = this.board.elements.filter((e) => e.id !== id);
    this.selected.delete(id);
    this.render();
  }

  /** Set (or clear) the group id of the given elements. */
  setGroup(ids: string[], groupId: string | null): void {
    const idSet = new Set(ids);
    for (let index = 0; index < this.board.elements.length; index += 1) {
      const element = this.board.elements[index];
      if (!element || !idSet.has(element.id)) continue;
      // Replace rather than mutate so undo snapshots keep their value.
      const next = { ...element };
      if (groupId) next.groupId = groupId;
      else delete next.groupId;
      this.board.elements[index] = next;
    }
    if (!this.board.groups) this.board.groups = [];
    this.syncGroups();
    this.render();
  }

  /** Move the given elements to the front (end) or back (start) of z-order. */
  reorder(ids: string[], position: 'front' | 'back'): void {
    const idSet = new Set(ids);
    const chosen: Element[] = [];
    const rest: Element[] = [];
    for (const element of this.board.elements) {
      if (idSet.has(element.id)) chosen.push(element);
      else rest.push(element);
    }
    this.board.elements = position === 'front' ? [...rest, ...chosen] : [...chosen, ...rest];
    this.render();
  }

  /**
   * Recompute attached connector endpoints from their targets and return the
   * connectors that changed. A bound end whose target is gone (or is itself a
   * connector) is detached, leaving its stored point where it was.
   */
  reflowConnectors(): Element[] {
    const byId = new Map(this.board.elements.map((element) => [element.id, element]));
    const changedById = new Map<string, Element>();
    // Auto-anchored connectors aim at the other endpoint, so when both ends
    // move together the pair settles over a few passes (with a tolerance in
    // resolveConnector so an already-settled pair reports no change).
    for (let pass = 0; pass < 50; pass += 1) {
      let changed = false;
      for (let index = 0; index < this.board.elements.length; index += 1) {
        const element = this.board.elements[index];
        if (!element || element.type !== 'line') continue;
        const next = resolveConnector(element, byId);
        if (next !== element) {
          this.board.elements[index] = next;
          byId.set(next.id, next);
          changedById.set(next.id, next);
          changed = true;
        }
      }
      if (!changed) break;
    }
    const changed = [...changedById.values()];
    if (changed.length > 0) this.render();
    return changed;
  }

  /** Connectors with an endpoint attached to one of these elements. */
  private connectorsAttachedTo(ids: Iterable<string>): Element[] {
    const idSet = new Set(ids);
    return this.board.elements.filter((element) => {
      if (element.type !== 'line') return false;
      return (
        (element.startBinding !== undefined && idSet.has(element.startBinding.elementId)) ||
        (element.endBinding !== undefined && idSet.has(element.endBinding.elementId))
      );
    });
  }

  /** The given elements plus any connectors attached to them, without duplicates. */
  private withAttached(elements: Element[]): Element[] {
    const ids = new Set(elements.map((element) => element.id));
    const attached = this.connectorsAttachedTo(ids).filter((element) => !ids.has(element.id));
    return attached.length > 0 ? [...elements, ...attached] : elements;
  }

  /** Topmost element an endpoint can attach to (everything except a connector). */
  private hitAttachable(point: Point): Element | null {
    for (let index = this.board.elements.length - 1; index >= 0; index -= 1) {
      const element = this.board.elements[index];
      if (!element || element.type === 'line') continue;
      if (hitElement(element, point)) return element;
    }
    return null;
  }

  /** Which anchor handle (if any) a board point is over on the given element. */
  private anchorSideAt(target: Element, point: Point): ConnectorSide | undefined {
    const bounds = elementBounds(target);
    const rad = isRotatable(target) ? rotationRad(target) : 0;
    const centre = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    const hit = ANCHOR_HIT / this.viewport.zoom;
    for (const anchor of anchorPositions(bounds)) {
      const position = rad === 0 ? anchor.position : rotatePoint(anchor.position, centre, rad);
      if (distance(position, point) <= hit) return anchor.side;
    }
    return undefined;
  }

  /**
   * Resolve one endpoint of a connector against whatever it is over: the point
   * snaps to the target's outline, and the binding records how it is pinned —
   * a handle (edge or center), a specific spot near the outline, or auto.
   */
  private resolveEndpoint(
    point: Point,
    toward: Point,
    excludedTargetId?: string,
  ): { point: Point; binding?: ConnectorBinding; targetId: string | null } {
    const target = this.hitAttachable(point);
    if (!target || target.id === excludedTargetId) {
      return { point: { ...point }, targetId: null };
    }

    const side = this.anchorSideAt(target, point);
    if (side) {
      const binding: ConnectorBinding = { elementId: target.id, side };
      return { point: attachmentPoint(target, toward, side), binding, targetId: target.id };
    }

    // Released on the outline (but not on a handle): pin the exact spot.
    const bounds = elementBounds(target);
    const band = Math.min(
      EDGE_BAND / this.viewport.zoom,
      Math.min(bounds.width, bounds.height) / 4,
    );
    const edge = nearestBoundary(target, point);
    if (edge.distance <= band) {
      const binding: ConnectorBinding = {
        elementId: target.id,
        side: edge.side,
        anchor: edge.anchor,
      };
      return {
        point: attachmentPoint(target, toward, edge.side, edge.anchor),
        binding,
        targetId: target.id,
      };
    }

    return {
      point: attachmentPoint(target, toward),
      binding: { elementId: target.id },
      targetId: target.id,
    };
  }

  /**
   * Resolve a connector that is being drawn: an end started or released over an
   * element attaches to it (auto anchor), snapping the point to the element's
   * boundary. Two ends on the same element stay free, so a short line drawn
   * inside a shape is not collapsed onto one point.
   */
  private resolveNewConnector(
    from: Point,
    to: Point,
  ): {
    from: Point;
    to: Point;
    startBinding?: ConnectorBinding;
    endBinding?: ConnectorBinding;
    targetId: string | null;
  } {
    const startTarget = this.hitAttachable(from);
    const endTarget = this.hitAttachable(to);
    if (startTarget && endTarget && startTarget.id === endTarget.id) {
      return { from: { ...from }, to: { ...to }, targetId: endTarget.id };
    }

    const start = this.resolveEndpoint(from, to);
    const end = this.resolveEndpoint(to, start.point, start.targetId ?? undefined);
    return {
      from: start.point,
      to: end.point,
      startBinding: start.binding,
      endBinding: end.binding,
      targetId: end.targetId ?? start.targetId,
    };
  }

  /** Force a redraw (e.g. after a webfont finishes loading). */
  refresh(): void {
    this.render();
  }

  /** Apply a stroke or fill color to the given elements; returns the changed ones. */
  applyColor(ids: string[], target: 'stroke' | 'fill', color: string): Element[] {
    const idSet = new Set(ids);
    const changed: Element[] = [];
    for (let i = 0; i < this.board.elements.length; i++) {
      const element = this.board.elements[i];
      if (!element || !idSet.has(element.id)) continue;
      const next = target === 'stroke' ? withStroke(element, color) : withFill(element, color);
      if (!next) continue;
      this.board.elements[i] = next;
      changed.push(next);
    }
    this.render();
    return changed;
  }

  /**
   * Grow or shrink the text of the selection: standalone text and shape/line
   * labels. Snaps to a size ladder and returns the changed elements.
   */
  adjustFontSize(direction: 1 | -1): Element[] {
    const changed: Element[] = [];
    for (const element of this.board.elements) {
      if (!this.selected.has(element.id)) continue;
      if (element.type === 'text') {
        const size = stepFontSize(element.fontSize ?? 20, direction);
        if (size === (element.fontSize ?? 20)) continue;
        const next: Element = { ...element, fontSize: size };
        // Width/height/baseline are layout results; re-measure at the new size.
        delete next.width;
        delete next.height;
        delete next.baseline;
        changed.push(next);
      } else if (element.text) {
        const size = stepFontSize(element.text.fontSize ?? 20, direction);
        if (size === (element.text.fontSize ?? 20)) continue;
        changed.push({ ...element, text: { ...element.text, fontSize: size } });
      }
    }
    if (changed.length === 0) return changed;

    this.checkpoint();
    for (const element of changed) {
      const index = this.board.elements.findIndex((e) => e.id === element.id);
      if (index >= 0) this.board.elements[index] = element;
    }
    this.reflowConnectors();
    this.render();
    this.commitCheckpoint();
    this.handlers.onUpdate(this.withAttached(changed));
    return changed;
  }

  private resize(): void {
    this.canvas.width = window.innerWidth;
    this.canvas.height = window.innerHeight;
    this.render();
  }

  private toPoint(event: MouseEvent): Point {
    const rect = this.canvas.getBoundingClientRect();
    return screenToBoard(this.viewport, {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    });
  }

  private onKey = (event: KeyboardEvent): void => {
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
    ) {
      return;
    }
    // Shift constrains the active move/rotation live, including when pressed
    // after the pointer has already moved.
    if (event.key === 'Shift') {
      if (this.mode === 'move' || this.mode === 'rotate') {
        this.dragShift = true;
        if (!event.repeat) {
          this.reapplyDragTransform(true);
          this.refreshCursor();
        }
      }
      return;
    }
    // Option/Alt is a live modifier: while held, dragging moves a copy and
    // leaves the originals at their start position.
    if (event.key === 'Alt' || event.code === 'AltLeft' || event.code === 'AltRight') {
      this.altHeld = true;
      if (!event.repeat && (this.mode === 'move' || this.mode === 'rotate')) {
        this.dragShift = event.shiftKey;
        this.activateDuplicate(event.shiftKey);
      }
      this.refreshCursor();
      return;
    }
    // `Q` is a held modifier for rotating, not a shortcut on its own. Match the
    // physical key (`event.code`) because macOS Option composes letters, so
    // `Option+Q` yields `œ` and `event.key` would miss it.
    if (event.code === 'KeyQ' && !event.metaKey && !event.ctrlKey) {
      this.qHeld = true;
      if (!event.repeat && this.mode === 'move') this.switchMoveToRotate();
      this.refreshCursor();
      return;
    }
    // Clipboard shortcuts (and avoid treating modified keys as tool shortcuts).
    if (event.metaKey || event.ctrlKey || event.altKey) {
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.altKey) {
        if (key === 'z') {
          // Skip while a gesture is live; the inline editor has its own undo.
          if (this.mode === 'idle' && !this.pendingCheckpoint) {
            event.preventDefault();
            if (event.shiftKey) this.handlers.onRedo?.();
            else this.handlers.onUndo?.();
          }
        } else if (event.shiftKey && event.code === 'Period' && this.selected.size > 0) {
          // Layout-independent: Shift+Period is `>` on some layouts.
          if (this.mode === 'idle') {
            event.preventDefault();
            this.adjustFontSize(1);
          }
        } else if (event.shiftKey && event.code === 'Comma' && this.selected.size > 0) {
          if (this.mode === 'idle') {
            event.preventDefault();
            this.adjustFontSize(-1);
          }
        } else if (!event.shiftKey && key === 'c' && this.selected.size > 0) {
          event.preventDefault();
          this.copySelection();
        } else if (!event.shiftKey && key === 'x' && this.selected.size > 0) {
          event.preventDefault();
          this.cutSelection();
        } else if (!event.shiftKey && key === 'v' && this.clipboard.length > 0) {
          event.preventDefault();
          this.paste();
        } else if (key === '=' || key === '+' || event.code === 'Equal') {
          // Cmd/Ctrl + = (or +) zooms in. Covered by both `event.key` (for `=`
          // and `+`) and `event.code` (for layouts where `=` is elsewhere).
          event.preventDefault();
          this.zoomBy(1.25);
        } else if (key === '-' || key === '_' || event.code === 'Minus') {
          event.preventDefault();
          this.zoomBy(0.8);
        } else if (key === '0' || event.code === 'Digit0') {
          event.preventDefault();
          this.fitToContent();
        }
      }
      return;
    }
    if (event.key === '0') {
      event.preventDefault();
      this.fitToContent();
      return;
    }
    if (this.tool !== 'select') return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (this.selected.size > 0) {
        event.preventDefault();
        this.handlers.onDelete([...this.selected]);
      }
    } else if (event.key === 'Escape') {
      if (this.selected.size > 0) {
        this.selected.clear();
        this.render();
      }
    } else if (event.key === 'g' || event.key === 'G') {
      if (this.selected.size > 0) {
        event.preventDefault();
        this.toggleGroup();
      }
    } else if (event.key === '+' || event.key === '=') {
      if (this.selected.size > 0) {
        event.preventDefault();
        const ids = [...this.selected];
        this.checkpoint();
        this.reorder(ids, 'front');
        this.handlers.onReorder(ids, 'front');
        this.commitCheckpoint();
      }
    } else if (event.key === '-' || event.key === '_') {
      if (this.selected.size > 0) {
        event.preventDefault();
        const ids = [...this.selected];
        this.checkpoint();
        this.reorder(ids, 'back');
        this.handlers.onReorder(ids, 'back');
        this.commitCheckpoint();
      }
    }
  };

  private onKeyUp = (event: KeyboardEvent): void => {
    if (event.key === 'Shift') {
      if (this.mode === 'move' || this.mode === 'rotate') {
        this.dragShift = false;
        this.reapplyDragTransform(false);
        this.refreshCursor();
      }
      return;
    }
    if (event.code === 'KeyQ') {
      this.qHeld = false;
      if (this.mode === 'rotate') this.switchRotateToMove();
    }
    if (event.key === 'Alt' || event.code === 'AltLeft' || event.code === 'AltRight') {
      this.altHeld = false;
      if (this.mode === 'move' || this.mode === 'rotate') this.deactivateDuplicate();
    }
    this.refreshCursor();
  };

  private onBlur = (): void => {
    this.qHeld = false;
    this.altHeld = false;
    if (this.mode === 'rotate') this.switchRotateToMove();
    if (this.mode === 'move' || this.mode === 'rotate') this.deactivateDuplicate();
    this.refreshCursor();
  };

  private onLeave = (): void => {
    this.hoverPoint = null;
    if (this.mode === 'idle') this.refreshCursor();
  };

  private toggleGroup(): void {
    const elements = this.selectedElements();
    if (elements.length === 0) return;
    const ids = elements.map((e) => e.id);
    const groupId = elements[0]?.groupId;
    const allSameGroup = !!groupId && elements.every((e) => e.groupId === groupId);
    const next = allSameGroup ? null : crypto.randomUUID();
    this.checkpoint();
    this.setGroup(ids, next);
    this.handlers.onGroup(ids, next);
    this.commitCheckpoint();
  }

  private copySelection(): void {
    const elements = this.selectedElements();
    if (elements.length === 0) return;
    this.clipboard = elements.map((e) => JSON.parse(JSON.stringify(e)) as Element);
    this.pasteCount = 0;
  }

  /** Copy the selection and delete it. */
  private cutSelection(): void {
    if (this.selected.size === 0) return;
    this.copySelection();
    this.handlers.onDelete([...this.selected]);
  }

  /** Paste copied elements with fresh ids, remapped groups, and a small offset. */
  private paste(): void {
    if (this.clipboard.length === 0) return;
    this.pasteCount += 1;
    this.checkpoint();
    const offset = 12 * this.pasteCount;
    const pasted = this.cloneElements(this.clipboard, offset, offset);

    this.board.elements.push(...pasted);
    this.selected = new Set(pasted.map((e) => e.id));
    // Resolve attachments on pasted connectors (a bound end snaps back to its
    // target; a target copied in the same batch was already offset with it).
    this.reflowConnectors();
    const ids = new Set(pasted.map((e) => e.id));
    this.render();
    this.handlers.onUpdate(this.board.elements.filter((e) => ids.has(e.id)));
    this.commitCheckpoint();
  }

  /**
   * Deep-clone elements with fresh ids, remapped group ids, and bindings that
   * follow copies made in the same batch. A binding to something outside the
   * batch keeps pointing at the original. Clones are offset by (dx, dy); new
   * groups are registered on the board.
   */
  private cloneElements(sources: readonly Element[], dx: number, dy: number): Element[] {
    const groupMap = new Map<string, string>();
    const idMap = new Map<string, string>();
    const clones: Element[] = [];

    for (const source of sources) {
      const clone = JSON.parse(JSON.stringify(source)) as Element;
      clone.id = crypto.randomUUID();
      idMap.set(source.id, clone.id);
      if (clone.groupId) {
        let group = groupMap.get(clone.groupId);
        if (!group) {
          group = crypto.randomUUID();
          groupMap.set(clone.groupId, group);
        }
        clone.groupId = group;
      }
      clones.push(translateElement(clone, dx, dy));
    }

    for (const element of clones) {
      if (element.type !== 'line') continue;
      const remap = (binding: ConnectorBinding | undefined) => {
        const nextId = binding ? idMap.get(binding.elementId) : undefined;
        return nextId ? { ...binding!, elementId: nextId } : binding;
      };
      const start = remap(element.startBinding);
      const end = remap(element.endBinding);
      if (start) element.startBinding = start;
      if (end) element.endBinding = end;
    }

    if (groupMap.size > 0) {
      if (!this.board.groups) this.board.groups = [];
      for (const groupId of groupMap.values()) {
        if (!this.board.groups.some((group) => group.id === groupId)) {
          this.board.groups.push({ id: groupId });
        }
      }
    }

    return clones;
  }

  private onDoubleClick = (event: MouseEvent): void => {
    if (this.inlineEditor || this.tool !== 'select') return;
    const hit = this.hitTest(this.toPoint(event));
    if (!hit) return;
    if (hit.type === 'text') {
      event.preventDefault();
      this.editTextElement(hit);
    } else if (hit.type === 'rectangle' || hit.type === 'ellipse' || hit.type === 'line') {
      event.preventDefault();
      this.editLabel(hit);
    }
  };

  private onContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
    if (this.inlineEditor) return;
    const point = this.toPoint(event);
    const hit = this.hitTest(point);
    if (hit && !this.selected.has(hit.id)) {
      this.selected = new Set(this.groupOf(hit));
    }
    if (this.selected.size === 0) return;
    this.render();
    this.handlers.onContextMenu({
      x: event.clientX,
      y: event.clientY,
      ids: [...this.selected],
    });
  };

  /** Create a new text element via an inline editor at `at`. */
  private beginNewText(at: Point): void {
    this.startInlineEdit({
      initial: '',
      fontSize: 20,
      fontFamily: DRAWING_FONT,
      color: '#1e1e1e',
      align: 'left',
      left: at.x - 2,
      top: at.y - 2,
      multiline: true,
      onCommit: (value) => {
        this.handlers.onToolChange?.('select');
        if (value === '') return;
        this.handlers.onCreate({ kind: 'text', at, text: value });
      },
    });
  }

  /** Edit a standalone text element inline; clearing the text deletes it. */
  private editTextElement(element: Element): void {
    if (element.type !== 'text') return;
    const size = element.fontSize ?? 20;
    const family = element.fontFamily ?? DRAWING_FONT;
    const rotation =
      (element.rotation ?? 0) !== 0
        ? { radians: rotationRad(element), origin: elementCentre(element) }
        : undefined;
    this.startInlineEdit({
      initial: element.text,
      fontSize: size,
      fontFamily: family,
      color: element.stroke?.color ?? '#1e1e1e',
      align: 'left',
      left: element.x - 2,
      top: element.y - 2,
      multiline: true,
      rotation,
      hide: { id: element.id, label: false },
      onCommit: (value) => {
        if (value === '') {
          this.handlers.onDelete([element.id]);
          return;
        }
        const updated: Element = { ...element, text: value, width: undefined, height: undefined };
        this.checkpoint();
        this.upsert(updated);
        this.handlers.onUpdate([updated]);
        this.commitCheckpoint();
      },
    });
  }

  /** Open the inline label editor for an element (used by extension tools). */
  beginLabelEdit(id: string): void {
    const element = this.board.elements.find((candidate) => candidate.id === id);
    if (element) this.editLabel(element);
  }

  /** Edit a shape/connector label inline; clearing removes the label. */
  private editLabel(element: Element): void {
    if (
      element.type !== 'rectangle' &&
      element.type !== 'ellipse' &&
      element.type !== 'line'
    ) {
      return;
    }
    const size = element.text?.fontSize ?? 20;
    const center: Point =
      element.type === 'line'
        ? {
            x: (element.points[0].x + element.points[1].x) / 2,
            y: (element.points[0].y + element.points[1].y) / 2,
          }
        : elementCentre(element);
    const inner = element.type === 'line' ? null : labelInnerBox(element);
    const rotation =
      element.type !== 'line' && (element.rotation ?? 0) !== 0
        ? { radians: rotationRad(element), origin: elementCentre(element) }
        : undefined;

    this.startInlineEdit({
      initial: element.text?.text ?? '',
      fontSize: size,
      fontFamily: DRAWING_FONT,
      color: '#1e1e1e',
      align: 'center',
      center,
      wrap: inner ? { width: inner.width, height: inner.height } : undefined,
      rotation,
      hide: { id: element.id, label: true },
      onCommit: (value) => {
        const updated: Element = {
          ...element,
          text:
            value === ''
              ? undefined
              : {
                  text: value,
                  fontFamily: DRAWING_FONT,
                  fontSize: size,
                  horizontalAlign: 'center',
                  verticalAlign: 'middle',
                },
        };
        this.checkpoint();
        this.upsert(updated);
        this.handlers.onUpdate([updated]);
        this.commitCheckpoint();
      },
    });
  }

  /** Overlay a textarea for inline editing, committed on Enter/blur, cancelled on Esc. */
  private startInlineEdit(opts: {
    initial: string;
    fontSize: number;
    fontFamily: string;
    color: string;
    align: 'left' | 'center';
    left?: number;
    top?: number;
    center?: Point;
    /** Rotate the editor around a board-space point to match its element. */
    rotation?: { radians: number; origin: Point };
    /** Wrap the editor (and shrink its font) to fit this content area. */
    wrap?: { width: number; height: number };
    /** Allow explicit `\n` line breaks (standalone text and shape labels). */
    multiline?: boolean;
    hide?: { id: string; label: boolean };
    onCommit: (value: string) => void;
  }): void {
    if (this.inlineEditor) this.inlineEditor.blur();

    // Hide the original text/label from the canvas while editing.
    this.editing = opts.hide ?? null;
    if (this.editing) this.render();

    const { fontSize, fontFamily, initial, wrap } = opts;
    const zoom = this.viewport.zoom;
    /** Map a board-space coordinate to a screen position. */
    const screenX = (x: number) => x * zoom + this.viewport.x;
    const screenY = (y: number) => y * zoom + this.viewport.y;
    const multiline = !!opts.multiline || !!wrap;
    const minWidth = 60;
    const initialLayout = wrap
      ? layoutLabel({ text: initial || ' ', fontSize, fontFamily }, wrap.width, wrap.height)
      : null;
    const displaySize = initialLayout?.size ?? fontSize;
    const initialLines = initial.split('\n');
    const measureLine = (line: string) =>
      measureText({ text: line || ' ', fontSize, fontFamily }).width;
    // `+ 10` offsets the 4px horizontal padding and 1px border on each side.
    const width = wrap
      ? Math.max(minWidth, wrap.width + 10)
      : Math.max(
          minWidth,
          (multiline
            ? Math.max(...initialLines.map(measureLine))
            : measureText({ text: initial || ' ', fontSize, fontFamily }).width) + 16,
        );
    const height = initialLayout
      ? Math.max(
          Math.round(displaySize * 1.5) + 6,
          initialLayout.lines.length * initialLayout.lineHeight + 6,
        )
      : multiline
        ? Math.max(
            Math.round(fontSize * 1.5) + 6,
            initialLines.length * fontSize * TEXT_LINE_HEIGHT + 6,
          )
        : Math.round(fontSize * 1.5) + 6;

    let left = screenX(opts.left ?? 0);
    let top = screenY(opts.top ?? 0);
    if (opts.center) {
      left = screenX(opts.center.x) - (width * zoom) / 2;
      top = screenY(opts.center.y) - (height * zoom) / 2;
    }

    const editor = document.createElement('textarea');
    editor.value = initial;
    editor.wrap = wrap ? 'soft' : 'off';
    const editorColor = transformStroke(opts.color, this.canvasTheme);
    const editorBackground = CANVAS_BACKGROUND[this.canvasTheme];
    const editorFont = resolveDrawingFont(fontFamily);
    editor.style.cssText =
      `position:fixed;left:${left}px;top:${top}px;width:${width * zoom}px;height:${height * zoom}px;` +
      `font:${displaySize * zoom}px ${editorFont};color:${editorColor};text-align:${opts.align};` +
      `background:${editorBackground};border:1px solid #3b82f6;border-radius:${2 * zoom}px;padding:${2 * zoom}px ${4 * zoom}px;margin:0;` +
      `outline:none;resize:none;overflow:hidden;line-height:${LABEL_LINE_HEIGHT};z-index:1000;box-sizing:border-box;` +
      (wrap ? 'white-space:pre-wrap;overflow-wrap:break-word;' : 'white-space:pre;');
    document.body.appendChild(editor);
    this.inlineEditor = editor;

    const applyRotation = () => {
      if (!opts.rotation || Math.abs(opts.rotation.radians) < 1e-9) return;
      const leftNow = Number.parseFloat(editor.style.left);
      const topNow = Number.parseFloat(editor.style.top);
      const originX = screenX(opts.rotation.origin.x);
      const originY = screenY(opts.rotation.origin.y);
      editor.style.transformOrigin = `${originX - leftNow}px ${originY - topNow}px`;
      editor.style.transform = `rotate(${opts.rotation.radians}rad)`;
    };
    applyRotation();

    const recenter = () => {
      if (!opts.center) return;
      editor.style.left = `${screenX(opts.center.x) - editor.offsetWidth / 2}px`;
      editor.style.top = `${screenY(opts.center.y) - editor.offsetHeight / 2}px`;
      applyRotation();
    };

    const resize = () => {
      if (wrap) {
        const layout = layoutLabel(
          { text: editor.value || ' ', fontSize, fontFamily },
          wrap.width,
          wrap.height,
        );
        editor.style.fontSize = `${layout.size * zoom}px`;
        editor.style.height = `${(layout.lines.length * layout.lineHeight + 6) * zoom}px`;
        recenter();
        return;
      }
      const w = Math.max(
        minWidth,
        (multiline
          ? Math.max(...editor.value.split('\n').map((line) => measureLine(line)))
          : measureText({ text: editor.value || ' ', fontSize, fontFamily }).width) + 16,
      );
      editor.style.width = `${w * zoom}px`;
      if (multiline) {
        const lines = editor.value.split('\n');
        editor.style.height = `${Math.max(
          Math.round(fontSize * 1.5) + 6,
          lines.length * fontSize * TEXT_LINE_HEIGHT + 6,
        ) * zoom}px`;
      }
    };
    editor.addEventListener('input', resize);
    resize();

    let done = false;
    const finish = (commit: boolean) => {
      if (done) return;
      done = true;
      const value = commit ? editor.value.trim() : null;
      editor.removeEventListener('input', resize);
      editor.remove();
      if (this.inlineEditor === editor) this.inlineEditor = null;
      this.editing = null;
      if (value !== null) opts.onCommit(value);
      this.render();
      // The editor is gone and its commit (if any) is done: the board is settled.
      this.settle();
    };

    editor.addEventListener('keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        if (event.shiftKey) {
          // Shape labels and standalone text support explicit newlines;
          // connector labels are single-line.
          if (multiline) return;
          event.preventDefault();
          return;
        }
        event.preventDefault();
        finish(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finish(false);
      }
    });
    editor.addEventListener('blur', () => finish(true));

    // Focus on the next frame: the originating mousedown's default focus
    // handling would otherwise steal focus straight back and blur the editor,
    // committing it immediately (with an empty value for new text).
    requestAnimationFrame(() => {
      if (this.inlineEditor !== editor) return;
      editor.focus();
      if (initial) editor.select();
    });
  }

  /** Two-finger trackpad scrolling pans the board, like the hand tool. */
  private onWheel = (event: WheelEvent): void => {
    // Swallow the event so ctrl+wheel (trackpad pinch) cannot zoom the page and
    // horizontal swipes cannot trigger browser back/forward navigation.
    event.preventDefault();
    if (this.inlineEditor || this.mode !== 'idle') return;

    // Ctrl+wheel (Chrome/Firefox/Edge trackpad pinch) zooms around the pointer.
    if (event.ctrlKey) {
      if (this.safariGesture) return; // Safari pinch is handled by gesture events.
      const rect = this.canvas.getBoundingClientRect();
      const screenPoint = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      const factor = Math.exp(-event.deltaY * 0.0015);
      this.setViewport(zoomAt(this.viewport, screenPoint, this.viewport.zoom * factor));
      return;
    }

    // Normalize line/page deltas from mouse wheels; trackpads report pixels.
    const factor =
      event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? this.canvas.height
          : 1;
    this.viewport = {
      x: this.viewport.x - event.deltaX * factor,
      y: this.viewport.y - event.deltaY * factor,
      zoom: this.viewport.zoom,
    };
    this.handlers.onViewportChange?.(this.viewport);
    this.render();
  };

  /** Track active touches and drive two-finger pinch zoom/pan. */
  private setTouches(event: TouchEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    this.activeTouches = new Map(
      Array.from(event.touches).map((touch) => [
        touch.identifier,
        { x: touch.clientX - rect.left, y: touch.clientY - rect.top },
      ]),
    );
    if (this.activeTouches.size >= 2) this.updatePinch();
    else this.endPinch();
  }

  private onTouchStart = (event: TouchEvent): void => {
    if (event.touches.length >= 2) event.preventDefault();
    this.setTouches(event);
  };

  private onTouchMove = (event: TouchEvent): void => {
    if (event.touches.length >= 2) event.preventDefault();
    this.setTouches(event);
  };

  private onTouchEnd = (event: TouchEvent): void => {
    this.setTouches(event);
  };

  private onTouchCancel = (): void => {
    this.activeTouches.clear();
    this.endPinch();
  };

  /** Begin or update the two-finger pinch from the current touch positions. */
  private updatePinch(): void {
    const touches = [...this.activeTouches.values()];
    const [a, b] = touches as [Point, Point];
    const centroid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const distance = Math.hypot(a.x - b.x, a.y - b.y);

    if (!this.pinchStart) {
      // A second finger just landed: abandon any single-pointer gesture so the
      // half-started stroke is cancelled, then anchor the pinch.
      this.abandonGesture();
      this.pinchStart = {
        startZoom: this.viewport.zoom,
        startDistance: distance,
        startBoard: screenToBoard(this.viewport, centroid),
      };
      return;
    }

    const start = this.pinchStart;
    const nextZoom = clampZoom(start.startZoom * (distance / start.startDistance));
    // Keep the board point under the starting centroid under the moving one.
    this.setViewport({
      zoom: nextZoom,
      x: centroid.x - start.startBoard.x * nextZoom,
      y: centroid.y - start.startBoard.y * nextZoom,
    });
  }

  private endPinch(): void {
    this.pinchStart = null;
  }

  /** Drop any in-flight single-pointer gesture, like abandoning a tool. */
  private abandonGesture(): void {
    // Undo any element the in-flight gesture mutated (move/resize/rotate) and
    // drop a duplicate copy created mid-drag, so the board returns to its
    // pre-gesture state before settle() flushes pending applies.
    this.restoreElements(this.dragOrigin);
    this.restoreElements(this.rotateConnectorOrigins);
    if (this.dragCloneIds.length > 0) {
      const cloneIds = new Set(this.dragCloneIds);
      this.board.elements = this.board.elements.filter((element) => !cloneIds.has(element.id));
      this.syncGroups();
      this.restoreElements(this.dragBase);
      // The selection was pointing at the now-removed clones; restore it to the
      // originals so the user keeps their selection after the gesture is dropped.
      this.selected = new Set(this.dragBase.keys());
    }
    this.reflowConnectors();

    this.mode = 'idle';
    this.start = null;
    this.current = null;
    this.panStart = null;
    this.pendingCheckpoint = null;
    this.pendingDuplicate = false;
    this.dragOrigin.clear();
    this.dragBase.clear();
    this.dragCloneIds = [];
    this.dragShift = false;
    this.pendingShiftDeselect = null;
    this.appliedDelta = { x: 0, y: 0 };
    this.anchorTargetId = null;
    this.anchorPreview = null;
    this.rotateCentre = null;
    this.rotateStartAngle = null;
    this.rotateAnchorStart = 0;
    this.rotateConnectorOrigins.clear();
    this.rotateChanged = false;
    this.resizeKind = null;
    this.resizeHandle = null;
    this.resizeOrigin = null;
    this.resizeLineId = null;
    this.resizeLineIndex = null;
    this.refreshCursor();
    this.render();
    this.settle();
  }

  private onGestureStart = (event: Event): void => {
    const gesture = event as Event & { scale?: number };
    event.preventDefault();
    if (this.inlineEditor || this.mode !== 'idle') return;
    this.safariGesture = {
      startZoom: this.viewport.zoom,
      startScale: gesture.scale ?? 1,
    };
  };

  private onGestureChange = (event: Event): void => {
    const gesture = event as Event & { scale?: number; clientX?: number; clientY?: number };
    event.preventDefault();
    if (!this.safariGesture) return;
    const rect = this.canvas.getBoundingClientRect();
    const screenPoint = {
      x: (gesture.clientX ?? 0) - rect.left,
      y: (gesture.clientY ?? 0) - rect.top,
    };
    const scale = gesture.scale ?? 1;
    const nextZoom = clampZoom(
      this.safariGesture.startZoom * (scale / this.safariGesture.startScale),
    );
    this.setViewport(zoomAt(this.viewport, screenPoint, nextZoom));
  };

  private onGestureEnd = (event: Event): void => {
    event.preventDefault();
    this.safariGesture = null;
  };

  private onDown = (event: MouseEvent): void => {
    if (this.inlineEditor) return; // let the editor blur/commit first
    if (event.button !== 0) return; // left button only; right-click opens the menu
    // A two-finger pinch owns the board: do not start a pointer draw underneath
    // it. A single-finger touch must still flow through the mouse path here,
    // because the browser synthesizes a mousedown for it.
    if (this.activeTouches.size >= 2) return;
    this.anchorTargetId = null;
    this.anchorPreview = null;
    const point = this.toPoint(event);
    if (this.customTool) {
      event.preventDefault();
      this.mode = 'custom';
      this.customTool.onPointerDown?.(this.toolContext(), this.toolEvent(event, point));
      this.render();
      return;
    }
    switch (this.tool) {
      case 'select':
        this.onSelectDown(event, point);
        return;
      case 'hand':
        event.preventDefault();
        this.mode = 'pan';
        this.panStart = { x: event.clientX, y: event.clientY };
        this.panOrigin = { x: this.viewport.x, y: this.viewport.y };
        this.canvas.style.cursor = 'grabbing';
        return;
      case 'text':
        // Prevent the mousedown default action from moving focus away from the
        // inline editor we are about to create.
        event.preventDefault();
        this.beginNewText(point);
        return;
      case 'eraser': {
        const hit = this.hitTest(point);
        if (hit) this.handlers.onDelete([hit.id]);
        return;
      }
      default:
        this.mode = 'draw';
        this.drawShift = event.shiftKey;
        this.start = this.snapDrawPoint(point, event.shiftKey);
        this.current = this.snapDrawCurrent(
          this.constrainDraw(this.start, point, this.tool, event.shiftKey),
          event.shiftKey,
        );
    }
  };

  /** The magnetic snap threshold in board units for the current zoom. */
  private gridThreshold(): number {
    return SNAP_RADIUS / this.viewport.zoom;
  }

  /** Snap a draw start point to the grid unless Shift holds an existing
   * constraint. Line/arrow starts stay raw so their attachment can be resolved
   * against the pointer before grid snapping nudges them off a target. */
  private snapDrawPoint(point: Point, shift: boolean): Point {
    if (this.tool === 'line' || this.tool === 'arrow') return point;
    return this.gridEnabled && !shift ? snapPointToGrid(point, this.gridThreshold()) : point;
  }

  /** Snap a draw current point to the grid unless Shift is held. Line/arrow ends
   * stay raw for the same reason as their starts: attachment is resolved first. */
  private snapDrawCurrent(point: Point, shift: boolean): Point {
    if (this.tool === 'line' || this.tool === 'arrow') return point;
    return this.gridEnabled && !shift ? snapPointToGrid(point, this.gridThreshold()) : point;
  }

  /**
   * Resolve a line/arrow that is being drawn against its targets, then snap any
   * endpoint that stays free to the grid. Attachment wins: the raw pointer point
   * decides the target before magnetic snapping can nudge an over-the-edge
   * endpoint off the shape.
   */
  private resolveDrawConnector(
    from: Point,
    to: Point,
    shift: boolean,
  ): {
    from: Point;
    to: Point;
    startBinding?: ConnectorBinding;
    endBinding?: ConnectorBinding;
    targetId: string | null;
  } {
    const resolved = this.resolveNewConnector(from, to);
    if (!shift && this.gridEnabled) {
      const threshold = this.gridThreshold();
      if (!resolved.startBinding) resolved.from = snapPointToGrid(resolved.from, threshold);
      if (!resolved.endBinding) resolved.to = snapPointToGrid(resolved.to, threshold);
    }
    return resolved;
  }

  /** Apply Shift constraints: squares/circles for boxes, 45° snapping for lines. */
  private constrainDraw(from: Point, to: Point, tool: Tool, shift: boolean): Point {
    if (!shift) return to;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (tool === 'rectangle' || tool === 'ellipse') {
      const size = Math.max(Math.abs(dx), Math.abs(dy));
      const signX = dx < 0 ? -1 : 1;
      const signY = dy < 0 ? -1 : 1;
      return { x: from.x + signX * size, y: from.y + signY * size };
    }
    if (tool === 'line' || tool === 'arrow') {
      const step = Math.PI / 4;
      const snapped = Math.round(Math.atan2(dy, dx) / step) * step;
      const length = Math.hypot(dx, dy);
      return { x: from.x + Math.cos(snapped) * length, y: from.y + Math.sin(snapped) * length };
    }
    return to;
  };

  private onSelectDown(event: MouseEvent, point: Point): void {
    // Resize handles take priority over selecting/moving.
    const handle = this.hitHandle(point);
    if (handle) {
      this.checkpoint();
      const elements = this.selectedElements();
      const only = elements.length === 1 ? elements[0] : undefined;
      if (only && only.type === 'line') {
        this.mode = 'resize';
        this.resizeKind = 'line';
        this.resizeLineId = only.id;
        this.resizeLineIndex = handle.id === 'start' ? 0 : 1;
        this.start = point;
        this.current = point;
        // Record the original line so an abandoned gesture can restore it.
        this.dragOrigin.clear();
        this.dragOrigin.set(only.id, only);
        return;
      }
      const bounds = unionBounds(elements);
      if (bounds) {
        this.mode = 'resize';
        this.resizeKind = 'box';
        this.resizeHandle = handle.id as Handle;
        this.resizeOrigin = bounds;
        this.dragOrigin.clear();
        for (const element of elements) this.dragOrigin.set(element.id, element);
        this.start = point;
        this.current = point;
        return;
      }
    }

    const hit = this.hitTest(point);
    if (!hit) {
      if (!event.shiftKey) this.selected.clear();
      this.additive = event.shiftKey;
      this.mode = 'marquee';
      this.start = point;
      this.current = point;
      this.render();
      return;
    }

    const groupIds = this.groupOf(hit);
    this.pendingShiftDeselect = null;
    if (event.shiftKey) {
      if (this.selected.has(hit.id)) {
        // Do not toggle yet: Shift-drag is a constrained move, while a Shift
        // click with no movement toggles the element out. Decide on release.
        this.pendingShiftDeselect = groupIds;
      } else {
        for (const id of groupIds) this.selected.add(id);
      }
    } else if (!this.selected.has(hit.id)) {
      this.selected = new Set(groupIds);
    }

    if (this.selected.has(hit.id)) {
      this.checkpoint();
      this.start = point;
      this.current = point;
      this.appliedDelta = { x: 0, y: 0 };
      this.dragShift = event.shiftKey;
      this.dragOrigin.clear();
      this.dragBase.clear();
      this.dragCloneIds = [];
      this.pendingDuplicate = false;
      for (const element of this.board.elements) {
        if (this.selected.has(element.id)) {
          this.dragOrigin.set(element.id, element);
          this.dragBase.set(element.id, element);
        }
      }
      this.rotateAnchorStart = hit.rotation ?? 0;
      // `Q` held: rotate the selection instead of moving it. Lines are left
      // alone, but their endpoints reflow against rotated targets.
      if (this.qHeld && this.selectedElements().some(isRotatable)) {
        this.beginRotate(point, event.altKey, hit);
      } else {
        this.mode = 'move';
        // Alt-drag duplicates instead of moving the originals; the clones are
        // created on the first move, so an Alt-click stays a no-op.
        this.pendingDuplicate = event.altKey;
      }
    }
    this.render();
  }

  private onMove = (event: MouseEvent): void => {
    if (this.mode === 'pan') {
      // A lost mouseup (e.g. released outside the window) ends the pan.
      if (event.buttons === 0 || !this.panStart) {
        this.mode = 'idle';
        this.finishPan();
        this.refreshCursor();
        return;
      }
      this.viewport = {
        x: this.panOrigin.x + (event.clientX - this.panStart.x),
        y: this.panOrigin.y + (event.clientY - this.panStart.y),
        zoom: this.viewport.zoom,
      };
      this.handlers.onViewportChange?.(this.viewport);
      this.render();
      return;
    }
    const point = this.toPoint(event);
    if (event.target === this.canvas) {
      this.hoverPoint = point;
      this.handlers.onCursorMove?.(point);
    } else if (this.mode === 'idle') {
      this.hoverPoint = null;
    }
    if (this.mode === 'custom') {
      this.customTool?.onPointerMove?.(this.toolContext(), this.toolEvent(event, point));
      this.render();
      return;
    }
    if (this.mode === 'idle') {
      if (this.tool === 'select') this.refreshCursor();
      return;
    }
    if (this.mode === 'draw' && this.start) {
      this.drawShift = event.shiftKey;
      this.current = this.snapDrawCurrent(
        this.constrainDraw(this.start, point, this.tool, event.shiftKey),
        event.shiftKey,
      );
    } else {
      this.current = point;
    }
    if (this.mode === 'move' || this.mode === 'rotate') this.dragShift = event.shiftKey;
    if (this.mode === 'draw' && (this.tool === 'line' || this.tool === 'arrow') && this.start) {
      // Show the anchor handles of whatever the free end is currently over, plus
      // a preview ring where the endpoint would attach.
      const resolved = this.resolveDrawConnector(this.start, this.current, this.drawShift);
      this.anchorTargetId = resolved.targetId;
      this.anchorPreview = resolved.targetId ? resolved.to : null;
    }
    if (this.mode === 'move') this.applyMove(point, event.shiftKey);
    else if (this.mode === 'rotate') this.applyRotate(point, event.shiftKey);
    else if (this.mode === 'resize') this.applyResize(point, event.shiftKey);
    this.render();
  };

  private onUp = (event: MouseEvent): void => {
    const moved =
      this.mode === 'move' && (this.appliedDelta.x !== 0 || this.appliedDelta.y !== 0);
    const rotated = this.mode === 'rotate' && this.rotateChanged;
    if (this.mode === 'draw') this.finishDraw();
    else if (this.mode === 'move') this.finishMove();
    else if (this.mode === 'rotate') this.finishRotate();
    else if (this.mode === 'marquee') this.finishMarquee();
    else if (this.mode === 'resize') this.finishResize();
    else if (this.mode === 'pan') this.finishPan();
    else if (this.mode === 'custom') {
      this.customTool?.onPointerUp?.(
        this.toolContext(),
        this.toolEvent(event, this.toPoint(event)),
      );
    }

    // A Shift-click that never moved (or rotated) is a selection toggle; a
    // Shift-drag was a constrained move or rotation instead, so the element
    // stays selected.
    if (this.pendingShiftDeselect && !moved && !rotated) {
      for (const id of this.pendingShiftDeselect) this.selected.delete(id);
    }
    this.pendingShiftDeselect = null;
    this.pendingDuplicate = false;
    this.dragBase.clear();
    this.dragCloneIds = [];
    this.dragShift = false;
    this.appliedDelta = { x: 0, y: 0 };
    this.rotateCentre = null;
    this.rotateStartAngle = null;
    this.rotateAnchorStart = 0;
    this.rotateConnectorOrigins.clear();
    this.rotateChanged = false;

    this.commitCheckpoint();
    this.anchorTargetId = null;
    this.anchorPreview = null;
    this.mode = 'idle';
    this.start = null;
    this.current = null;
    this.drawShift = false;
    this.panStart = null;
    this.dragOrigin.clear();
    this.resizeKind = null;
    this.resizeHandle = null;
    this.resizeOrigin = null;
    this.resizeLineId = null;
    this.resizeLineIndex = null;
    this.refreshCursor();
    this.render();
    this.settle();
  };

  private finishDraw(): void {
    if (!this.start || !this.current) return;
    const from = this.start;
    const to = this.current;
    if (this.tool === 'rectangle' || this.tool === 'ellipse') {
      const rect = normalize(from, to);
      if (rect.width >= 2 && rect.height >= 2) {
        this.handlers.onCreate({ kind: 'box', shape: this.tool, rect });
        this.handlers.onToolChange?.('select');
      }
    } else if (this.tool === 'line' || this.tool === 'arrow') {
      if (distance(from, to) >= 2) {
        const end = this.resolveDrawConnector(from, to, this.drawShift);
        this.handlers.onCreate({
          kind: 'line',
          from: end.from,
          to: end.to,
          arrow: this.tool === 'arrow',
          startBinding: end.startBinding,
          endBinding: end.endBinding,
        });
        this.handlers.onToolChange?.('select');
      }
    }
  }

  private applyMove(point: Point, constrain: boolean): void {
    if (!this.start) return;
    let dx = point.x - this.start.x;
    let dy = point.y - this.start.y;
    if (constrain) {
      ({ dx, dy } = constrainToDirections(dx, dy));
    } else if (this.gridEnabled) {
      // Snap the moved selection's nearest edge; the originals (dragBase) give
      // the bounds, so an Option-duplicate's copies follow the same delta.
      const bounds = unionBounds([...this.dragBase.values()]);
      if (bounds) {
        ({ dx, dy } = snapBoxDelta(bounds, dx, dy, this.gridThreshold()));
      }
    }

    // Option held: clone the selection from its start state on the first real
    // movement and drag the clones from then on. The originals never move.
    if (this.pendingDuplicate && (dx !== 0 || dy !== 0)) this.createDuplicateCopy();

    this.appliedDelta = { x: dx, y: dy };
    this.translateDragOrigin(dx, dy);
    // Attached connectors follow the elements being dragged.
    this.reflowConnectors();
  }

  /** Restore an id→origin map's elements into the board. */
  private restoreElements(origins: ReadonlyMap<string, Element>): void {
    for (const [id, origin] of origins) {
      const idx = this.board.elements.findIndex((e) => e.id === id);
      if (idx >= 0) this.board.elements[idx] = origin;
    }
  }

  /** Restore the active drag set (originals or copies) to its start state. */
  private restoreDragOriginals(): void {
    this.restoreElements(this.dragOrigin);
  }

  /** Position the drag set as `origin + (dx, dy)`. */
  private translateDragOrigin(dx: number, dy: number): void {
    for (const [id, origin] of this.dragOrigin) {
      const idx = this.board.elements.findIndex((e) => e.id === id);
      if (idx >= 0) this.board.elements[idx] = translateElement(origin, dx, dy);
    }
  }

  /**
   * Option/Alt pressed during a move/rotation: start dragging a copy while the
   * originals stay at their start position. Before any movement, defer the
   * copy until the pointer actually moves (so an Alt-click is still a click).
   */
  private activateDuplicate(constrain: boolean): void {
    if (this.mode !== 'move' && this.mode !== 'rotate') return;
    if (this.dragCloneIds.length > 0 || this.pendingDuplicate) return;
    const hasTransform =
      this.mode === 'move'
        ? this.appliedDelta.x !== 0 || this.appliedDelta.y !== 0
        : this.rotateChanged;
    if (!hasTransform) {
      this.pendingDuplicate = true;
      return;
    }
    this.createDuplicateCopy();
    this.reapplyDragTransform(constrain);
  }

  /**
   * Option/Alt released while dragging: remove the live copy and resume moving
   * or rotating the original selection from its start position.
   */
  private deactivateDuplicate(): void {
    if (this.dragCloneIds.length === 0) {
      this.pendingDuplicate = false;
      return;
    }
    const cloneIds = new Set(this.dragCloneIds);
    this.board.elements = this.board.elements.filter((element) => !cloneIds.has(element.id));
    this.dragCloneIds = [];
    this.syncGroups();
    this.dragOrigin.clear();
    for (const [id, origin] of this.dragBase) {
      this.dragOrigin.set(id, origin);
      const index = this.board.elements.findIndex((e) => e.id === id);
      if (index >= 0) this.board.elements[index] = origin;
    }
    this.selected = new Set(this.dragBase.keys());
    this.pendingDuplicate = false;
    this.reflowConnectors();
    this.reapplyDragTransform();
  }

  /**
   * Create the live copy from the gesture-start originals, leaving those
   * originals resting at their start position. The active drag set becomes the
   * copy. The caller's checkpoint makes the copy and move one undo step.
   */
  private createDuplicateCopy(): void {
    this.pendingDuplicate = false;
    this.restoreElements(this.dragBase);
    const clones = this.cloneElements([...this.dragBase.values()], 0, 0);
    if (clones.length === 0) return;
    this.board.elements.push(...clones);
    this.selected = new Set(clones.map((element) => element.id));
    this.dragCloneIds = clones.map((element) => element.id);
    this.dragOrigin.clear();
    for (const element of clones) this.dragOrigin.set(element.id, element);
    this.reflowConnectors();
  }

  /** Re-apply the current transform after a live modifier or key-state change. */
  private reapplyDragTransform(constrain = this.dragShift): void {
    const point = this.current ?? this.start;
    if (!point) return;
    if (this.mode === 'move') this.applyMove(point, constrain);
    else if (this.mode === 'rotate') this.applyRotate(point, constrain);
    this.reflowConnectors();
    this.render();
  }

  /** Q pressed mid-drag: restore originals and finish the gesture as a rotation. */
  private switchMoveToRotate(): void {
    if (this.mode !== 'move') return;
    if (!this.selectedElements().some(isRotatable)) return;
    const point = this.current ?? this.start;
    if (!point) return;
    this.restoreDragOriginals();
    this.reflowConnectors();
    const bounds = unionBounds(this.selectedElements());
    if (!bounds) return;
    const centre = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    this.mode = 'rotate';
    this.rotateCentre = centre;
    this.rotateStartAngle =
      distance(point, centre) < 0.5
        ? null
        : Math.atan2(point.y - centre.y, point.x - centre.x);
    this.rotateChanged = false;
    this.captureRotateConnectorOrigins();
    this.render();
  }

  /** Q released mid-rotation: stop rotating and resume moving from the origin. */
  private switchRotateToMove(): void {
    if (this.mode !== 'rotate') return;
    const point = this.current ?? this.start;
    if (!point) return;
    this.restoreDragOriginals();
    this.mode = 'move';
    this.rotateCentre = null;
    this.rotateStartAngle = null;
    this.rotateChanged = false;
    this.rotateConnectorOrigins.clear();
    this.reflowConnectors();
    this.applyMove(point, this.dragShift);
    this.render();
  }

  private finishMove(): void {
    const { x: dx, y: dy } = this.appliedDelta;
    if (!this.start || !this.current || (dx === 0 && dy === 0)) return;
    const moved: Element[] = [];
    for (const id of this.dragOrigin.keys()) {
      const element = this.board.elements.find((e) => e.id === id);
      if (element) moved.push(element);
    }
    if (moved.length > 0) this.handlers.onUpdate(this.withAttached(moved));
  }

  /** Start a `Q`+drag rotation about the selection's centre. */
  private beginRotate(point: Point, duplicate: boolean, anchor: Element): void {
    const bounds = unionBounds(this.selectedElements());
    if (!bounds) return;
    const centre = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
    this.mode = 'rotate';
    this.rotateCentre = centre;
    this.rotateAnchorStart = anchor.rotation ?? 0;
    this.captureRotateConnectorOrigins();
    // Clicking the exact centre has no defined angle; defer until the pointer
    // leaves it, so the first small movement does not jump the selection.
    this.rotateStartAngle =
      distance(point, centre) < 0.5
        ? null
        : Math.atan2(point.y - centre.y, point.x - centre.x);
    this.rotateChanged = false;
    this.pendingDuplicate = duplicate;
  }

  /** Snapshot unselected connectors attached to rotating targets at gesture start. */
  private captureRotateConnectorOrigins(): void {
    this.rotateConnectorOrigins.clear();
    const sources =
      this.dragBase.size > 0 ? [...this.dragBase.values()] : this.selectedElements();
    const rotatingTargets = new Set(
      sources.filter(isRotatable).map((element) => element.id),
    );
    for (const element of this.board.elements) {
      if (
        element.type !== 'line' ||
        this.dragBase.has(element.id) ||
        this.selected.has(element.id)
      ) {
        continue;
      }
      const bound =
        (element.startBinding !== undefined &&
          rotatingTargets.has(element.startBinding.elementId)) ||
        (element.endBinding !== undefined && rotatingTargets.has(element.endBinding.elementId));
      if (bound) {
        this.rotateConnectorOrigins.set(element.id, {
          ...element,
          points: [{ ...element.points[0] }, { ...element.points[1] }],
        });
      }
    }
  }

  /**
   * Rotate the selection by the pointer's angular travel around its centre. The
   * selection rotates rigidly as a group about its bounds centre (relative
   * positions and angles are preserved); free connectors rotate with it and
   * bound connectors reflow so attached ends meet the rotated outline.
   */
  private applyRotate(point: Point, constrain: boolean): void {
    const centre = this.rotateCentre;
    if (!centre) return;
    const angle = Math.atan2(point.y - centre.y, point.x - centre.x);
    if (this.rotateStartAngle === null) {
      this.rotateStartAngle = angle;
      return;
    }

    // Keep the delta in (-π, π] so crossing the ±π seam does not spin wildly.
    let delta = Math.atan2(
      Math.sin(angle - this.rotateStartAngle),
      Math.cos(angle - this.rotateStartAngle),
    );
    if (constrain) {
      const desired = this.rotateAnchorStart + (delta * 180) / Math.PI;
      const snapped = Math.round(desired / 15) * 15;
      delta = ((snapped - this.rotateAnchorStart) * Math.PI) / 180;
    }

    if (this.pendingDuplicate && delta !== 0) this.createDuplicateCopy();

    const rotatingIds = new Set(this.dragOrigin.keys());
    for (const [id, origin] of this.dragOrigin) {
      const index = this.board.elements.findIndex((e) => e.id === id);
      if (index < 0) continue;
      this.board.elements[index] = rotateElementAbout(origin, centre, delta);
    }
    // Seed unselected connectors attached to rotated targets from their
    // gesture-start geometry, so the result is rigid and independent of how
    // many pointer-move events happened (and of remote/reload reflow passes).
    for (const [id, origin] of this.rotateConnectorOrigins) {
      if (this.dragOrigin.has(id)) continue;
      const index = this.board.elements.findIndex((e) => e.id === id);
      if (index < 0) continue;
      const rotatedBinding = (binding: ConnectorBinding | undefined) =>
        binding !== undefined && rotatingIds.has(binding.elementId);
      const [start, end] = origin.points;
      const points: [Point, Point] = [
        rotatedBinding(origin.startBinding) ? rotatePoint(start, centre, delta) : start,
        rotatedBinding(origin.endBinding) ? rotatePoint(end, centre, delta) : end,
      ];
      this.board.elements[index] = { ...origin, points };
    }
    this.rotateChanged = delta !== 0;
    this.reflowConnectors();
  }

  private finishRotate(): void {
    if (!this.rotateChanged) return;
    const rotated: Element[] = [];
    for (const id of this.dragOrigin.keys()) {
      const element = this.board.elements.find((e) => e.id === id);
      if (element) rotated.push(element);
    }
    if (rotated.length > 0) this.handlers.onUpdate(this.withAttached(rotated));
  }

  private finishMarquee(): void {
    if (!this.start || !this.current) return;
    const rect = normalize(this.start, this.current);
    if (rect.width < 2 && rect.height < 2) return;
    const picked = new Set<string>();
    for (const element of this.board.elements) {
      if (intersects(rect, element)) for (const id of this.groupOf(element)) picked.add(id);
    }
    this.selected = this.additive ? new Set([...this.selected, ...picked]) : picked;
  }

  private applyResize(point: Point, shift: boolean): void {
    if (this.resizeKind === 'line') {
      if (!this.resizeLineId || this.resizeLineIndex === null) return;
      const idx = this.board.elements.findIndex((e) => e.id === this.resizeLineId);
      const element = idx >= 0 ? this.board.elements[idx] : undefined;
      if (!element || element.type !== 'line') return;
      const index = this.resizeLineIndex;
      const otherPoint = element.points[index === 0 ? 1 : 0];
      const raw = shift ? this.constrainDraw(otherPoint, point, 'line', true) : point;

      // Dragging an endpoint attaches it to whatever it is over: the point snaps
      // to the target's boundary, and a nearby anchor handle pins that side.
      // Two ends on the same element stay free so the line is not collapsed.
      const otherBinding = index === 0 ? element.endBinding : element.startBinding;
      const resolved = this.resolveEndpoint(raw, otherPoint, otherBinding?.elementId);
      // A free endpoint still gets magnetic grid snapping; attachment wins.
      const finalPoint =
        !shift && this.gridEnabled && !resolved.binding
          ? snapPointToGrid(resolved.point, this.gridThreshold())
          : resolved.point;

      const points: [Point, Point] = [{ ...element.points[0] }, { ...element.points[1] }];
      points[index] = finalPoint;
      const next: Line = { ...element, points };
      if (resolved.binding) {
        if (index === 0) next.startBinding = resolved.binding;
        else next.endBinding = resolved.binding;
      } else if (index === 0) {
        delete next.startBinding;
      } else {
        delete next.endBinding;
      }
      this.board.elements[idx] = next;
      this.anchorTargetId = resolved.targetId;
      this.anchorPreview = resolved.binding ? finalPoint : null;
      this.reflowConnectors();
      return;
    }

    if (this.resizeKind === 'box') {
      if (!this.resizeHandle || !this.resizeOrigin || !this.start) return;
      const dx = point.x - this.start.x;
      const dy = point.y - this.start.y;
      let target = shift
        ? constrainResize(this.resizeOrigin, this.resizeHandle, point)
        : resizeBounds(this.resizeOrigin, this.resizeHandle, dx, dy);
      if (!shift && this.gridEnabled) target = this.snapResizeBounds(target, this.resizeHandle);
      for (const [id, origin] of this.dragOrigin) {
        const idx = this.board.elements.findIndex((e) => e.id === id);
        if (idx >= 0) this.board.elements[idx] = scaleElement(origin, this.resizeOrigin, target);
      }
      this.reflowConnectors();
    }
  }

  /**
   * Snap the moved edge(s) of a resize to the grid. Each handle moves one or two
   * edges (e.g. `se` moves right and bottom); the moving edge position is snapped
   * with `snapValue`, so only in-range edges move.
   */
  private snapResizeBounds(target: DragRect, handle: Handle): DragRect {
    const threshold = this.gridThreshold();
    let { x, y, width, height } = target;
    if (handle.includes('e')) width = snapValue(x + width, threshold) - x;
    if (handle.includes('w')) {
      const left = snapValue(x, threshold);
      width = x + width - left;
      x = left;
    }
    if (handle.includes('s')) height = snapValue(y + height, threshold) - y;
    if (handle.includes('n')) {
      const top = snapValue(y, threshold);
      height = y + height - top;
      y = top;
    }
    return { x, y, width: Math.max(MIN_SIZE, width), height: Math.max(MIN_SIZE, height) };
  }

  private finishResize(): void {
    if (!this.start || !this.current) return;
    if (this.start.x === this.current.x && this.start.y === this.current.y) return;

    if (this.resizeKind === 'line') {
      if (!this.resizeLineId) return;
      const line = this.board.elements.find((e) => e.id === this.resizeLineId);
      if (!line || line.type !== 'line') return;
      // The endpoint was resolved live while dragging; just persist the result.
      const reflowed = this.reflowConnectors().filter((e) => e.id !== line.id);
      this.handlers.onUpdate([line, ...reflowed]);
      return;
    }

    if (this.resizeKind === 'box') {
      const updated: Element[] = [];
      for (const id of this.dragOrigin.keys()) {
        const element = this.board.elements.find((e) => e.id === id);
        if (element) updated.push(element);
      }
      if (updated.length > 0) this.handlers.onUpdate(this.withAttached(updated));
    }
  }

  private finishPan(): void {
    this.panStart = null;
    this.refreshCursor();
  }

  /** Stable surface handed to extension tools. */
  private toolContext(): ToolContext {
    return {
      getBoard: () => this.board,
      newId: () => crypto.randomUUID(),
      upsert: (element) => {
        this.checkpoint();
        this.upsert(element);
        this.reflowConnectors();
        this.handlers.onUpdate(this.withAttached([element]));
        this.commitCheckpoint();
      },
      remove: (id) => {
        this.checkpoint();
        this.remove(id);
        this.handlers.onDelete([id]);
        this.commitCheckpoint();
      },
      setTool: (tool) => this.handlers.onToolChange?.(tool),
      requestRender: () => this.render(),
      editLabel: (id) => this.beginLabelEdit(id),
      themeFill: (color) => transformFill(color, this.canvasTheme),
      themeStroke: (color) => transformStroke(color, this.canvasTheme),
    };
  }

  private toolEvent(event: MouseEvent, point: Point): ToolPointerEvent {
    return {
      point,
      screen: { x: event.clientX, y: event.clientY },
      shiftKey: event.shiftKey,
      altKey: event.altKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      button: event.button,
    };
  }

  private selectedElements(): Element[] {
    return this.board.elements.filter((e) => this.selected.has(e.id));
  }

  /** Handles for the current selection: line endpoints, or box corners/edges. */
  private currentHandles(): HandleSpec[] {
    const elements = this.selectedElements();
    // Resizing happens in the element's own (unrotated) frame; a rotated
    // selection must be straightened first, so hide the handles meanwhile.
    if (elements.some((element) => isRotatable(element) && (element.rotation ?? 0) !== 0)) {
      return [];
    }
    if (elements.length === 1) {
      const only = elements[0];
      if (only && only.type === 'line') {
        const [a, b] = only.points;
        return [
          { id: 'start', position: a, cursor: 'crosshair' },
          { id: 'end', position: b, cursor: 'crosshair' },
        ];
      }
    }
    if (elements.length >= 1) {
      const bounds = unionBounds(elements);
      if (!bounds) return [];
      return handlePositions(bounds).map(([handle, position]) => ({
        id: handle,
        position,
        cursor: HANDLE_CURSORS[handle],
      }));
    }
    return [];
  }

  private hitHandle(point: Point): HandleSpec | null {
    const hit = HANDLE_HIT / this.viewport.zoom;
    for (const spec of this.currentHandles()) {
      if (distance(point, spec.position) <= hit) return spec;
    }
    return null;
  }

  /**
   * Pick the cursor for the active gesture, or for what a drag would do at the
   * hovered point. Called on hover and whenever a modifier or mode changes so
   * the cursor reacts without waiting for the next mouse move.
   */
  private refreshCursor(): void {
    if (this.mode === 'rotate') {
      this.canvas.style.cursor = ROTATE_CURSOR;
      return;
    }
    if (this.mode === 'move') {
      this.canvas.style.cursor =
        this.altHeld || this.pendingDuplicate || this.dragCloneIds.length > 0
          ? 'copy'
          : this.cursorFor(this.tool);
      return;
    }
    if (this.mode !== 'idle') return;
    if (this.tool !== 'select') {
      this.canvas.style.cursor = this.cursorFor(this.tool);
      return;
    }
    const point = this.hoverPoint;
    if (!point) {
      this.canvas.style.cursor = this.cursorFor(this.tool);
      return;
    }
    const handle = this.hitHandle(point);
    if (handle) {
      this.canvas.style.cursor = handle.cursor;
      return;
    }
    const hit = this.hitTest(point);
    if (hit) {
      // `Q` turns the next drag on an element into a rotation; it takes
      // precedence over Option's duplicate cursor.
      if (this.qHeld && this.canRotateHit(hit)) {
        this.canvas.style.cursor = ROTATE_CURSOR;
        return;
      }
      if (this.altHeld) {
        this.canvas.style.cursor = 'copy';
        return;
      }
    }
    this.canvas.style.cursor = this.cursorFor(this.tool);
  }

  /** Whether a drag starting on this element would rotate it (or its group). */
  private canRotateHit(element: Element): boolean {
    if (isRotatable(element)) return true;
    const ids = new Set(this.groupOf(element));
    return this.board.elements.some((e) => ids.has(e.id) && isRotatable(e));
  }

  private groupOf(element: Element): string[] {
    const groupId = element.groupId;
    if (!groupId) return [element.id];
    return this.board.elements.filter((e) => e.groupId === groupId).map((e) => e.id);
  }

  private hitTest(point: Point): Element | null {
    for (let i = this.board.elements.length - 1; i >= 0; i--) {
      const element = this.board.elements[i];
      if (element && hitElement(element, point)) return element;
    }
    return null;
  }

  private render(): void {
    const { ctx } = this;
    ctx.fillStyle = CANVAS_BACKGROUND[this.canvasTheme];
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.save();
    ctx.translate(this.viewport.x, this.viewport.y);
    ctx.scale(this.viewport.zoom, this.viewport.zoom);
    this.drawGrid();
    for (const element of this.board.elements) this.draw(element);
    if (this.tool === 'select' && !this.editing) {
      this.drawSelection();
      this.drawHandles();
    }
    this.drawPreview();
    this.drawAnchorHandles();
    this.customTool?.drawOverlay?.(ctx, this.toolContext());
    ctx.restore();
  }

  /**
   * Draw the magnetic grid behind every element, in board space. Lines are
   * screen-constant 1px and cover only the visible range; at low zoom the step
   * widens so the grid stays readable instead of a solid wash of lines.
   */
  private drawGrid(): void {
    if (!this.gridEnabled) return;
    const { ctx } = this;
    const zoom = this.viewport.zoom;
    const step = gridStepForZoom(zoom);
    const left = -this.viewport.x / zoom;
    const right = (this.canvas.width - this.viewport.x) / zoom;
    const top = -this.viewport.y / zoom;
    const bottom = (this.canvas.height - this.viewport.y) / zoom;

    ctx.save();
    ctx.strokeStyle = GRID_COLOR[this.canvasTheme];
    ctx.lineWidth = 1 / zoom;
    ctx.beginPath();
    for (let x = Math.floor(left / step) * step; x <= right; x += step) {
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
    }
    for (let y = Math.floor(top / step) * step; y <= bottom; y += step) {
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  private drawSelection(): void {
    const elements = this.selectedElements();
    if (elements.length === 0) return;
    // A lone line/arrow shows endpoint handles only; a bounding box is noise.
    if (elements.length === 1 && elements[0]?.type === 'line') return;
    const { ctx } = this;
    const zoom = this.viewport.zoom;
    const pad = 2 / zoom;
    ctx.save();
    ctx.strokeStyle = SELECTION_COLOR[this.canvasTheme];
    ctx.lineWidth = 1.5 / zoom;
    ctx.setLineDash([]);
    for (const element of elements) {
      const b = elementBounds(element);
      const rad = isRotatable(element) ? rotationRad(element) : 0;
      ctx.save();
      if (rad !== 0) {
        const centre = elementCentre(element);
        ctx.translate(centre.x, centre.y);
        ctx.rotate(rad);
        ctx.translate(-centre.x, -centre.y);
      }
      ctx.strokeRect(b.x - pad, b.y - pad, b.width + pad * 2, b.height + pad * 2);
      ctx.restore();
    }
    ctx.restore();
  }

  private drawHandles(): void {
    const specs = this.currentHandles();
    if (specs.length === 0) return;
    const { ctx } = this;
    const zoom = this.viewport.zoom;
    const size = HANDLE_SIZE / zoom;
    ctx.save();
    ctx.fillStyle = HANDLE_FILL[this.canvasTheme];
    ctx.strokeStyle = SELECTION_COLOR[this.canvasTheme];
    ctx.lineWidth = 1.5 / zoom;
    for (const spec of specs) {
      const x = spec.position.x - size / 2;
      const y = spec.position.y - size / 2;
      ctx.fillRect(x, y, size, size);
      ctx.strokeRect(x, y, size, size);
    }
    ctx.restore();
  }

  /**
   * Anchor handles on the element an endpoint is currently over: top, right,
   * bottom, left and center. The one under the pointer is filled, which is the
   * feedback that releasing there pins that side.
   */
  private drawAnchorHandles(): void {
    if (!this.anchorTargetId || !this.current) return;
    const target = this.board.elements.find((element) => element.id === this.anchorTargetId);
    if (!target) return;

    const bounds = elementBounds(target);
    const hovered = this.anchorSideAt(target, this.current);
    const rad = isRotatable(target) ? rotationRad(target) : 0;
    const { ctx } = this;
    const zoom = this.viewport.zoom;
    const radius = ANCHOR_RADIUS / zoom;
    ctx.save();
    if (rad !== 0) {
      const centre = elementCentre(target);
      ctx.translate(centre.x, centre.y);
      ctx.rotate(rad);
      ctx.translate(-centre.x, -centre.y);
    }

    // Highlight the drop target, then its handles.
    ctx.fillStyle = SELECTION_FILL[this.canvasTheme];
    if (target.type === 'ellipse') {
      ctx.beginPath();
      ctx.ellipse(
        bounds.x + bounds.width / 2,
        bounds.y + bounds.height / 2,
        Math.abs(bounds.width / 2),
        Math.abs(bounds.height / 2),
        0,
        0,
        Math.PI * 2,
      );
      ctx.fill();
    } else {
      ctx.fillRect(bounds.x, bounds.y, bounds.width, bounds.height);
    }

    ctx.setLineDash([4 / zoom, 3 / zoom]);
    ctx.strokeStyle = SELECTION_COLOR[this.canvasTheme];
    ctx.lineWidth = 1 / zoom;
    ctx.strokeRect(
      bounds.x - 1 / zoom,
      bounds.y - 1 / zoom,
      bounds.width + 2 / zoom,
      bounds.height + 2 / zoom,
    );
    ctx.setLineDash([]);
    for (const anchor of anchorPositions(bounds)) {
      ctx.beginPath();
      ctx.arc(anchor.position.x, anchor.position.y, radius, 0, Math.PI * 2);
      ctx.fillStyle =
        anchor.side === hovered
          ? SELECTION_COLOR[this.canvasTheme]
          : HANDLE_FILL[this.canvasTheme];
      ctx.fill();
      ctx.strokeStyle = SELECTION_COLOR[this.canvasTheme];
      ctx.lineWidth = 1.5 / zoom;
      ctx.stroke();
    }
    ctx.restore();

    // Where the endpoint will land if released now (a board-space point).
    if (this.anchorPreview) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(
        this.anchorPreview.x,
        this.anchorPreview.y,
        (ANCHOR_RADIUS + 3) / zoom,
        0,
        Math.PI * 2,
      );
      ctx.strokeStyle = SELECTION_COLOR[this.canvasTheme];
      ctx.lineWidth = 1.5 / zoom;
      ctx.stroke();
      ctx.restore();
    }
  }

  private drawPreview(): void {
    if (!this.start || !this.current) return;
    const { ctx } = this;
    const from = this.start;
    const to = this.current;
    const zoom = this.viewport.zoom;

    if (this.mode === 'marquee') {
      const r = normalize(from, to);
      ctx.save();
      ctx.strokeStyle = SELECTION_COLOR[this.canvasTheme];
      ctx.fillStyle = SELECTION_FILL[this.canvasTheme];
      ctx.setLineDash([4 / zoom, 4 / zoom]);
      ctx.lineWidth = 1 / zoom;
      ctx.fillRect(r.x, r.y, r.width, r.height);
      ctx.strokeRect(r.x, r.y, r.width, r.height);
      ctx.restore();
      return;
    }

    if (this.mode !== 'draw') return;

    ctx.save();
    ctx.strokeStyle = PREVIEW_STROKE[this.canvasTheme];
    ctx.setLineDash([4 / zoom, 4 / zoom]);
    ctx.lineWidth = 1 / zoom;
    if (this.tool === 'rectangle') {
      const r = normalize(from, to);
      ctx.strokeRect(r.x, r.y, r.width, r.height);
    } else if (this.tool === 'ellipse') {
      const r = normalize(from, to);
      ctx.beginPath();
      ctx.ellipse(r.x + r.width / 2, r.y + r.height / 2, r.width / 2, r.height / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
    } else if (this.tool === 'line' || this.tool === 'arrow') {
      const snapped = this.resolveDrawConnector(from, to, this.drawShift);
      ctx.beginPath();
      ctx.moveTo(snapped.from.x, snapped.from.y);
      ctx.lineTo(snapped.to.x, snapped.to.y);
      ctx.stroke();
      if (this.tool === 'arrow') {
        ctx.setLineDash([]);
        drawArrowhead(
          ctx,
          snapped.from,
          snapped.to,
          'solid',
          PREVIEW_STROKE[this.canvasTheme],
          10,
        );
      }
    }
    ctx.restore();
  }

  private draw(element: Element): void {
    const ctx = this.ctx;
    ctx.save();
    // Rotate the shape (and its label) about its own centre. Connectors carry
    // their geometry in `points`, so they are never rotated this way.
    const rad = isRotatable(element) ? rotationRad(element) : 0;
    if (rad !== 0) {
      const centre = elementCentre(element);
      ctx.translate(centre.x, centre.y);
      ctx.rotate(rad);
      ctx.translate(-centre.x, -centre.y);
    }
    switch (element.type) {
      case 'rectangle': {
        if (!this.drawExtensionShape(element)) {
          this.fillBox(element);
          ctx.lineWidth = element.stroke?.width ?? 2;
          ctx.strokeStyle = this.themeStroke(element.stroke?.color);
          ctx.strokeRect(element.x, element.y, element.width, element.height);
        }
        if (element.text && !this.isHidingLabel(element.id)) {
          this.drawLabel(element.text, element);
        }
        break;
      }
      case 'ellipse': {
        if (!this.drawExtensionShape(element)) {
          const rx = Math.abs(element.width / 2);
          const ry = Math.abs(element.height / 2);
          ctx.beginPath();
          ctx.ellipse(element.x + element.width / 2, element.y + element.height / 2, rx, ry, 0, 0, Math.PI * 2);
          const color = this.themeFill(element.fill);
          if (color) {
            ctx.fillStyle = color;
            ctx.fill();
          }
          ctx.lineWidth = element.stroke?.width ?? 2;
          ctx.strokeStyle = this.themeStroke(element.stroke?.color);
          ctx.stroke();
        }
        if (element.text && !this.isHidingLabel(element.id)) {
          this.drawLabel(element.text, element);
        }
        break;
      }
      case 'line': {
        const [a, b] = element.points;
        const color = this.themeStroke(element.stroke?.color);
        const width = element.stroke?.width ?? 2;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.lineWidth = width;
        ctx.strokeStyle = color;
        ctx.stroke();
        const size = 8 + width * 2;
        drawArrowhead(ctx, b, a, element.startArrowhead ?? 'none', color, size);
        drawArrowhead(ctx, a, b, element.endArrowhead ?? 'none', color, size);
        if (element.text && !this.isHidingLabel(element.id)) {
          this.drawConnectorLabel(element.text, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
        }
        break;
      }
      case 'text': {
        if (this.isHidingText(element.id)) break;
        const lines = element.text.split('\n');
        const lineHeight = (element.fontSize ?? 20) * TEXT_LINE_HEIGHT;
        const firstBaseline = element.y + (element.baseline ?? element.fontSize ?? 20);
        ctx.fillStyle = element.stroke?.color
          ? transformStroke(element.stroke.color, this.canvasTheme)
          : TEXT_COLOR[this.canvasTheme];
        ctx.font = fontSpec(element.fontWeight, element.fontSize, element.fontFamily);
        ctx.textBaseline = 'alphabetic';
        for (let i = 0; i < lines.length; i++) {
          ctx.fillText(lines[i] ?? '', element.x, firstBaseline + i * lineHeight);
        }
        break;
      }
      case 'freehand':
        break; // deferred in v1
    }
    ctx.restore();
  }

  private fillBox(element: { x: number; y: number; width: number; height: number; fill?: Fill }): void {
    const color = this.themeFill(element.fill);
    if (color) {
      this.ctx.fillStyle = color;
      this.ctx.fillRect(element.x, element.y, element.width, element.height);
    }
  }

  /**
   * Let an extension paint an element's body (fill and outline). Ownership is
   * the element's own `meta.extension`, so a custom look is data rather than
   * tool state: it survives reloads, undo/redo and copy/paste. A renderer that
   * throws falls back to the default body instead of breaking the frame.
   */
  private drawExtensionShape(element: Element): boolean {
    const owner = element.meta?.extension;
    if (typeof owner !== 'string') return false;
    const render = getExtension(owner)?.drawShape;
    if (!render) return false;
    try {
      return render(this.ctx, element, this.toolContext());
    } catch (error) {
      console.error(`extension "${owner}" could not draw element ${element.id}`, error);
      return false;
    }
  }

  private themeFill(fill: Fill | undefined): string | null {
    const color = fillColor(fill);
    return color ? transformFill(color, this.canvasTheme) : null;
  }

  private themeStroke(color: string | undefined): string {
    return transformStroke(color ?? TEXT_COLOR.light, this.canvasTheme);
  }

  private drawConnectorLabel(style: TextStyle, mid: Point): void {
    const ctx = this.ctx;
    const extent = measureText(style);
    const width = extent.width;
    const height = extent.ascent + extent.descent;
    const cx = mid.x;
    const cy = mid.y;
    const pad = 3;
    ctx.save();
    // Paper background so the connector line doesn't run through the text.
    ctx.fillStyle = CANVAS_BACKGROUND[this.canvasTheme];
    ctx.fillRect(cx - width / 2 - pad, cy - height / 2 - pad, width + pad * 2, height + pad * 2);
    ctx.font = fontSpec(style.fontWeight, style.fontSize, style.fontFamily);
    ctx.fillStyle = TEXT_COLOR[this.canvasTheme];
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(style.text, cx, cy);
    ctx.restore();
  }

  private isHidingText(id: string): boolean {
    return !!this.editing && !this.editing.label && this.editing.id === id;
  }

  private isHidingLabel(id: string): boolean {
    return !!this.editing && this.editing.label && this.editing.id === id;
  }

  private drawLabel(style: TextStyle, element: Rectangle | Ellipse): void {
    const ctx = this.ctx;
    const bounds = elementBounds(element);
    const inner = labelInnerBox(element);
    const layout = layoutLabel(style, inner.width, inner.height);
    const blockHeight = layout.lines.length * layout.lineHeight;

    ctx.save();
    // Clip to the shape so an overlong label can never spill onto the canvas.
    ctx.beginPath();
    if (element.type === 'ellipse') {
      ctx.ellipse(
        bounds.x + bounds.width / 2,
        bounds.y + bounds.height / 2,
        bounds.width / 2,
        bounds.height / 2,
        0,
        0,
        Math.PI * 2,
      );
    } else {
      ctx.rect(bounds.x, bounds.y, bounds.width, bounds.height);
    }
    ctx.clip();

    ctx.fillStyle = TEXT_COLOR[this.canvasTheme];
    ctx.font = fontSpec(style.fontWeight, layout.size, style.fontFamily);
    ctx.textAlign = style.horizontalAlign ?? 'center';
    ctx.textBaseline = 'middle';

    const x =
      style.horizontalAlign === 'left'
        ? inner.x
        : style.horizontalAlign === 'right'
          ? inner.x + inner.width
          : inner.x + inner.width / 2;
    const free = inner.height - blockHeight;
    const top =
      style.verticalAlign === 'top'
        ? inner.y
        : style.verticalAlign === 'bottom'
          ? inner.y + free
          : inner.y + free / 2;

    for (let i = 0; i < layout.lines.length; i++) {
      ctx.fillText(layout.lines[i] ?? '', x, top + layout.lineHeight * i + layout.lineHeight / 2);
    }
    ctx.restore();
  }
}

function hitElement(element: Element, p: Point): boolean {
  switch (element.type) {
    case 'rectangle':
    case 'ellipse':
    case 'text': {
      // Test in the element's own frame so a rotated box is hit where it is
      // drawn, not where its unrotated bounds would be.
      const local = isRotatable(element) ? rotatePoint(p, elementCentre(element), -rotationRad(element)) : p;
      const b = elementBounds(element);
      return (
        local.x >= b.x &&
        local.x <= b.x + b.width &&
        local.y >= b.y &&
        local.y <= b.y + b.height
      );
    }
    case 'line': {
      const [a, b] = element.points;
      return distanceToSegment(p, a, b) <= 6;
    }
    case 'freehand':
      return false;
  }
}

function fillColor(fill: Fill | undefined): string | null {
  if (!fill || fill.color === 'transparent') return null;
  return fill.color;
}

function fontSpec(
  weight: TextStyle['fontWeight'],
  size: number | undefined,
  family: string | undefined,
): string {
  const w = weight === 'bold' ? 'bold ' : '';
  return `${w}${size ?? 20}px ${resolveDrawingFont(family)}`;
}
