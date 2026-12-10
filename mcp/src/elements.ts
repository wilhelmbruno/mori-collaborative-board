/** Builders for native Mori board elements (camelCase JSON). */

import { randomUUID } from 'node:crypto';

import type { ElementRecord } from './moriClient.js';

export const DRAWING_FONT = 'Comic Relief';

const DEFAULT_STROKE = { color: '#1e1e1e', width: 2, opacity: 1 };
const DEFAULT_FILL = { color: 'transparent', opacity: 1 };

export interface BoxArgs {
  x: number;
  y: number;
  width: number;
  height: number;
  text?: string;
  strokeColor?: string;
  fillColor?: string;
}

function label(text: string, centered: boolean): ElementRecord {
  return {
    text,
    fontFamily: DRAWING_FONT,
    fontSize: centered ? 16 : 20,
    horizontalAlign: centered ? 'center' : 'left',
    verticalAlign: centered ? 'middle' : 'top',
  };
}

/** A centered label style, as the client writes it for shapes and connectors. */
export function labelStyle(text: string, centered = true): ElementRecord {
  return label(text, centered);
}

function box(
  type: 'rectangle' | 'ellipse',
  args: BoxArgs,
): ElementRecord {
  return {
    id: randomUUID(),
    type,
    x: args.x,
    y: args.y,
    width: args.width,
    height: args.height,
    stroke: { ...DEFAULT_STROKE, color: args.strokeColor ?? DEFAULT_STROKE.color },
    fill: { ...DEFAULT_FILL, color: args.fillColor ?? DEFAULT_FILL.color },
    ...(args.text ? { text: label(args.text, true) } : {}),
  };
}

export function rectangle(args: BoxArgs): ElementRecord {
  return box('rectangle', args);
}

export function ellipse(args: BoxArgs): ElementRecord {
  return box('ellipse', args);
}

export interface LineArgs {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  arrow?: boolean;
  startArrowhead?: string;
  endArrowhead?: string;
  label?: string;
  strokeColor?: string;
}

export function line(args: LineArgs): ElementRecord {
  return {
    id: randomUUID(),
    type: 'line',
    points: [
      { x: args.fromX, y: args.fromY },
      { x: args.toX, y: args.toY },
    ],
    stroke: { ...DEFAULT_STROKE, color: args.strokeColor ?? DEFAULT_STROKE.color },
    startArrowhead: args.startArrowhead ?? 'none',
    endArrowhead: args.endArrowhead ?? (args.arrow === false ? 'none' : 'solid'),
    ...(args.label ? { text: label(args.label, true) } : {}),
  };
}

export interface TextArgs {
  x: number;
  y: number;
  text: string;
  fontSize?: number;
}

export function text(args: TextArgs): ElementRecord {
  return {
    id: randomUUID(),
    type: 'text',
    x: args.x,
    y: args.y,
    text: args.text,
    fontFamily: DRAWING_FONT,
    fontSize: args.fontSize ?? 20,
    horizontalAlign: 'left',
    verticalAlign: 'top',
  };
}

/** Top-left of an element's bounding box (for absolute moves). */
export function elementOrigin(element: ElementRecord): { x: number; y: number } {
  if (Array.isArray(element.points) && element.points.length > 0) {
    const points = element.points as Array<{ x: number; y: number }>;
    return {
      x: Math.min(...points.map((point) => point.x)),
      y: Math.min(...points.map((point) => point.y)),
    };
  }
  return { x: Number(element.x ?? 0), y: Number(element.y ?? 0) };
}

/** Translate an element in place by (dx, dy), handling connectors. */
export function translate(element: ElementRecord, dx: number, dy: number): void {
  if (Array.isArray(element.points)) {
    element.points = (element.points as Array<{ x: number; y: number }>).map((point) => ({
      x: point.x + dx,
      y: point.y + dy,
    }));
    return;
  }
  element.x = Number(element.x ?? 0) + dx;
  element.y = Number(element.y ?? 0) + dy;
}
