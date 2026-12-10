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
import * as shapes from './elements.js';
import { MoriClient, type ElementRecord } from './moriClient.js';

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
const boardId = z
  .string()
  .optional()
  .describe('Board id; defaults to MORI_BOARD_ID or the board selected with use_board.');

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

  const server = new McpServer({ name: 'mori', version: '0.1.0' });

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

  server.registerTool(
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
      description: 'Read a board snapshot as native Mori JSON.',
      inputSchema: { boardId },
      annotations: { readOnlyHint: true },
    },
    async (args) => run(() => client.getBoard(args.boardId)),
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

  /**
   * Re-read the board and persist any connectors whose attached endpoints moved
   * (or were detached by a delete). Keeps the stored geometry truthful even when
   * no browser is open to reflow it.
   */
  const persistReflow = async (boardId: string): Promise<ElementRecord[]> => {
    const board = await client.getBoard(boardId);
    const changed = anchors.reflowConnectors(board);
    for (const element of changed) {
      await client.edit(boardId, { op: 'upsert_element', element });
    }
    return changed;
  };

  server.registerTool(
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

  server.registerTool(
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

  server.registerTool(
    'add_line',
    {
      description:
        'Add a line/connector between two points, or between two elements (pass fromId/toId to attach the ends). Attached ends follow the elements when they move.',
      inputSchema: {
        boardId,
        fromX: z.number().optional().describe('Start x; optional when fromId is given'),
        fromY: z.number().optional().describe('Start y; optional when fromId is given'),
        toX: z.number().optional().describe('End x; optional when toId is given'),
        toY: z.number().optional().describe('End y; optional when toId is given'),
        fromId: z.string().optional().describe('Attach the start to this element id'),
        toId: z.string().optional().describe('Attach the end to this element id'),
        fromSide: connectorSide.optional().describe('Pin the start to an edge of fromId'),
        toSide: connectorSide.optional().describe('Pin the end to an edge of toId'),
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
        if (fromTarget) anchors.bindEnd(element, fromTarget, 'start', args.fromSide);
        if (toTarget) anchors.bindEnd(element, toTarget, 'end', args.toSide);

        await client.edit(id, { op: 'upsert_element', element });
        return {
          id: element.id,
          startBinding: element.startBinding,
          endBinding: element.endBinding,
        };
      }),
  );

  server.registerTool(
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

  server.registerTool(
    'update_element',
    {
      description:
        'Replace an element by id with a full native element object (get_board to inspect the shape).',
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
        await client.edit(id, { op: 'upsert_element', element });
        // Moving/resizing geometry reflows attached connectors. Replacing an
        // element without its binding fields intentionally detaches them.
        await persistReflow(id);
        return { id: element.id };
      }),
  );

  server.registerTool(
    'delete_element',
    {
      description: 'Delete an element by id.',
      inputSchema: { boardId, id: z.string() },
    },
    async (args) =>
      run(async () => {
        const board = client.resolveBoardId(args.boardId);
        await client.edit(board, { op: 'delete_element', id: args.id });
        // Connectors attached to the deleted element are detached.
        await persistReflow(board);
        return { id: args.id };
      }),
  );

  server.registerTool(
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
        await client.edit(boardId, { op: 'upsert_element', element });
        // Anything attached to the moved element (or to the moved connector)
        // is re-resolved and persisted here.
        const reflowed = await persistReflow(boardId);
        return { id: element.id, x: targetX, y: targetY, reflowed: reflowed.map((e) => e.id) };
      }),
  );

  server.registerTool(
    'bring_to_front',
    {
      description: 'Move elements to the front of the z-order.',
      inputSchema: { boardId, ids: z.array(z.string()).min(1) },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        await client.edit(id, { op: 'reorder', ids: args.ids, position: 'front' });
        return { ids: args.ids };
      }),
  );

  server.registerTool(
    'send_to_back',
    {
      description: 'Move elements to the back of the z-order.',
      inputSchema: { boardId, ids: z.array(z.string()).min(1) },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        await client.edit(id, { op: 'reorder', ids: args.ids, position: 'back' });
        return { ids: args.ids };
      }),
  );

  server.registerTool(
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
        const groupId = args.groupId ?? randomUUID();
        await client.edit(id, { op: 'set_group', ids: args.ids, groupId });
        return { groupId };
      }),
  );

  server.registerTool(
    'ungroup_elements',
    {
      description: 'Remove elements from their group.',
      inputSchema: { boardId, ids: z.array(z.string()).min(1) },
    },
    async (args) =>
      run(async () => {
        const id = client.resolveBoardId(args.boardId);
        await client.edit(id, { op: 'set_group', ids: args.ids, groupId: null });
        return { ids: args.ids };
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
