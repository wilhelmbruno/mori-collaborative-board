/**
 * Board document model.
 *
 * Types that mirror the native board JSON format described in
 * `docs/architecture/board-format.md`. Field names use camelCase to match the
 * on-disk JSON.
 */

/** A stable, unique element/group id. */
export type Id = string;

/**
 * Extension-owned element metadata, persisted verbatim by the server. By
 * convention `meta.extension` names the extension that owns the element's
 * appearance (it may render the element itself).
 */
export type ElementMeta = Record<string, unknown>;

/** A 2D point in board coordinates. */
export interface Point {
  x: number;
  y: number;
}

/** Stroke style for an element's outline. */
export interface Stroke {
  /** Color as `#RRGGBB` or `#RRGGBBAA`. */
  color: string;
  /** Stroke width in pixels. */
  width: number;
  /** Opacity in `0..1`. */
  opacity: number;
}

/** Fill style for an element's interior. */
export interface Fill {
  /** Fill color; `"transparent"` means no fill. */
  color: string;
  /** Opacity in `0..1`. */
  opacity: number;
}

export type FontWeight = 'normal' | 'bold';
export type HorizontalAlign = 'left' | 'center' | 'right';
export type VerticalAlign = 'top' | 'middle' | 'bottom';

/** Text content, either a standalone text element or an embedded label. */
export interface TextStyle {
  text: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: FontWeight;
  /** Offset (px) from the box top to the first baseline. */
  baseline?: number;
  horizontalAlign?: HorizontalAlign;
  verticalAlign?: VerticalAlign;
}

/** Arrowhead style on a connector endpoint. */
export type Arrowhead = 'none' | 'solid' | 'open' | 'diamond' | 'circle';

/**
 * A connector endpoint attached to another element.
 *
 * The endpoint's `points` entry stays the source of truth for geometry; the
 * binding is resolved whenever the target changes (the client recomputes the
 * point on the target). Precedence: `anchor` (an exact spot) beats `side` (an
 * edge or the center), which beats the default "auto" behaviour.
 */
export interface ConnectorBinding {
  /** Id of the element this endpoint is attached to. */
  elementId: Id;
  /**
   * Which edge of the target to attach to: the midpoint of that edge, exactly
   * where the anchor handle is shown. `center` (or no `side` at all) aims at the
   * target's center while keeping the endpoint on the outline.
   */
  side?: ConnectorSide;
  /**
   * Exact attachment point, normalized to the target's bounding box (`0..1` on
   * each axis). Set when the endpoint is pinned to a specific spot on the edge;
   * takes precedence over `side`.
   */
  anchor?: Point;
}

/** Fixed attachment sides; absence of a side means automatic. */
export type ConnectorSide = 'top' | 'right' | 'bottom' | 'left' | 'center';

/** A board document (the full serialized drawing). */
export interface Board {
  $schema: string;
  type: 'mori.board';
  version: number;
  id: Id;
  title: string;
  createdAt: string;
  updatedAt: string;
  elements: Element[];
  groups?: Group[];
}

/** A group definition. Flat and non-hierarchical. */
export interface Group {
  id: Id;
  label?: string;
}

/** Fields common to every element. */
export interface ElementBase {
  id: Id;
  rotation?: number;
  stroke?: Stroke;
  fill?: Fill;
  text?: TextStyle;
  groupId?: Id;
  /**
   * Opaque, extension-owned metadata. Mori stores and returns it verbatim and
   * never interprets it; see `docs/extensions.md`.
   */
  meta?: ElementMeta;
}

/** Geometry shared by bounding-box shapes. */
export interface Bounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Rectangle extends ElementBase, Bounds {
  type: 'rectangle';
}

export interface Ellipse extends ElementBase, Bounds {
  type: 'ellipse';
}

export interface Line extends ElementBase {
  type: 'line';
  /** Exactly two points: start and end. */
  points: [Point, Point];
  /** Attach the start point to another element; absent means a free end. */
  startBinding?: ConnectorBinding;
  /** Attach the end point to another element; absent means a free end. */
  endBinding?: ConnectorBinding;
  startArrowhead?: Arrowhead;
  endArrowhead?: Arrowhead;
}

export interface Text extends Omit<ElementBase, 'text'> {
  type: 'text';
  /** Top-left corner of the bounding box. */
  x: number;
  y: number;
  width?: number;
  height?: number;
  /** The text content itself. */
  text: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: FontWeight;
  baseline?: number;
  horizontalAlign?: HorizontalAlign;
  verticalAlign?: VerticalAlign;
}

/** A freehand stroke. Deferred to a later phase. */
export interface Freehand extends ElementBase {
  type: 'freehand';
  /** Two or more points. */
  points: Point[];
  smooth?: boolean;
}

export type Element = Rectangle | Ellipse | Line | Text | Freehand;
