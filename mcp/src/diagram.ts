/**
 * Semantic diagrams: take nodes and edges, lay them out, and produce native
 * elements with attached connectors.
 *
 * The adapter cannot measure fonts, so node boxes are sized from an estimate —
 * the client re-wraps labels to fit, which is why the boxes are generously
 * padded rather than exact.
 */

import * as anchors from './anchors.js';
import * as shapes from './elements.js';
import type { ElementRecord } from './moriClient.js';

export type DiagramDirection = 'right' | 'down';
export type DiagramShape = 'rectangle' | 'ellipse';

export interface DiagramNodeSpec {
  /** Stable key used by edges (not the element id). */
  key: string;
  label: string;
  shape?: DiagramShape;
}

export interface DiagramEdgeSpec {
  from: string;
  to: string;
  label?: string;
  /** Solid arrowhead at the target; defaults to true. */
  arrow?: boolean;
}

export interface DiagramSpec {
  direction: DiagramDirection;
  nodes: DiagramNodeSpec[];
  edges: DiagramEdgeSpec[];
}

/**
 * The terse authoring form an agent actually writes: labels instead of ids and
 * tuples instead of objects. Everything is optional except meaning.
 */
export interface DiagramInput {
  direction?: DiagramDirection;
  nodes: Array<string | { id?: string; label: string; shape?: DiagramShape }>;
  edges?: Array<string[] | { from: string; to: string; label?: string; arrow?: boolean }>;
}

/** A key derived from a label: `Socket handler` -> `socket-handler`. */
function slugLabel(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || 'node';
}

/**
 * Normalise the terse form into a spec: assign a key to every node and resolve
 * edge endpoints by key first, then by label. Ambiguity is an error with the
 * candidates named — guessing here is what turns a diagram into a mess.
 */
export function normalizeSpec(input: DiagramInput): DiagramSpec {
  const nodes: DiagramNodeSpec[] = [];
  const keys = new Set<string>();
  const keysByLabel = new Map<string, string[]>();

  for (const node of input.nodes) {
    const label = (typeof node === 'string' ? node : node.label).trim();
    if (!label) throw new Error('every node needs a non-empty label');

    const explicit = typeof node === 'string' ? undefined : node.id?.trim();
    let key = explicit || slugLabel(label);
    if (keys.has(key)) {
      if (explicit) throw new Error(`duplicate node id "${key}"`);
      let suffix = 2;
      while (keys.has(`${key}-${suffix}`)) suffix += 1;
      key = `${key}-${suffix}`;
    }
    keys.add(key);
    nodes.push({
      key,
      label,
      shape: typeof node === 'string' ? undefined : node.shape,
    });

    const folded = label.toLowerCase();
    keysByLabel.set(folded, [...(keysByLabel.get(folded) ?? []), key]);
  }

  const resolve = (reference: string): string => {
    const value = reference.trim();
    if (keys.has(value)) return value;
    const matches = keysByLabel.get(value.toLowerCase());
    if (matches?.length === 1) return matches[0]!;
    if (matches && matches.length > 1) {
      throw new Error(
        `edge endpoint "${value}" is ambiguous: ${matches.join(', ')}. ` +
          'Give those nodes distinct ids and use the ids in edges.',
      );
    }
    const known = nodes.map((node) => `"${node.label}"`).join(', ');
    throw new Error(
      `edge endpoint "${value}" matches no node. Nodes are: ${known || '(none)'}.`,
    );
  };

  const edges: DiagramEdgeSpec[] = (input.edges ?? []).map((edge) => {
    if (Array.isArray(edge)) {
      const [from, to, label] = edge;
      if (!from || !to) throw new Error('an edge needs [from, to] and an optional label');
      return { from: resolve(from), to: resolve(to), label: label || undefined };
    }
    if (!edge?.from || !edge?.to) throw new Error('an edge needs from and to');
    return {
      from: resolve(edge.from),
      to: resolve(edge.to),
      label: edge.label,
      arrow: edge.arrow,
    };
  });

  return { direction: input.direction ?? 'right', nodes, edges };
}

export interface DiagramBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DiagramResult {
  elements: ElementRecord[];
  nodes: Map<string, ElementRecord>;
  edges: ElementRecord[];
  bounds: DiagramBounds;
  /** Node keys grouped by rank (layer along the flow), in declaration order. */
  ranks: string[][];
}

const NODE_FONT = 16;
const CHAR_WIDTH = NODE_FONT * 0.58;
const PADDING_X = 18;
const PADDING_Y = 14;
const MIN_WIDTH = 120;
const MIN_HEIGHT = 56;
const RANK_GAP = 90;
const NODE_GAP = 40;

function measureNode(label: string): { width: number; height: number } {
  const lines = label.split('\n');
  const widest = Math.max(1, ...lines.map((line) => line.length));
  const lineHeight = NODE_FONT * 1.35;
  return {
    width: Math.max(MIN_WIDTH, Math.round(widest * CHAR_WIDTH) + PADDING_X * 2),
    height: Math.max(MIN_HEIGHT, Math.round(lines.length * lineHeight) + PADDING_Y * 2),
  };
}

/**
 * Assign each node a rank (a layer along the flow). Longest-path layering over
 * the DAG; nodes caught in a cycle are appended in declaration order so they
 * still land somewhere sensible.
 */
function assignRanks(keys: string[], edges: DiagramEdgeSpec[]): Map<string, number> {
  const rank = new Map(keys.map((key) => [key, 0]));
  const indegree = new Map(keys.map((key) => [key, 0]));
  const outgoing = new Map<string, string[]>(keys.map((key) => [key, []]));

  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    if (!rank.has(edge.from) || !rank.has(edge.to)) continue;
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
    outgoing.get(edge.from)?.push(edge.to);
  }

  const queue = keys.filter((key) => (indegree.get(key) ?? 0) === 0);
  const placed = new Set<string>();
  while (queue.length > 0) {
    const key = queue.shift();
    if (!key) break;
    placed.add(key);
    for (const next of outgoing.get(key) ?? []) {
      rank.set(next, Math.max(rank.get(next) ?? 0, (rank.get(key) ?? 0) + 1));
      indegree.set(next, (indegree.get(next) ?? 1) - 1);
      if ((indegree.get(next) ?? 0) === 0) queue.push(next);
    }
  }

  let fallback = 0;
  for (const value of rank.values()) fallback = Math.max(fallback, value);
  fallback += 1;
  for (const key of keys) {
    if (!placed.has(key)) {
      rank.set(key, fallback);
      fallback += 1;
    }
  }
  return rank;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Lay out and build elements for a diagram, with its top-left at `origin`. */
export function buildDiagram(
  spec: DiagramSpec,
  origin: { x: number; y: number },
): DiagramResult {
  if (spec.nodes.length === 0) throw new Error('a diagram needs at least one node');
  const seen = new Set<string>();
  for (const node of spec.nodes) {
    if (seen.has(node.key)) throw new Error(`duplicate node id "${node.key}"`);
    seen.add(node.key);
  }
  for (const edge of spec.edges) {
    if (!seen.has(edge.from) || !seen.has(edge.to)) {
      throw new Error(`edge references an unknown node: ${edge.from} -> ${edge.to}`);
    }
  }

  const keys = spec.nodes.map((node) => node.key);
  const rank = assignRanks(keys, spec.edges);
  const sizes = new Map(spec.nodes.map((node) => [node.key, measureNode(node.label)]));

  // Group by rank, preserving declaration order within a rank.
  const lanes = new Map<number, string[]>();
  for (const node of spec.nodes) {
    const value = rank.get(node.key) ?? 0;
    const lane = lanes.get(value) ?? [];
    lane.push(node.key);
    lanes.set(value, lane);
  }
  const orderedRanks = [...lanes.keys()].sort((a, b) => a - b);

  // Place each rank along the flow axis, centred on a shared cross axis.
  const boxes = new Map<string, Box>();
  let main = 0;
  for (const value of orderedRanks) {
    const lane = lanes.get(value) ?? [];
    const mainSize = Math.max(
      ...lane.map((key) => {
        const size = sizes.get(key);
        if (!size) return MIN_WIDTH;
        return spec.direction === 'right' ? size.width : size.height;
      }),
    );
    const crossExtent =
      lane.reduce((sum, key) => {
        const size = sizes.get(key);
        if (!size) return sum;
        return sum + (spec.direction === 'right' ? size.height : size.width);
      }, 0) +
      NODE_GAP * (lane.length - 1);
    let cross = -crossExtent / 2;

    for (const key of lane) {
      const size = sizes.get(key);
      if (!size) continue;
      if (spec.direction === 'right') {
        boxes.set(key, { x: main, y: cross, width: size.width, height: size.height });
        cross += size.height + NODE_GAP;
      } else {
        boxes.set(key, { x: cross, y: main, width: size.width, height: size.height });
        cross += size.width + NODE_GAP;
      }
    }
    main += mainSize + RANK_GAP;
  }

  // Normalise so the diagram's top-left sits at the requested origin.
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const box of boxes.values()) {
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + box.width);
    maxY = Math.max(maxY, box.y + box.height);
  }
  const offsetX = Math.round(origin.x - minX);
  const offsetY = Math.round(origin.y - minY);
  for (const [key, box] of boxes) {
    boxes.set(key, { ...box, x: box.x + offsetX, y: box.y + offsetY });
  }

  const nodes = new Map<string, ElementRecord>();
  for (const node of spec.nodes) {
    const box = boxes.get(node.key);
    if (!box) continue;
    const create = node.shape === 'ellipse' ? shapes.ellipse : shapes.rectangle;
    nodes.set(
      node.key,
      create({
        x: Math.round(box.x),
        y: Math.round(box.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
        text: node.label,
      }),
    );
  }

  const edges: ElementRecord[] = [];
  for (const edge of spec.edges) {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    const fromBox = boxes.get(edge.from);
    const toBox = boxes.get(edge.to);
    if (!from || !to || !fromBox || !toBox) continue;

    const line = shapes.line({
      fromX: fromBox.x + fromBox.width / 2,
      fromY: fromBox.y + fromBox.height / 2,
      toX: toBox.x + toBox.width / 2,
      toY: toBox.y + toBox.height / 2,
      arrow: edge.arrow !== false,
      label: edge.label,
    });

    const forward = (rank.get(edge.to) ?? 0) > (rank.get(edge.from) ?? 0);
    if (forward && spec.direction === 'right') {
      anchors.bindEnd(line, from, 'start', 'right');
      anchors.bindEnd(line, to, 'end', 'left');
    } else if (forward) {
      anchors.bindEnd(line, from, 'start', 'bottom');
      anchors.bindEnd(line, to, 'end', 'top');
    } else {
      // Back edges and same-rank pairs: let the auto rule pick the outline point.
      anchors.bindEnd(line, from, 'start');
      anchors.bindEnd(line, to, 'end');
    }
    edges.push(line);
  }

  return {
    elements: [...nodes.values(), ...edges],
    nodes,
    edges,
    ranks: orderedRanks.map((value) => lanes.get(value) ?? []),
    bounds: {
      x: Math.round(origin.x),
      y: Math.round(origin.y),
      width: Math.round(maxX - minX),
      height: Math.round(maxY - minY),
    },
  };
}
