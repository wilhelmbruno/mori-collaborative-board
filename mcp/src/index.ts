#!/usr/bin/env node
/**
 * Mori MCP adapter (stdio).
 *
 * Speaks MCP to an agent host and Mori's native REST + WebSocket protocol to the
 * server. It authenticates as the user with a board-scoped API token, so every
 * edit goes through the same authoritative path as a human collaborator.
 *
 * Environment:
 *   MORI_URL          Server base URL (default http://127.0.0.1:3000)
 *   MORI_API_TOKEN    User-scoped API token (required)
 *   MORI_BOARD_ID     Default board id (optional; tools accept boardId too)
 */

import { randomUUID } from 'node:crypto';

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import * as anchors from './anchors.js';
import * as diagram from './diagram.js';
import * as shapes from './elements.js';
import { parseMermaid } from './mermaid.js';
import { MoriClient, type Board, type Edit, type ElementRecord } from './moriClient.js';
import * as spatial from './spatial.js';
import * as workshop from './workshop.js';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function ok(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text' as const, text }] };
}

function fail(error: unknown) {
  return { isError: true, content: [{ type: 'text' as const, text: messageOf(error) }] };
}

async function run(fn: () => Promise<unknown>) {
  try {
    return ok(await fn());
  } catch (error) {
    return fail(error);
  }
}

const arrowhead = z.enum(['none', 'solid', 'open', 'diamond', 'circle']);
const connectorSide = z.enum(['top', 'right', 'bottom', 'left', 'center']);
/**
 * Every mutation names its board explicitly. There is no implicit target: an
 * omitted board id used to edit whichever board the adapter happened to have
 * selected, which is a silent-success trap for agents.
 */
const boardId = z
  .string()
  .min(1)
  .describe('Board to edit (from list_boards). Required — no implicit default board.');
/** Reads may fall back to the board selected with use_board / MORI_BOARD_ID. */
const optionalBoardId = z
  .string()
  .optional()
  .describe('Board id; defaults to the board selected by use_board or MORI_BOARD_ID.');

/** A node in the terse authoring form: a label, or an object with options. */
const nodeSpecSchema = z.union([
  z.string().describe('Node label'),
  z.object({
    id: z
      .string()
      .optional()
      .describe('Key for edges when labels repeat; defaults to a slug of the label'),
    label: z.string(),
    shape: z.enum(['rectangle', 'ellipse']).optional(),
  }),
]);

/** An edge: [from, to] / [from, to, label], or an object with options. */
const edgeSpecSchema = z.union([
  z.array(z.string()).min(2).max(3).describe('[from, to] or [from, to, label]'),
  z.object({
    from: z.string(),
    to: z.string(),
    label: z.string().optional(),
    arrow: z.boolean().optional(),
  }),
]);

/** A named group of nodes: a visible label plus the nodes it contains. */
const containerSpecSchema = z.object({
  id: z
    .string()
    .optional()
    .describe('Container key; defaults to a slug of the label (stable across renames)'),
  label: z.string().describe('Visible container label'),
  nodes: z.array(z.string()).min(1).describe('Node labels or keys to group'),
});

const DIAGRAM_INSTRUCTIONS = `You are connected to Mori, a collaborative whiteboard.

Author a diagram in ONE create_diagram call. Do not create shapes one by one and do
not compute coordinates — the adapter lays out the diagram, sizes the boxes, and
attaches both ends of every edge.

- nodes: ["Client", "Server"] or [{ "label": "Database", "shape": "ellipse" }]
- edges: [["Client", "Server", "HTTPS"]] or [{ "from", "to", "label" }]
- containers: [{ "label": "Storage", "nodes": ["Postgres", "Redis"] }] groups
  nodes under one group id and adds a visible label. A node is in at most one
  container; omit containers when grouping is not needed.
- direction: "right" (default) or "down"
- boardId is required on every mutation; find it with list_boards.

The response returns diagramId, nodes (key and label), containers, ranks, an
outline and the edges — check the outline against what was asked. To change a
diagram, call edit_diagram with that diagramId and the change by name (add,
rename or remove a node, add/remove an edge, or replace the containers): keys and
element ids stay stable, so only what changed is rewritten. import_mermaid takes
a Mermaid flowchart instead.
`;

const DRAW_INSTRUCTIONS = `You are connected to Mori, a collaborative whiteboard.

For diagrams, call create_diagram ONCE with nodes and edges (and containers for
groups); it lays out the diagram and attaches the connectors, so no coordinates
or ids are needed. The element tools (add_rectangle, add_line, move_element, ...)
are for touch-ups on an existing board and freeform work. Every mutation requires
boardId.

Workshop regions are visual boxes only: create_regions makes sections/buckets
out of an ordinary background rectangle plus a header label, grouped together.
No element becomes a member of a region, and any element type (post-its, text,
shapes, connectors) works alongside or inside one. To organise a board, read it
first and PROPOSE categories, bucket headers and element assignments as text,
then wait for the facilitator to explicitly confirm before mutating. Apply the
confirmed proposal with create_regions and arrange_elements, each as one batch
(one undo step).
`;

async function main(): Promise<void> {
  const baseUrl = process.env.MORI_URL ?? 'http://127.0.0.1:3000';
  const token = process.env.MORI_API_TOKEN;
  if (!token) {
    console.error('mori-mcp: MORI_API_TOKEN is required');
    process.exit(1);
  }

  const client = new MoriClient({
    baseUrl,
    token,
    defaultBoardId: process.env.MORI_BOARD_ID,
  });

  /**
   * Two surfaces. `diagram` (default) is the narrow authoring contract: meaning
   * in, a laid-out diagram out, with no element ids to thread. `draw` adds the
   * element primitives for touch-ups and freeform work.
   */
  const drawMode = process.env.MORI_MCP_MODE === 'draw';

  const server = new McpServer(
    { name: 'mori', version: '1.3.2' },
    { instructions: drawMode ? DRAW_INSTRUCTIONS : DIAGRAM_INSTRUCTIONS },
  );

  /* ------------------------------- boards -------------------------------- */

  server.registerTool(
    'list_boards',
    {
      description: 'List boards the authenticated user can access.',
      annotations: { readOnlyHint: true },
    },
    async () => run(() => client.listBoards()),
  );

  server.registerTool(
    'create_board',
    {
      description: 'Create a new board owned by the current user and select it.',
      inputSchema: { title: z.string().optional().describe('Board title (default Untitled)') },
    },
    async (args) =>
      run(async () => {
        const board = await client.createBoard(args.title?.trim() || 'Untitled');
        return { id: board.id, title: board.title };
      }),
  );

  if (drawMode) server.registerTool(
    'use_board',
    {
      description: 'Select the board subsequent tool calls operate on.',
      inputSchema: { boardId: z.string() },
    },
    async (args) =>
      run(async () => {
        const board = await client.getBoard(args.boardId);
        client.setCurrentBoard(board.id);
        return { id: board.id, title: board.title };
      }),
  );

  server.registerTool(
    'get_board',
    {
      description:
        'Read a board snapshot as native Mori JSON. Pass summary:true for a compact per-element list (id, type, label, bounds, groupId, diagramId, container, regionId, regionLabel) — cheaper to read on a large board, a way to find a diagram id (elements of one diagram share a diagramId), and how to identify region boxes and headers.',
      inputSchema: {
        boardId: optionalBoardId,
        summary: z
          .boolean()
          .optional()
          .describe('Return { id, type, label, bounds, groupId, diagramId, container, regionId, regionLabel } per element instead of full JSON (diagramId, container, regionId and regionLabel are null when the element has no diagram/container/region)'),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      run(async () => {
        const board = await client.getBoard(args.boardId);
        if (!args.summary) return board;
        return {
          id: board.id,
          title: board.title,
          elements: board.elements.map((element) => ({
            id: element.id,
            type: element.type,
            label: diagram.elementLabel(element),
            bounds: anchors.elementBounds(element),
            groupId: element.groupId ?? null,
            diagramId:
              typeof element.meta?.[diagram.DIAGRAM_META_ID] === 'string'
                ? element.meta[diagram.DIAGRAM_META_ID]
                : null,
            container:
              typeof element.meta?.[diagram.CONTAINER_META_LABEL] === 'string'
                ? element.meta[diagram.CONTAINER_META_LABEL]
                : null,
            regionId:
              typeof element.meta?.[workshop.REGION_META_ID] === 'string'
                ? element.meta[workshop.REGION_META_ID]
                : null,
            regionLabel:
              typeof element.meta?.[workshop.REGION_META_LABEL] === 'string'
                ? element.meta[workshop.REGION_META_LABEL]
                : null,
          })),
        };
      }),
  );

  /* ------------------------------- shapes -------------------------------- */

  const boxSchema = {
    boardId,
    x: z.number().describe('Left edge in board coordinates'),
    y: z.number().describe('Top edge in board coordinates'),
    width: z.number().positive(),
    height: z.number().positive(),
    text: z.string().optional().describe('Optional centered label'),
    strokeColor: z.string().optional().describe('CSS color, e.g. #1e1e1e'),
    fillColor: z.string().optional().describe('CSS color or "transparent"'),
  };

  /** Apply the geometry-changing edits to a local copy of the element list. */
  const applyLocal = (elements: ElementRecord[], edit: Edit): void => {
    if (edit.op === 'upsert_element') {
      const index = elements.findIndex((element) => element.id === edit.element.id);
      if (index >= 0) elements[index] = edit.element;
      else elements.push(edit.element);
    } else if (edit.op === 'delete_element') {
      const index = elements.findIndex((element) => element.id === edit.id);
      if (index >= 0) elements.splice(index, 1);
    }
  };

  /**
   * Send one atomic batch: the caller's edits plus any attached connectors whose
   * endpoints they move (or detach). Reflowing a local copy keeps a whole tool
   * call to one frame, one revision and one undo step for a human.
   */
  const commitEdits = async (
    boardId: string,
    elements: ElementRecord[],
    edits: Edit[],
  ): Promise<ElementRecord[]> => {
    if (edits.length === 0) return [];
    const next = elements.slice();
    for (const edit of edits) applyLocal(next, edit);
    const reflowed = anchors.reflowConnectors({ elements: next });
    const batch =
      reflowed.length > 0
        ? [
            ...edits,
            ...reflowed.map((element) => ({ op: 'upsert_element' as const, element })),
          ]
        : edits;
    await client.batch(boardId, batch);
    return reflowed;
  };

  /**
   * Where a new diagram should start: below existing content, aligned with its
   * left edge, or near the origin on an empty board.
   */
  const freeOrigin = (board: Board): { x: number; y: number } => {
    const boxes = board.elements
      .map((element) => anchors.elementBounds(element))
      .filter((box): box is NonNullable<typeof box> => box !== null);
    if (boxes.length === 0) return { x: 120, y: 120 };
    return {
      x: Math.round(Math.min(...boxes.map((box) => box.x))),
      y: Math.round(Math.max(...boxes.map((box) => box.y + box.height)) + 120),
    };
  };

  /** A text element the adapter adds to make a container's name visible. */
  const isContainerLabel = (element: ElementRecord): boolean =>
    element.type === 'text' && element.meta?.kind === diagram.CONTAINER_LABEL_KIND;

  /**
   * Top-left corner of a set of elements, or null when none has bounds.
   * Container labels sit above their group, so they are excluded: the node grid
   * (not the annotation) is the stable origin for an in-place edit.
   */
  const contentOrigin = (elements: ElementRecord[]): { x: number; y: number } | null => {
    const boxes = elements
      .filter((element) => !isContainerLabel(element))
      .map((element) => anchors.elementBounds(element))
      .filter((box): box is NonNullable<typeof box> => box !== null);
    if (boxes.length === 0) return null;
    return {
      x: Math.round(Math.min(...boxes.map((box) => box.x))),
      y: Math.round(Math.min(...boxes.map((box) => box.y))),
    };
  };

  /** Elements the adapter owns inside a diagram: shapes, container labels, and bound lines. */
  const isDiagramElement = (element: ElementRecord): boolean =>
    element.type === 'rectangle' ||
    element.type === 'ellipse' ||
    isContainerLabel(element) ||
    (element.type === 'line' && !!element.startBinding && !!element.endBinding);

  /**
   * Structural equality with defaults normalised away, so an unchanged element
   * is not rewritten on every edit (each write is an undo step for a human).
   */
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([key, item]) => {
          if (item === undefined || item === null) return false;
          if (key === 'rotation' && item === 0) return false;
          return true;
        })
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => `${key}:${canonical(item)}`);
      return `{${entries.join(',')}}`;
    }
    return JSON.stringify(value ?? null);
  };

  /**
   * Write a diagram to the board. Every element gets a deterministic id, so
   * unchanged elements keep their identity and are skipped; elements that the
   * diagram no longer produces are deleted. Other elements in the group (text
   * annotations, detached lines) are left alone.
   */
  const writeDiagram = async (
    boardId: string,
    spec: diagram.DiagramSpec,
    diagramId: string,
    origin?: { x: number; y: number },
  ) => {
    const board = await client.getBoard(boardId);
    const inGroup = board.elements.filter(
      (element) =>
        element.groupId === diagramId ||
        element.meta?.[diagram.DIAGRAM_META_ID] === diagramId,
    );
    const placement = origin ?? contentOrigin(inGroup) ?? freeOrigin(board);
    const result = diagram.buildDiagram(spec, placement);
    diagram.assignStableIds(result, spec, diagramId);

    const existing = new Map(board.elements.map((element) => [element.id as string, element]));
    const keep = new Set(result.elements.map((element) => element.id as string));
    const edits: Edit[] = [];

    let removed = 0;
    for (const element of inGroup) {
      const id = element.id as string;
      if (keep.has(id) || !isDiagramElement(element)) continue;
      edits.push({ op: 'delete_element', id });
      removed += 1;
    }

    let written = 0;
    for (const element of result.elements) {
      element.meta = { ...(element.meta ?? {}), [diagram.DIAGRAM_META_ID]: diagramId };
      const containerKey = element.meta?.[diagram.CONTAINER_META_KEY];
      // Container members (and their label) carry the container's group id;
      // everything else stays in the diagram group for selection.
      element.groupId =
        typeof containerKey === 'string'
          ? diagram.containerGroupId(diagramId, containerKey)
          : diagramId;
      const id = element.id as string;
      const current = existing.get(id);
      if (current && canonical(current) === canonical(element)) continue;
      edits.push({ op: 'upsert_element', element });
      written += 1;
    }

    await commitEdits(boardId, board.elements, edits);
    return { placement, result, removed, written };
  };

  /** The structured, self-checkable summary every diagram call returns. */
  const describeDiagram = (
    spec: diagram.DiagramSpec,
    result: diagram.DiagramResult,
    placement: { x: number; y: number },
    diagramId: string,
    removed: number,
    written: number,
  ) => {
    const labelOf = new Map(spec.nodes.map((node) => [node.key, node.label]));
    const label = (key: string): string => labelOf.get(key) ?? key;
    return {
      diagramId,
      direction: spec.direction,
      origin: placement,
      bounds: result.bounds,
      nodes: [...result.nodes].map(([key, element]) => ({
        key,
        id: element.id as string,
        label: label(key),
        shape: element.type,
      })),
      containers: spec.containers.map((container) => ({
        key: container.key,
        id: result.containers.get(container.key)?.groupId || null,
        label: container.label,
        nodes: container.nodes.map((key) => label(key)),
      })),
      edges: result.edges.map((element, index) => {
        const edge = spec.edges[index];
        return {
          id: element.id as string,
          from: edge ? label(edge.from) : null,
          to: edge ? label(edge.to) : null,
          label: edge?.label ?? null,
        };
      }),
      // Ranks make the layout checkable without reading coordinates.
      ranks: result.ranks.map((keys) => keys.map(label)),
      outline: spec.edges
        .map(
          (edge) =>
            `${label(edge.from)} → ${label(edge.to)}${edge.label ? ` (${edge.label})` : ''}`,
        )
        .join('\n'),
      removed,
      written,
    };
  };

  /** Lay out a semantic diagram, persist it, and report what changed. */
  const createDiagram = async (
    boardId: string,
    spec: diagram.DiagramSpec,
    origin?: { x: number; y: number },
    diagramId: string = crypto.randomUUID(),
  ) => {
    const { placement, result, removed, written } = await writeDiagram(
      boardId,
      spec,
      diagramId,
      origin,
    );
    return describeDiagram(spec, result, placement, diagramId, removed, written);
  };

  // Element primitives are only registered on the draw surface. Diagram mode
  // keeps the tool list to the authoring contract, so a weaker model has no
  // shape-by-shape path to fall into.
  if (drawMode) server.registerTool(
    'add_rectangle',
    {
      description: 'Add a rectangle, optionally with a centered text label.',
      inputSchema: boxSchema,
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        const element = shapes.rectangle(args);
        await client.edit(id, { op: 'upsert_element', element });
        return { id: element.id };
      }),
  );

  if (drawMode) server.registerTool(
    'add_ellipse',
    {
      description: 'Add an ellipse, optionally with a centered text label.',
      inputSchema: boxSchema,
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        const element = shapes.ellipse(args);
        await client.edit(id, { op: 'upsert_element', element });
        return { id: element.id };
      }),
  );

  if (drawMode) server.registerTool(
    'add_line',
    {
      description:
        'Create a connector. Two endpoint modes, mutually exclusive: BOUND (fromId/toId — the line stays attached and follows the shapes; use this for diagrams) or FREEHAND (fromX/fromY/toX/toY — never attaches). Sides and anchors pin a bound end. Returns startBinding/endBinding (null when free) — a diagram connector must have both.',
      inputSchema: {
        boardId,
        fromX: z
          .number()
          .optional()
          .describe('Freehand start x. Exclusive with fromId: give fromId OR fromX+fromY.'),
        fromY: z
          .number()
          .optional()
          .describe('Freehand start y. Exclusive with fromId: give fromId OR fromX+fromY.'),
        toX: z
          .number()
          .optional()
          .describe('Freehand end x. Exclusive with toId: give toId OR toX+toY.'),
        toY: z
          .number()
          .optional()
          .describe('Freehand end y. Exclusive with toId: give toId OR toX+toY.'),
        fromId: z
          .string()
          .optional()
          .describe('Bind the start to this element id (preferred; required for diagrams).'),
        toId: z
          .string()
          .optional()
          .describe('Bind the end to this element id (preferred; required for diagrams).'),
        fromSide: connectorSide.optional().describe('Pin the start to an edge of fromId (requires fromId)'),
        toSide: connectorSide.optional().describe('Pin the end to an edge of toId (requires toId)'),
        fromAnchor: z
          .object({ x: z.number(), y: z.number() })
          .optional()
          .describe('Pin the start to a spot on fromId, normalized 0..1 in its bounds'),
        toAnchor: z
          .object({ x: z.number(), y: z.number() })
          .optional()
          .describe('Pin the end to a spot on toId, normalized 0..1 in its bounds'),
        arrow: z.boolean().optional().describe('Shorthand for a solid end arrowhead'),
        startArrowhead: arrowhead.optional(),
        endArrowhead: arrowhead.optional(),
        label: z.string().optional().describe('Optional label centered on the line'),
        strokeColor: z.string().optional(),
      },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);

        // Enforce one endpoint style per end, loudly. Mixing coordinates with
        // bindings is the classic way a weak model produces an unattached line
        // that looks right in the response but never follows its shape.
        const startFree = args.fromX !== undefined || args.fromY !== undefined;
        const endFree = args.toX !== undefined || args.toY !== undefined;
        if (args.fromId !== undefined && startFree) {
          throw new Error(
            'add_line: the start end is ambiguous — pass fromId (bound) or fromX+fromY (freehand), not both. For diagram connectors use fromId/toId.',
          );
        }
        if (args.fromId === undefined && (args.fromX === undefined || args.fromY === undefined)) {
          throw new Error(
            'add_line: the start end needs fromId (bound to a shape) or both fromX and fromY (freehand).',
          );
        }
        if (args.fromId === undefined && (args.fromSide !== undefined || args.fromAnchor !== undefined)) {
          throw new Error(
            'add_line: fromSide/fromAnchor pin the start to an element, so they require fromId.',
          );
        }
        if (args.toId !== undefined && endFree) {
          throw new Error(
            'add_line: the end is ambiguous — pass toId (bound) or toX+toY (freehand), not both. For diagram connectors use fromId/toId.',
          );
        }
        if (args.toId === undefined && (args.toX === undefined || args.toY === undefined)) {
          throw new Error(
            'add_line: the end needs toId (bound to a shape) or both toX and toY (freehand).',
          );
        }
        if (args.toId === undefined && (args.toSide !== undefined || args.toAnchor !== undefined)) {
          throw new Error(
            'add_line: toSide/toAnchor pin the end to an element, so they require toId.',
          );
        }

        let targets: Map<string, ElementRecord> | undefined;
        if (args.fromId || args.toId) {
          const board = await client.getBoard(id);
          targets = new Map(board.elements.map((element) => [element.id, element]));
        }
        const target = (elementId: string | undefined) => {
          if (!elementId) return undefined;
          const element = targets?.get(elementId);
          if (!element) throw new Error(`element ${elementId} not found`);
          return element;
        };
        const fromTarget = target(args.fromId);
        const toTarget = target(args.toId);

        const from =
          args.fromX !== undefined && args.fromY !== undefined
            ? { x: args.fromX, y: args.fromY }
            : fromTarget
              ? anchors.centerOf(fromTarget)
              : null;
        const to =
          args.toX !== undefined && args.toY !== undefined
            ? { x: args.toX, y: args.toY }
            : toTarget
              ? anchors.centerOf(toTarget)
              : null;
        if (!from || !to) {
          throw new Error('give fromX/fromY and toX/toY, or a fromId/toId to attach to');
        }

        const element = shapes.line({
          fromX: from.x,
          fromY: from.y,
          toX: to.x,
          toY: to.y,
          arrow: args.arrow,
          startArrowhead: args.startArrowhead,
          endArrowhead: args.endArrowhead,
          label: args.label,
          strokeColor: args.strokeColor,
        });
        if (fromTarget) anchors.bindEnd(element, fromTarget, 'start', args.fromSide, args.fromAnchor);
        if (toTarget) anchors.bindEnd(element, toTarget, 'end', args.toSide, args.toAnchor);

        await client.edit(id, { op: 'upsert_element', element });
        return {
          id: element.id,
          startBinding: element.startBinding ?? null,
          endBinding: element.endBinding ?? null,
          bound: Boolean(element.startBinding && element.endBinding),
        };
      }),
  );

  server.registerTool(
    'create_diagram',
    {
      description:
        'Create a diagram in ONE call, from meaning only — no coordinates and no element ids. Nodes are labels or {label, shape}; edges are [from, to, label?] tuples or {from, to, label?}; containers are {label, nodes} groups. Edges may refer to a node by label or key. The adapter lays out the diagram, sizes the boxes, groups container members under the container’s own group id, adds a visible container label, and attaches both ends of every edge. Returns diagramId, nodes, containers, edges, ranks and an outline; pass diagramId back to replace the diagram in place.',
      inputSchema: {
        boardId,
        diagramId: z
          .string()
          .optional()
          .describe(
            'Replace this diagram in place (the id a previous create_diagram returned)',
          ),
        nodes: z.array(nodeSpecSchema).min(1),
        edges: z.array(edgeSpecSchema).optional(),
        containers: z
          .array(containerSpecSchema)
          .optional()
          .describe('Named groups of nodes; a node may be in at most one container'),
        direction: z.enum(['right', 'down']).optional().describe('Flow direction (default right)'),
        x: z.number().optional(),
        y: z.number().optional(),
      },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        const spec = diagram.normalizeSpec({
          direction: args.direction,
          nodes: args.nodes,
          edges: args.edges,
          containers: args.containers,
        });
        const origin =
          args.x !== undefined && args.y !== undefined ? { x: args.x, y: args.y } : undefined;
        return createDiagram(id, spec, origin, args.diagramId);
      }),
  );

  server.registerTool(
    'import_mermaid',
    {
      description:
        'Import a Mermaid flowchart (`flowchart TD|LR` with A[Label], A(Label), A((Label)) and -->, ---, -.->, ==> plus |labels|) as native shapes with attached connectors. Returns a diagramId; pass it back to regenerate in place.',
      inputSchema: {
        boardId,
        diagramId: z
          .string()
          .optional()
          .describe(
            'Regenerate an existing import: pass the id from a previous call and its elements are replaced in place, not duplicated',
          ),
        mermaid: z.string().describe('The Mermaid flowchart source'),
        x: z.number().optional(),
        y: z.number().optional(),
      },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        const parsed = parseMermaid(args.mermaid);
        const origin =
          args.x !== undefined && args.y !== undefined ? { x: args.x, y: args.y } : undefined;
        const created = await createDiagram(id, parsed, origin, args.diagramId);
        return { ...created, imported: { nodes: parsed.nodes.length, edges: parsed.edges.length } };
      }),
  );

  server.registerTool(
    'edit_diagram',
    {
      description:
        'Change an existing diagram by node name — no ids, no coordinates, no need to resend the whole diagram. Add nodes, rename them, remove them (their edges go too), add or remove edges, or replace the container groups. Keys and element ids are stable, so only what changed is rewritten. Returns the same structure as create_diagram plus removedNodes/removedEdges/removedContainers.',
      inputSchema: {
        boardId,
        diagramId: z
          .string()
          .min(1)
          .describe('The diagram to edit (returned by create_diagram, or a groupId from get_board)'),
        addNodes: z
          .array(nodeSpecSchema)
          .optional()
          .describe('Nodes to add; a label, or {label, shape, id}'),
        removeNodes: z
          .array(z.string())
          .optional()
          .describe('Nodes to remove, by label or key; their edges are removed too'),
        renameNodes: z
          .array(z.object({ node: z.string(), label: z.string() }))
          .optional()
          .describe('{node, label} pairs: relabel a node by name, keeping its identity'),
        addEdges: z
          .array(edgeSpecSchema)
          .optional()
          .describe('Edges to add: [from, to, label?] or {from, to, label?}'),
        removeEdges: z
          .array(z.union([z.array(z.string()).min(2).max(2), z.object({ from: z.string(), to: z.string() })]))
          .optional()
          .describe('[from, to] pairs to remove; every matching edge goes'),
        containers: z
          .array(containerSpecSchema)
          .optional()
          .describe('Replace the container groups; omit to keep them, [] to remove them'),
        direction: z
          .enum(['right', 'down'])
          .optional()
          .describe('Change the flow direction (defaults to the existing layout)'),
      },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        const board = await client.getBoard(id);
        const inGroup = board.elements.filter(
          (element) =>
            element.groupId === args.diagramId ||
            element.meta?.[diagram.DIAGRAM_META_ID] === args.diagramId,
        );
        if (inGroup.length === 0) {
          const groups = [
            ...new Set(
              board.elements
                .map(
                  (element) =>
                    element.meta?.[diagram.DIAGRAM_META_ID] ?? element.groupId,
                )
                .filter((groupId): groupId is string => typeof groupId === 'string'),
            ),
          ];
          throw new Error(
            `no diagram with id "${args.diagramId}" on this board. ` +
              (groups.length > 0
                ? `Diagram ids on this board: ${groups.join(', ')}.`
                : 'The board has no diagrams yet — use create_diagram.'),
          );
        }

        const spec = diagram.specFromElements(inGroup);
        const changed = diagram.patchSpec(spec, {
          addNodes: args.addNodes,
          removeNodes: args.removeNodes,
          renameNodes: args.renameNodes,
          addEdges: args.addEdges,
          removeEdges: args.removeEdges,
          containers: args.containers,
          direction: args.direction,
        });
        // Keep the diagram where it is: its own content sets the origin.
        const { placement, result, removed, written } = await writeDiagram(
          id,
          spec,
          args.diagramId,
          contentOrigin(inGroup) ?? undefined,
        );
        return {
          ...describeDiagram(spec, result, placement, args.diagramId, removed, written),
          ...changed,
        };
      }),
  );

  if (drawMode) server.registerTool(
    'add_elements',
    {
      description:
        'Add several elements in one call. Each entry is full native element JSON with a unique id (not already on the board); connectors can reference ids created in the same batch. Use get_board to inspect the shape.',
      inputSchema: {
        boardId,
        elements: z.array(z.record(z.string(), z.unknown())).min(1),
      },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        const board = await client.getBoard(id);
        const existing = new Set(board.elements.map((element) => element.id));
        const seen = new Set<string>();
        for (const element of args.elements) {
          if (typeof element.id !== 'string' || typeof element.type !== 'string') {
            throw new Error('every element needs string "id" and "type" fields');
          }
          if (seen.has(element.id) || existing.has(element.id)) {
            throw new Error(`element id already in use: ${element.id}`);
          }
          seen.add(element.id);
        }
        // Resolve bindings inside the batch and persist the geometry with it.
        await commitEdits(
          id,
          board.elements,
          args.elements.map((element) => ({
            op: 'upsert_element' as const,
            element: element as ElementRecord,
          })),
        );
        return { ids: args.elements.map((element) => element.id as string) };
      }),
  );

  if (drawMode) server.registerTool(
    'add_text',
    {
      description: 'Add a standalone text element.',
      inputSchema: {
        boardId,
        x: z.number(),
        y: z.number(),
        text: z.string(),
        fontSize: z.number().positive().optional(),
      },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        const element = shapes.text(args);
        await client.edit(id, { op: 'upsert_element', element });
        return { id: element.id };
      }),
  );

  /* ------------------------------ mutations ------------------------------ */

  // Element-level mutations are draw-surface tools; set_label above remains
  // available in both modes for touching up a generated diagram.
  if (drawMode) server.registerTool(
    'update_element',
    {
      description:
        'Replace an existing element by id with a full native element object (get_board to inspect the shape). Fails if the id is not on the board — use add_elements/add_rectangle to create.',
      inputSchema: {
        boardId,
        element: z.record(z.string(), z.unknown()).describe('Full element JSON including id and type'),
      },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        const element = args.element as ElementRecord;
        if (typeof element.id !== 'string' || typeof element.type !== 'string') {
          throw new Error('element must include string "id" and "type" fields');
        }
        // Moving/resizing geometry reflows attached connectors. Replacing an
        // element without its binding fields intentionally detaches them. The
        // element and its reflowed connectors travel as one atomic batch.
        const byId = await requireElements(id, [element.id]);
        await commitEdits(id, [...byId.values()], [{ op: 'upsert_element', element }]);
        return { id: element.id };
      }),
  );

  /**
   * Throw unless every id exists on the board, naming the board and explaining
   * how ids go stale. A silent no-op here is indistinguishable from a successful
   * delete to an agent, so this must fail loudly.
   */
  const requireElements = async (
    boardId: string,
    ids: string[],
  ): Promise<Map<string, ElementRecord>> => {
    const board = await client.getBoard(boardId);
    const byId = new Map(board.elements.map((element) => [element.id, element]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw new Error(
        `not on board "${board.title}" (${board.id}): ${missing.join(', ')}. ` +
          'Call get_board for the current ids — regenerating a diagram or re-adding an element mints new ones.',
      );
    }
    return byId;
  };

  if (drawMode) server.registerTool(
    'delete_element',
    {
      description:
        'Delete an element by id. Fails if the id is not on the given board (ids from an older snapshot may be stale).',
      inputSchema: { boardId, id: z.string().min(1) },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        const byId = await requireElements(id, [args.id]);
        // Connectors attached to the deleted element are detached in the same batch.
        await commitEdits(id, [...byId.values()], [{ op: 'delete_element', id: args.id }]);
        return { id: args.id, deleted: true };
      }),
  );

  if (drawMode) server.registerTool(
    'move_element',
    {
      description:
        'Move an element by a delta (dx/dy) or to an absolute top-left (x/y). Handles connectors.',
      inputSchema: {
        boardId,
        id: z.string(),
        dx: z.number().optional(),
        dy: z.number().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
      },
    },
    async (args) =>
      run(async () => {
        const boardId = client.resolveBoardId(args.boardId);
        if (
          args.dx === undefined &&
          args.dy === undefined &&
          args.x === undefined &&
          args.y === undefined
        ) {
          throw new Error('provide dx/dy or x/y');
        }
        const board = await client.getBoard(boardId);
        const element = board.elements.find((candidate) => candidate.id === args.id);
        if (!element) throw new Error(`element ${args.id} not found`);
        const origin = shapes.elementOrigin(element);
        const targetX = args.x ?? origin.x + (args.dx ?? 0);
        const targetY = args.y ?? origin.y + (args.dy ?? 0);
        shapes.translate(element, targetX - origin.x, targetY - origin.y);
        // Anything attached to the moved element (or to the moved connector)
        // is re-resolved and persisted in the same batch.
        const reflowed = await commitEdits(boardId, board.elements, [
          { op: 'upsert_element', element },
        ]);
        return { id: element.id, x: targetX, y: targetY, reflowed: reflowed.map((e) => e.id) };
      }),
  );

  if (drawMode) server.registerTool(
    'place_beside',
    {
      description:
        'Move elements right next to another element, a gap away and aligned along the shared axis. Use it to grow a diagram one box at a time without recomputing coordinates.',
      inputSchema: {
        boardId,
        ids: z.array(z.string()).min(1).describe('Elements to move (usually one)'),
        beside: z.string().describe('Element id to place them next to'),
        side: z.enum(['top', 'right', 'bottom', 'left']).describe('Which side of the target'),
        gap: z.number().nonnegative().optional().describe('Space between them in px (default 40)'),
        align: z
          .enum(['start', 'center', 'end'])
          .optional()
          .describe('Alignment along the shared axis (default center)'),
      },
    },
    async (args) =>
      run(async () => {
        const boardId = client.resolveBoardId(args.boardId);
        if (args.ids.includes(args.beside)) {
          throw new Error('an element cannot be placed beside itself');
        }
        const board = await client.getBoard(boardId);
        const byId = new Map(board.elements.map((element) => [element.id, element]));
        const target = byId.get(args.beside);
        if (!target) throw new Error(`element ${args.beside} not found`);
        const moving = args.ids.map((id) => {
          const element = byId.get(id);
          if (!element) throw new Error(`element ${id} not found`);
          return element;
        });

        const targetBox = anchors.elementBounds(target);
        const movedBox = spatial.boundsOf(moving);
        if (!targetBox || !movedBox) {
          throw new Error('elements without geometry cannot be placed');
        }
        const { dx, dy } = spatial.offsetBeside(
          movedBox,
          targetBox,
          args.side,
          args.gap ?? 40,
          args.align ?? 'center',
        );
        for (const element of moving) shapes.translate(element, dx, dy);
        const reflowed = await commitEdits(
          boardId,
          board.elements,
          moving.map((element) => ({ op: 'upsert_element' as const, element })),
        );
        return {
          ids: args.ids,
          dx: Math.round(dx),
          dy: Math.round(dy),
          bounds: spatial.boundsOf(moving),
          reflowed: reflowed.map((element) => element.id),
        };
      }),
  );

  if (drawMode) server.registerTool(
    'align_elements',
    {
      description:
        'Align elements to a shared edge or centre line. Aligns to `relativeTo` when given, otherwise to the selection\'s own bounding box.',
      inputSchema: {
        boardId,
        ids: z.array(z.string()).min(1).describe('Elements to align'),
        axis: z.enum(['left', 'right', 'top', 'bottom', 'center-x', 'center-y']),
        relativeTo: z
          .string()
          .optional()
          .describe('Element id to align to (default: the bounding box of ids)'),
      },
    },
    async (args) =>
      run(async () => {
        const boardId = client.resolveBoardId(args.boardId);
        const board = await client.getBoard(boardId);
        const byId = new Map(board.elements.map((element) => [element.id, element]));
        const picked = args.ids.map((id) => {
          const element = byId.get(id);
          if (!element) throw new Error(`element ${id} not found`);
          return element;
        });

        const reference = args.relativeTo
          ? byId.get(args.relativeTo)
          : null;
        if (args.relativeTo && !reference) {
          throw new Error(`element ${args.relativeTo} not found`);
        }
        const referenceBox = reference
          ? anchors.elementBounds(reference)
          : spatial.boundsOf(picked);
        if (!referenceBox) throw new Error('elements without geometry cannot be aligned');

        const edits: Edit[] = [];
        for (const element of picked) {
          const box = anchors.elementBounds(element);
          if (!box) continue;
          const { dx, dy } = spatial.offsetAlign(box, referenceBox, args.axis);
          if (dx === 0 && dy === 0) continue;
          shapes.translate(element, dx, dy);
          edits.push({ op: 'upsert_element', element });
        }
        const reflowed = await commitEdits(boardId, board.elements, edits);
        return { ids: args.ids, axis: args.axis, reflowed: reflowed.map((element) => element.id) };
      }),
  );

  server.registerTool(
    'set_label',
    {
      description:
        "Set the text of an element: a shape's centred label, a connector's label, or a standalone text element's content. An empty string clears a shape or connector label.",
      inputSchema: {
        boardId,
        id: z.string(),
        text: z.string(),
        fontSize: z.number().positive().optional(),
      },
    },
    async (args) =>
      run(async () => {
        const boardId = client.resolveBoardId(args.boardId);
        const board = await client.getBoard(boardId);
        const element = board.elements.find((candidate) => candidate.id === args.id);
        if (!element) throw new Error(`element ${args.id} not found`);

        if (element.type === 'text') {
          if (args.text === '') {
            throw new Error('a standalone text element cannot be empty; delete it instead');
          }
          element.text = args.text;
          if (args.fontSize !== undefined) element.fontSize = args.fontSize;
        } else if (args.text === '') {
          delete element.text;
        } else {
          const style = shapes.labelStyle(args.text);
          if (args.fontSize !== undefined) style.fontSize = args.fontSize;
          element.text = style;
        }

        await client.edit(boardId, { op: 'upsert_element', element });
        return { id: element.id, label: args.text === '' ? null : args.text };
      }),
  );

  if (drawMode) server.registerTool(
    'bring_to_front',
    {
      description: 'Move elements to the front of the z-order.',
      inputSchema: { boardId, ids: z.array(z.string()).min(1) },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        await requireElements(id, args.ids);
        await client.edit(id, { op: 'reorder', ids: args.ids, position: 'front' });
        return { ids: args.ids };
      }),
  );

  if (drawMode) server.registerTool(
    'send_to_back',
    {
      description: 'Move elements to the back of the z-order.',
      inputSchema: { boardId, ids: z.array(z.string()).min(1) },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        await requireElements(id, args.ids);
        await client.edit(id, { op: 'reorder', ids: args.ids, position: 'back' });
        return { ids: args.ids };
      }),
  );

  if (drawMode) server.registerTool(
    'group_elements',
    {
      description: 'Group elements together (optionally with an explicit group id).',
      inputSchema: {
        boardId,
        ids: z.array(z.string()).min(1),
        groupId: z.string().optional(),
      },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        await requireElements(id, args.ids);
        const groupId = args.groupId ?? randomUUID();
        await client.edit(id, { op: 'set_group', ids: args.ids, groupId });
        return { groupId };
      }),
  );

  if (drawMode) server.registerTool(
    'ungroup_elements',
    {
      description: 'Remove elements from their group.',
      inputSchema: { boardId, ids: z.array(z.string()).min(1) },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        await requireElements(id, args.ids);
        await client.edit(id, { op: 'set_group', ids: args.ids, groupId: null });
        return { ids: args.ids };
      }),
  );

  const regionSpecSchema = z.object({
    label: z.string().min(1).describe('Region label (rendered as a header above the box)'),
    x: z.number().describe('Left edge in board coordinates'),
    y: z.number().describe('Top edge in board coordinates'),
    width: z.number().positive().describe('Region width'),
    height: z.number().positive().describe('Region height'),
    strokeColor: z.string().optional().describe('CSS color, e.g. #1e1e1e'),
    fillColor: z.string().optional().describe('CSS color or "transparent"'),
  });

  if (drawMode) server.registerTool(
    'create_regions',
    {
      description:
        'Create visual regions (sections/buckets) in one batch. Each region is an ordinary background rectangle plus a standalone header text just above its top-left, grouped together under one group id. Regions are visual boxes only — no membership: other elements stay independent. The batch sends the box and header to the back of the z-order so they never cover existing notes. Returns rectangleId, headerId, groupId, label and bounds per region. Propose categories first and only call this after the facilitator explicitly confirms.',
      inputSchema: {
        boardId,
        regions: z.array(regionSpecSchema).min(1).describe('Regions to create'),
      },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        const board = await client.getBoard(id);
        const upserts: Edit[] = [];
        const reorderIds: string[] = [];
        const results: workshop.RegionResult[] = [];
        for (const spec of args.regions) {
          const { rectangle, header, result } = workshop.createRegion(spec);
          upserts.push({ op: 'upsert_element', element: rectangle });
          upserts.push({ op: 'upsert_element', element: header });
          reorderIds.push(String(rectangle.id), String(header.id));
          results.push(result);
        }
        await commitEdits(id, board.elements, [
          ...upserts,
          { op: 'reorder', ids: reorderIds, position: 'back' },
        ]);
        return { regions: results };
      }),
  );

  if (drawMode) server.registerTool(
    'arrange_elements',
    {
      description:
        'Pack elements into a uniform grid in one batch (reflowing attached connectors). The order in `ids` is the placement order, row-major left-to-right/top-to-bottom; `x`/`y` is the top-left of the whole block; every cell is sized to the largest selected element\'s width and height, and each element is top-left aligned in its cell. `columns` defaults to ceil(sqrt(n)); gaps default to 20 board units. Works on any element type. For rotated elements, `placed` x/y is the rendered (axis-aligned) footprint\'s top-left, not the stored geometry origin. Returns each element\'s final position and the block bounds. Propose the arrangement first and only apply after the facilitator explicitly confirms.',
      inputSchema: {
        boardId,
        ids: z.array(z.string()).min(1).describe('Element ids to arrange, in placement order'),
        x: z.number().describe('Left edge of the packed block'),
        y: z.number().describe('Top edge of the packed block'),
        columns: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Number of columns (default ceil(sqrt(n)))'),
        gapX: z
          .number()
          .nonnegative()
          .optional()
          .describe('Horizontal gap between cells in board units (default 20)'),
        gapY: z
          .number()
          .nonnegative()
          .optional()
          .describe('Vertical gap between cells in board units (default 20)'),
      },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        const board = await client.getBoard(id);
        const result = workshop.arrangeElements(board.elements, {
          ids: args.ids,
          x: args.x,
          y: args.y,
          columns: args.columns,
          gapX: args.gapX,
          gapY: args.gapY,
        });
        await commitEdits(
          id,
          board.elements,
          result.elements.map((element) => ({ op: 'upsert_element' as const, element })),
        );
        return { placed: result.placed, bounds: result.bounds };
      }),
  );

  /* ------------------------------ resources ------------------------------ */

  server.registerResource(
    'boards',
    'mori://boards',
    {
      title: 'Boards',
      description: 'Boards the authenticated user can access.',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(await client.listBoards(), null, 2),
        },
      ],
    }),
  );

  server.registerResource(
    'board',
    new ResourceTemplate('mori://board/{id}', { list: undefined }),
    {
      title: 'Board',
      description: 'A full board snapshot in native Mori JSON.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const raw = variables.id;
      const id = Array.isArray(raw) ? raw[0] : raw;
      if (!id) throw new Error('missing board id');
      const board = await client.getBoard(id);
      return {
        contents: [
          { uri: uri.href, mimeType: 'application/json', text: JSON.stringify(board, null, 2) },
        ],
      };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = () => {
    client.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.stdin.on('end', shutdown);

  console.error(`mori-mcp: ready (${baseUrl})`);
}

main().catch((error) => {
  console.error(`mori-mcp: ${messageOf(error)}`);
  process.exit(1);
});
