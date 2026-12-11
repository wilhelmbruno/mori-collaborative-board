/**
 * Semantic diagrams: take nodes and edges, lay them out, and produce native
 * elements with attached connectors.
 *
 * The adapter cannot measure fonts, so node boxes are sized from an estimate —
 * the client re-wraps labels to fit, which is why the boxes are generously
 * padded rather than exact.
 */

import { createHash } from 'node:crypto';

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

/**
 * A named group of nodes. Mori groups are flat (one group id per element), so a
 * container gives its member nodes their own group id and adds a visible label
 * above their bounding box. A node belongs to at most one container.
 */
export interface DiagramContainerSpec {
  /** Stable key (not the group id); survives a label change. */
  key: string;
  label: string;
  /** Member node keys, in declaration order. */
  nodes: string[];
}

export interface DiagramSpec {
  direction: DiagramDirection;
  nodes: DiagramNodeSpec[];
  edges: DiagramEdgeSpec[];
  containers: DiagramContainerSpec[];
}

/**
 * The terse authoring form an agent actually writes: labels instead of ids and
 * tuples instead of objects. Everything is optional except meaning.
 */
export interface DiagramInput {
  direction?: DiagramDirection;
  nodes: Array<string | { id?: string; label: string; shape?: DiagramShape }>;
  edges?: Array<string[] | { from: string; to: string; label?: string; arrow?: boolean }>;
  containers?: Array<{ id?: string; label: string; nodes: string[] }>;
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

/** Human-facing label of an element: standalone text, or an embedded label. */
export function elementLabel(element: ElementRecord): string | null {
  const raw = element.text;
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && typeof raw.text === 'string') return raw.text;
  return null;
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

  const containers: DiagramContainerSpec[] = [];
  const containerKeys = new Set<string>();
  const containerLabels = new Set<string>();
  const containerOf = new Map<string, string>();
  for (const container of input.containers ?? []) {
    const label = container.label.trim();
    if (!label) throw new Error('every container needs a non-empty label');
    const folded = label.toLowerCase();
    if (containerLabels.has(folded)) throw new Error(`duplicate container label "${label}"`);
    containerLabels.add(folded);

    const explicit = container.id?.trim();
    let key = explicit || slugLabel(label);
    if (containerKeys.has(key)) {
      if (explicit) throw new Error(`duplicate container id "${key}"`);
      let suffix = 2;
      while (containerKeys.has(`${key}-${suffix}`)) suffix += 1;
      key = `${key}-${suffix}`;
    }
    containerKeys.add(key);

    const members: string[] = [];
    for (const reference of container.nodes ?? []) {
      const nodeKey = resolve(reference);
      const previous = containerOf.get(nodeKey);
      if (previous && previous !== key) {
        throw new Error(
          `node "${reference}" is in more than one container ("${previous}", "${key}")`,
        );
      }
      if (!members.includes(nodeKey)) members.push(nodeKey);
      containerOf.set(nodeKey, key);
    }
    if (members.length === 0) {
      throw new Error(`container "${label}" needs at least one node`);
    }
    containers.push({ key, label, nodes: members });
  }

  return { direction: input.direction ?? 'right', nodes, edges, containers };
}

export interface DiagramBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const DIAGRAM_META_ID = 'diagramId';
export const CONTAINER_META_KEY = 'diagramContainerKey';
export const CONTAINER_META_LABEL = 'diagramContainerLabel';
export const CONTAINER_LABEL_KIND = 'diagram-container-label';

export interface DiagramContainerResult {
  key: string;
  label: string;
  groupId: string;
  labelElement: ElementRecord;
  nodes: string[];
}

export interface DiagramResult {
  elements: ElementRecord[];
  nodes: Map<string, ElementRecord>;
  edges: ElementRecord[];
  containers: Map<string, DiagramContainerResult>;
  bounds: DiagramBounds;
  /** Node keys grouped by rank (layer along the flow), in layout order. */
  ranks: string[][];
}

const NODE_FONT = 16;
const CHAR_WIDTH = NODE_FONT * 0.58;
const PADDING_X = 18;
const PADDING_Y = 14;
const MIN_WIDTH = 120;
const MIN_HEIGHT = 56;
const RANK_GAP_RIGHT = 140;
const RANK_GAP_DOWN = 90;
const NODE_GAP = 72;
const LABEL_PADDING = 14;

function measureNode(label: string): { width: number; height: number } {
  const lines = label.split('\n');
  const widest = Math.max(1, ...lines.map((line) => line.length));
  const lineHeight = NODE_FONT * 1.35;
  return {
    width: Math.max(MIN_WIDTH, Math.round(widest * CHAR_WIDTH) + PADDING_X * 2),
    height: Math.max(MIN_HEIGHT, Math.round(lines.length * lineHeight) + PADDING_Y * 2),
  };
}

/** Connector labels use the same drawing font, one line, centred on the line. */
function measureLabel(label?: string): { width: number; height: number } {
  if (!label) return { width: 0, height: 0 };
  return {
    width: Math.round(label.length * CHAR_WIDTH) + LABEL_PADDING * 2,
    height: Math.round(NODE_FONT * 1.35) + LABEL_PADDING * 2,
  };
}

/**
 * Space ranks and cross-axis lanes so a connector label fits in the gap it is
 * drawn across instead of spilling into the neighbouring node.
 */
function layoutSpacing(spec: DiagramSpec): { rankGap: number; nodeGap: number } {
  let labelWidth = 0;
  let labelHeight = 0;
  for (const edge of spec.edges) {
    const measured = measureLabel(edge.label);
    labelWidth = Math.max(labelWidth, measured.width);
    labelHeight = Math.max(labelHeight, measured.height);
  }

  if (spec.direction === 'right') {
    return {
      rankGap: Math.max(RANK_GAP_RIGHT, labelWidth),
      nodeGap: Math.max(NODE_GAP, labelHeight),
    };
  }
  return {
    rankGap: Math.max(RANK_GAP_DOWN, labelHeight),
    nodeGap: Math.max(NODE_GAP, labelWidth),
  };
}

/**
 * Reorder each rank by the average position of its neighbours in adjacent
 * ranks. A few down/up sweeps reduce crossings without changing rank membership.
 */
function orderLanesByBarycenter(
  lanes: Map<number, string[]>,
  orderedRanks: number[],
  edges: DiagramEdgeSpec[],
  rank: Map<string, number>,
): void {
  if (orderedRanks.length < 2) return;

  const positions = new Map<string, number>();
  const updatePositions = (): void => {
    for (const value of orderedRanks) {
      const lane = lanes.get(value) ?? [];
      lane.forEach((key, index) => positions.set(key, index));
    }
  };
  updatePositions();

  const neighbours = new Map<string, Set<string>>();
  const addNeighbour = (a: string, b: string): void => {
    const set = neighbours.get(a) ?? new Set<string>();
    set.add(b);
    neighbours.set(a, set);
  };
  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    const fromRank = rank.get(edge.from);
    const toRank = rank.get(edge.to);
    if (fromRank === undefined || toRank === undefined) continue;
    if (Math.abs(fromRank - toRank) !== 1) continue;
    addNeighbour(edge.from, edge.to);
    addNeighbour(edge.to, edge.from);
  }

  const barycenter = (key: string): number => {
    const values = [...(neighbours.get(key) ?? [])]
      .map((neighbour) => positions.get(neighbour))
      .filter((value): value is number => value !== undefined);
    if (values.length === 0) return positions.get(key) ?? 0;
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  };

  const sweep = (values: number[]): void => {
    for (const value of values) {
      const lane = lanes.get(value);
      if (!lane || lane.length < 2) continue;
      const previous = new Map(lane.map((key, index) => [key, index]));
      lane.sort((a, b) => {
        const delta = barycenter(a) - barycenter(b);
        if (Math.abs(delta) > 1e-9) return delta;
        return (previous.get(a) ?? 0) - (previous.get(b) ?? 0);
      });
      lane.forEach((key, index) => positions.set(key, index));
    }
  };

  for (let pass = 0; pass < 4; pass += 1) {
    sweep(orderedRanks);
    sweep([...orderedRanks].reverse());
  }
}

/** Spread endpoints that share one side of a shape across that side. */
function fanPosition(index: number, count: number): number {
  if (count <= 1) return 0.5;
  const margin = 0.2;
  return margin + ((1 - margin * 2) * index) / (count - 1);
}

/** A normalized point on `side`, projected onto the ellipse curve when needed. */
function fanAnchor(
  side: 'top' | 'right' | 'bottom' | 'left',
  position: number,
  shape?: DiagramShape,
): { x: number; y: number } {
  if (shape === 'ellipse') {
    const center =
      side === 'right'
        ? 0
        : side === 'bottom'
          ? Math.PI / 2
          : side === 'left'
            ? Math.PI
            : -Math.PI / 2;
    const angle = center + (position - 0.5) * (Math.PI / 2);
    return {
      x: 0.5 + 0.5 * Math.cos(angle),
      y: 0.5 + 0.5 * Math.sin(angle),
    };
  }
  return side === 'right'
    ? { x: 1, y: position }
    : side === 'left'
      ? { x: 0, y: position }
      : side === 'bottom'
        ? { x: position, y: 1 }
        : { x: position, y: 0 };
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

  const containerOf = new Map<string, DiagramContainerSpec>();
  for (const container of spec.containers) {
    if (container.nodes.length === 0) {
      throw new Error(`container "${container.label}" needs at least one node`);
    }
    for (const key of container.nodes) {
      if (!seen.has(key)) {
        throw new Error(
          `container "${container.label}" references an unknown node: ${key}`,
        );
      }
      if (containerOf.has(key)) {
        throw new Error(
          `node "${key}" is in more than one container ` +
            `("${containerOf.get(key)?.label}", "${container.label}")`,
        );
      }
      containerOf.set(key, container);
    }
  }

  const keys = spec.nodes.map((node) => node.key);
  const nodeByKey = new Map(spec.nodes.map((node) => [node.key, node]));
  const rank = assignRanks(keys, spec.edges);
  const sizes = new Map(spec.nodes.map((node) => [node.key, measureNode(node.label)]));

  // Group by rank, then reorder within each rank to reduce crossings.
  const lanes = new Map<number, string[]>();
  for (const node of spec.nodes) {
    const value = rank.get(node.key) ?? 0;
    const lane = lanes.get(value) ?? [];
    lane.push(node.key);
    lanes.set(value, lane);
  }
  const orderedRanks = [...lanes.keys()].sort((a, b) => a - b);
  orderLanesByBarycenter(lanes, orderedRanks, spec.edges, rank);

  const spacing = layoutSpacing(spec);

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
      spacing.nodeGap * (lane.length - 1);
    let cross = -crossExtent / 2;

    for (const key of lane) {
      const size = sizes.get(key);
      if (!size) continue;
      if (spec.direction === 'right') {
        boxes.set(key, { x: main, y: cross, width: size.width, height: size.height });
        cross += size.height + spacing.nodeGap;
      } else {
        boxes.set(key, { x: cross, y: main, width: size.width, height: size.height });
        cross += size.width + spacing.nodeGap;
      }
    }
    main += mainSize + spacing.rankGap;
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
  const width = maxX - minX;
  const height = maxY - minY;
  for (const [key, box] of boxes) {
    boxes.set(key, { ...box, x: box.x + offsetX, y: box.y + offsetY });
  }
  minX = origin.x;
  minY = origin.y;
  maxX = origin.x + width;
  maxY = origin.y + height;

  const nodes = new Map<string, ElementRecord>();
  for (const node of spec.nodes) {
    const box = boxes.get(node.key);
    if (!box) continue;
    const create = node.shape === 'ellipse' ? shapes.ellipse : shapes.rectangle;
    const element = create({
      x: Math.round(box.x),
      y: Math.round(box.y),
      width: Math.round(box.width),
      height: Math.round(box.height),
      text: node.label,
    });
    const container = containerOf.get(node.key);
    if (container) {
      element.meta = {
        ...(element.meta ?? {}),
        [CONTAINER_META_KEY]: container.key,
        [CONTAINER_META_LABEL]: container.label,
      };
    }
    nodes.set(node.key, element);
  }

  // A container is a group plus a visible label. The label is a text element
  // above the member boxes, grouped with them so selecting the group includes it.
  const containers = new Map<string, DiagramContainerResult>();
  const containerLabels: ElementRecord[] = [];
  for (const container of spec.containers) {
    const memberBoxes = container.nodes
      .map((key) => boxes.get(key))
      .filter((box): box is Box => !!box);
    if (memberBoxes.length === 0) continue;
    const left = Math.min(...memberBoxes.map((box) => box.x));
    const top = Math.min(...memberBoxes.map((box) => box.y));
    const labelElement = shapes.text({
      x: Math.round(left),
      y: Math.round(top - 30),
      text: container.label,
      fontSize: 18,
    });
    labelElement.meta = {
      ...(labelElement.meta ?? {}),
      [CONTAINER_META_KEY]: container.key,
      [CONTAINER_META_LABEL]: container.label,
      kind: CONTAINER_LABEL_KIND,
    };
    containerLabels.push(labelElement);
    containers.set(container.key, {
      key: container.key,
      label: container.label,
      groupId: '',
      labelElement,
      nodes: [...container.nodes],
    });

    const labelBounds = anchors.elementBounds(labelElement);
    if (labelBounds) {
      minX = Math.min(minX, labelBounds.x);
      minY = Math.min(minY, labelBounds.y);
      maxX = Math.max(maxX, labelBounds.x + labelBounds.width);
      maxY = Math.max(maxY, labelBounds.y + labelBounds.height);
    }
  }

  type EdgeSide = 'top' | 'right' | 'bottom' | 'left';
  interface EdgePlan {
    startSide?: EdgeSide;
    endSide?: EdgeSide;
  }
  interface SideEndpoint {
    edgeIndex: number;
    end: 'start' | 'end';
    nodeKey: string;
    shape?: DiagramShape;
    otherBox: Box;
  }

  // Forward edges use the facing sides. Edges that share a side are fanned out
  // along that side so they do not leave (or arrive at) the exact same point.
  const plans: EdgePlan[] = spec.edges.map((edge) => {
    const forward = (rank.get(edge.to) ?? 0) > (rank.get(edge.from) ?? 0);
    if (!forward) return {};
    return spec.direction === 'right'
      ? { startSide: 'right', endSide: 'left' }
      : { startSide: 'bottom', endSide: 'top' };
  });

  const sideGroups = new Map<string, SideEndpoint[]>();
  const addEndpoint = (nodeKey: string, side: EdgeSide, endpoint: SideEndpoint): void => {
    const groupKey = `${nodeKey}:${side}`;
    const group = sideGroups.get(groupKey) ?? [];
    group.push(endpoint);
    sideGroups.set(groupKey, group);
  };
  plans.forEach((plan, edgeIndex) => {
    const edge = spec.edges[edgeIndex];
    if (!edge) return;
    const fromBox = boxes.get(edge.from);
    const toBox = boxes.get(edge.to);
    if (!fromBox || !toBox) return;
    if (plan.startSide) {
      addEndpoint(edge.from, plan.startSide, {
        edgeIndex,
        end: 'start',
        nodeKey: edge.from,
        shape: nodeByKey.get(edge.from)?.shape,
        otherBox: toBox,
      });
    }
    if (plan.endSide) {
      addEndpoint(edge.to, plan.endSide, {
        edgeIndex,
        end: 'end',
        nodeKey: edge.to,
        shape: nodeByKey.get(edge.to)?.shape,
        otherBox: fromBox,
      });
    }
  });

  const endpointAnchors = new Map<string, { x: number; y: number }>();
  for (const [groupKey, endpoints] of sideGroups) {
    if (endpoints.length < 2) continue;
    const side = groupKey.slice(groupKey.lastIndexOf(':') + 1) as EdgeSide;
    const horizontal = side === 'top' || side === 'bottom';
    const sorted = [...endpoints].sort((a, b) => {
      const aCross = horizontal
        ? a.otherBox.x + a.otherBox.width / 2
        : a.otherBox.y + a.otherBox.height / 2;
      const bCross = horizontal
        ? b.otherBox.x + b.otherBox.width / 2
        : b.otherBox.y + b.otherBox.height / 2;
      return aCross - bCross || a.edgeIndex - b.edgeIndex;
    });
    sorted.forEach((endpoint, index) => {
      const position = fanPosition(index, sorted.length);
      endpointAnchors.set(
        `${endpoint.edgeIndex}:${endpoint.end}`,
        fanAnchor(side, position, endpoint.shape),
      );
    });
  }

  const edges: ElementRecord[] = [];
  spec.edges.forEach((edge, edgeIndex) => {
    const from = nodes.get(edge.from);
    const to = nodes.get(edge.to);
    const fromBox = boxes.get(edge.from);
    const toBox = boxes.get(edge.to);
    if (!from || !to || !fromBox || !toBox) return;

    const line = shapes.line({
      fromX: fromBox.x + fromBox.width / 2,
      fromY: fromBox.y + fromBox.height / 2,
      toX: toBox.x + toBox.width / 2,
      toY: toBox.y + toBox.height / 2,
      arrow: edge.arrow !== false,
      label: edge.label,
    });

    const plan = plans[edgeIndex] ?? {};
    if (plan.startSide) {
      anchors.bindEnd(
        line,
        from,
        'start',
        plan.startSide,
        endpointAnchors.get(`${edgeIndex}:start`),
      );
    } else {
      anchors.bindEnd(line, from, 'start');
    }
    if (plan.endSide) {
      anchors.bindEnd(
        line,
        to,
        'end',
        plan.endSide,
        endpointAnchors.get(`${edgeIndex}:end`),
      );
    } else {
      anchors.bindEnd(line, to, 'end');
    }
    edges.push(line);
  });

  return {
    elements: [...nodes.values(), ...containerLabels, ...edges],
    nodes,
    edges,
    containers,
    ranks: orderedRanks.map((value) => lanes.get(value) ?? []),
    bounds: {
      x: Math.round(minX),
      y: Math.round(minY),
      width: Math.round(maxX - minX),
      height: Math.round(maxY - minY),
    },
  };
}

/* --------------------------- element identity --------------------------- */

/**
 * Fixed namespace for deterministic element ids. The same diagram + key always
 * produces the same element id, so regenerating or editing a diagram keeps
 * element identity: selections, attachments and a human's undo history survive,
 * and unchanged elements are simply not rewritten.
 */
const NAMESPACE = '8f0d6a52-0c4b-4f3e-9a1e-5f0b8d2c7e14';

/** RFC 4122 version 5 (SHA-1) UUID from the fixed Mori namespace. */
function uuidV5(name: string): string {
  const namespace = Buffer.from(NAMESPACE.replace(/-/g, ''), 'hex');
  const hash = createHash('sha1')
    .update(Buffer.concat([namespace, Buffer.from(name, 'utf8')]))
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Deterministic id for a node or edge of a diagram. */
export function stableElementId(diagramId: string, key: string): string {
  return uuidV5(`${diagramId}/${key}`);
}

/** Deterministic group id for a semantic container. */
export function containerGroupId(diagramId: string, key: string): string {
  return stableElementId(diagramId, `container:${key}`);
}

/**
 * Give a built diagram deterministic ids and record each node's key in its
 * `meta` so the diagram can be reconstructed later. Node bindings are remapped
 * from the ids `buildDiagram` minted to the stable ones.
 */
export function assignStableIds(
  result: DiagramResult,
  spec: DiagramSpec,
  diagramId: string,
): void {
  const remap = new Map<string, string>();
  const containerByNode = new Map<string, DiagramContainerSpec>();
  for (const container of spec.containers) {
    for (const key of container.nodes) containerByNode.set(key, container);
  }
  for (const [key, element] of result.nodes) {
    const stable = stableElementId(diagramId, `node:${key}`);
    remap.set(element.id as string, stable);
    element.id = stable;
    const container = containerByNode.get(key);
    element.meta = {
      ...(element.meta ?? {}),
      [DIAGRAM_META_ID]: diagramId,
      diagramKey: key,
      ...(container
        ? {
            [CONTAINER_META_KEY]: container.key,
            [CONTAINER_META_LABEL]: container.label,
          }
        : {}),
    };
    if (container) {
      element.groupId = containerGroupId(diagramId, container.key);
    }
  }

  for (const container of spec.containers) {
    const info = result.containers.get(container.key);
    if (!info) continue;
    info.groupId = containerGroupId(diagramId, container.key);
    info.labelElement.id = stableElementId(diagramId, `container:${container.key}:label`);
    info.labelElement.groupId = info.groupId;
    info.labelElement.meta = {
      ...(info.labelElement.meta ?? {}),
      [DIAGRAM_META_ID]: diagramId,
      [CONTAINER_META_KEY]: container.key,
      [CONTAINER_META_LABEL]: container.label,
      kind: CONTAINER_LABEL_KIND,
    };
  }

  const seen = new Map<string, number>();
  result.edges.forEach((element, index) => {
    const edge = spec.edges[index];
    if (!edge) return;
    const base = `edge:${edge.from}->${edge.to}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    element.id = stableElementId(diagramId, count === 1 ? base : `${base}#${count}`);
    element.meta = { ...(element.meta ?? {}), [DIAGRAM_META_ID]: diagramId };
    const start = element.startBinding?.elementId as string | undefined;
    if (start && remap.has(start)) element.startBinding!.elementId = remap.get(start)!;
    const end = element.endBinding?.elementId as string | undefined;
    if (end && remap.has(end)) element.endBinding!.elementId = remap.get(end)!;
  });
}

/* ------------------------- reconstruct and patch ------------------------ */

/** Which way the flow runs, from the rank positions of an existing diagram. */
function inferDirection(
  nodes: DiagramNodeSpec[],
  edges: DiagramEdgeSpec[],
  centers: Map<string, { x: number; y: number }>,
): DiagramDirection {
  const rank = assignRanks(
    nodes.map((node) => node.key),
    edges,
  );
  const values = [...new Set(rank.values())].sort((a, b) => a - b);
  if (values.length < 2) return 'right';

  const centroid = (value: number): { x: number; y: number } | null => {
    const keys = nodes.filter((node) => rank.get(node.key) === value).map((node) => node.key);
    const points = keys.map((key) => centers.get(key)).filter((point): point is { x: number; y: number } => !!point);
    if (points.length === 0) return null;
    return {
      x: points.reduce((sum, point) => sum + point.x, 0) / points.length,
      y: points.reduce((sum, point) => sum + point.y, 0) / points.length,
    };
  };

  const first = centroid(values[0]!);
  const second = centroid(values[1]!);
  if (!first || !second) return 'right';
  return Math.abs(second.x - first.x) >= Math.abs(second.y - first.y) ? 'right' : 'down';
}

/**
 * Rebuild a spec from the elements of an existing diagram. Node keys come from
 * `meta.diagramKey` when present, otherwise from the label — so diagrams made by
 * an older adapter can still be edited. Edges are matched through their
 * bindings; a detached or freehand line is not part of the managed diagram.
 */
export function specFromElements(elements: ElementRecord[]): DiagramSpec {
  const nodes: DiagramNodeSpec[] = [];
  const keyByElement = new Map<string, string>();
  const keys = new Set<string>();
  const centers = new Map<string, { x: number; y: number }>();

  for (const element of elements) {
    if (element.type !== 'rectangle' && element.type !== 'ellipse') continue;
    const label = elementLabel(element) ?? 'Untitled';
    const stored = typeof element.meta?.diagramKey === 'string' ? element.meta.diagramKey : null;
    let key = stored ?? slugLabel(label);
    if (!stored) {
      const base = key;
      let suffix = 2;
      while (keys.has(key)) {
        key = `${base}-${suffix}`;
        suffix += 1;
      }
    }
    keys.add(key);
    nodes.push({
      key,
      label,
      shape: element.type === 'ellipse' ? 'ellipse' : 'rectangle',
    });
    keyByElement.set(element.id as string, key);
    const box = anchors.elementBounds(element);
    if (box) centers.set(key, { x: box.x + box.width / 2, y: box.y + box.height / 2 });
  }

  const edges: DiagramEdgeSpec[] = [];
  for (const element of elements) {
    if (element.type !== 'line') continue;
    const from = keyByElement.get(element.startBinding?.elementId);
    const to = keyByElement.get(element.endBinding?.elementId);
    if (!from || !to) continue;
    edges.push({
      from,
      to,
      label: elementLabel(element) ?? undefined,
      arrow: (element.endArrowhead ?? 'solid') !== 'none',
    });
  }

  const containers = new Map<string, DiagramContainerSpec>();
  for (const element of elements) {
    if (element.type !== 'rectangle' && element.type !== 'ellipse') continue;
    const key = keyByElement.get(element.id as string);
    const containerKey = element.meta?.[CONTAINER_META_KEY];
    const containerLabel = element.meta?.[CONTAINER_META_LABEL];
    if (!key || typeof containerKey !== 'string' || typeof containerLabel !== 'string') continue;
    let container = containers.get(containerKey);
    if (!container) {
      container = { key: containerKey, label: containerLabel, nodes: [] };
      containers.set(containerKey, container);
    }
    if (!container.nodes.includes(key)) container.nodes.push(key);
  }

  return {
    direction: inferDirection(nodes, edges, centers),
    nodes,
    edges,
    containers: [...containers.values()],
  };
}

/** A semantic change to a diagram, addressed by node key or label. */
export interface DiagramPatch {
  addNodes?: DiagramInput['nodes'];
  removeNodes?: string[];
  renameNodes?: Array<{ node: string; label: string }>;
  addEdges?: DiagramInput['edges'];
  removeEdges?: Array<string[] | { from: string; to: string }>;
  direction?: DiagramDirection;
  /** Replace the container groups; omitted keeps them, `[]` removes them all. */
  containers?: DiagramInput['containers'];
}

export interface DiagramPatchResult {
  /** Labels of nodes the patch removed (including nodes dropped for edges). */
  removedNodes: string[];
  /** `From → To` of edges the patch removed. */
  removedEdges: string[];
  /** Labels of containers the patch removed. */
  removedContainers: string[];
}

/**
 * Apply a patch to a spec in place. Every reference is by key or label, and an
 * unknown or ambiguous reference is an error that names the candidates — the
 * adapter never guesses which node was meant.
 */
export function patchSpec(spec: DiagramSpec, patch: DiagramPatch): DiagramPatchResult {
  const nodes: DiagramNodeSpec[] = spec.nodes.map((node) => ({ ...node }));
  let edges: DiagramEdgeSpec[] = spec.edges.map((edge) => ({ ...edge }));
  let containers: DiagramContainerSpec[] = (spec.containers ?? []).map((container) => ({
    ...container,
    nodes: [...container.nodes],
  }));
  const beforeContainers = new Map(containers.map((container) => [container.key, container.label]));

  const keyOf = (reference: string): string => {
    const value = reference.trim();
    if (nodes.some((node) => node.key === value)) return value;
    const matches = nodes.filter((node) => node.label.toLowerCase() === value.toLowerCase());
    if (matches.length === 1) return matches[0]!.key;
    if (matches.length > 1) {
      throw new Error(
        `"${value}" is ambiguous: ${matches.map((node) => node.key).join(', ')}. Use the node ids.`,
      );
    }
    const known = nodes.map((node) => `"${node.label}"`).join(', ');
    throw new Error(`"${value}" matches no node. Nodes are: ${known || '(none)'}.`);
  };

  const labelOf = (key: string): string => nodes.find((node) => node.key === key)?.label ?? key;
  const edgeText = (edge: DiagramEdgeSpec): string =>
    `${labelOf(edge.from)} → ${labelOf(edge.to)}${edge.label ? ` (${edge.label})` : ''}`;
  const labelTaken = (label: string, exceptKey?: string): boolean =>
    nodes.some(
      (node) => node.key !== exceptKey && node.label.toLowerCase() === label.toLowerCase(),
    );

  for (const node of normalizeSpec({ nodes: patch.addNodes ?? [], edges: [] }).nodes) {
    if (nodes.some((candidate) => candidate.key === node.key)) {
      throw new Error(`a node with id "${node.key}" already exists; pass a different id`);
    }
    if (labelTaken(node.label)) {
      throw new Error(`a node labelled "${node.label}" already exists; labels are unique`);
    }
    nodes.push(node);
  }

  for (const rename of patch.renameNodes ?? []) {
    const key = keyOf(rename.node);
    const label = rename.label.trim();
    if (!label) throw new Error('a rename needs a non-empty label');
    if (labelTaken(label, key)) throw new Error(`another node is already labelled "${label}"`);
    nodes.find((node) => node.key === key)!.label = label;
  }

  const removedNodes: string[] = [];
  const removedEdges: string[] = [];

  const drop = new Set((patch.removeNodes ?? []).map(keyOf));
  if (drop.size > 0) {
    for (const key of drop) removedNodes.push(labelOf(key));
    // Collect the edge texts before the nodes leave, so the report uses labels.
    const remaining: DiagramEdgeSpec[] = [];
    for (const edge of edges) {
      if (drop.has(edge.from) || drop.has(edge.to)) removedEdges.push(edgeText(edge));
      else remaining.push(edge);
    }
    const kept = nodes.filter((node) => !drop.has(node.key));
    nodes.length = 0;
    nodes.push(...kept);
    edges = remaining;
    containers = containers
      .map((container) => ({
        ...container,
        nodes: container.nodes.filter((key) => !drop.has(key)),
      }))
      .filter((container) => container.nodes.length > 0);
  }

  for (const edge of patch.addEdges ?? []) {
    const parsed = Array.isArray(edge)
      ? { from: edge[0] ?? '', to: edge[1] ?? '', label: edge[2], arrow: undefined }
      : edge;
    if (!parsed.from || !parsed.to) throw new Error('an edge needs from and to');
    edges.push({
      from: keyOf(parsed.from),
      to: keyOf(parsed.to),
      label: parsed.label || undefined,
      arrow: Array.isArray(edge) ? undefined : (edge as { arrow?: boolean }).arrow,
    });
  }

  for (const reference of patch.removeEdges ?? []) {
    const from = keyOf(Array.isArray(reference) ? (reference[0] ?? '') : reference.from);
    const to = keyOf(Array.isArray(reference) ? (reference[1] ?? '') : reference.to);
    const before = edges.length;
    edges = edges.filter((edge) => {
      const match = edge.from === from && edge.to === to;
      if (match) removedEdges.push(edgeText(edge));
      return !match;
    });
    if (edges.length === before) {
      throw new Error(`no edge from "${labelOf(from)}" to "${labelOf(to)}"`);
    }
  }

  if (nodes.length === 0) {
    throw new Error('edit_diagram cannot remove every node; delete the diagram instead');
  }

  if (patch.containers !== undefined) {
    containers = normalizeSpec({
      nodes: nodes.map((node) => ({ id: node.key, label: node.label, shape: node.shape })),
      edges: [],
      containers: patch.containers,
    }).containers;
  }
  const afterContainerKeys = new Set(containers.map((container) => container.key));
  const removedContainers = [...beforeContainers]
    .filter(([key]) => !afterContainerKeys.has(key))
    .map(([, label]) => label);

  spec.nodes = nodes;
  spec.edges = edges;
  spec.containers = containers;
  if (patch.direction) spec.direction = patch.direction;
  return { removedNodes, removedEdges, removedContainers };
}
