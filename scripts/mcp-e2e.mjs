// End-to-end test for the Mori MCP adapter.
//
// Boots the Rust server in dev auth, mints a board-scoped API token, then spawns
// the compiled `mori-mcp` adapter and drives it over stdio JSON-RPC:
// initialize -> tools/list -> tools/call (add shapes) -> resources/read.
//
// Build first:
//   (cd server && cargo build) && (cd mcp && npm run build)
// Run from the repo root:
//   node scripts/mcp-e2e.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { rmSync } from 'node:fs';
import { runMigrations } from './lib/migrate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = join(here, '..', 'server');
const binary = join(serverDir, 'target', 'debug', 'mori-server');
const adapter = join(here, '..', 'mcp', 'dist', 'index.js');
const dbPath = join(serverDir, 'mcp-e2e.db');
const BASE = 'http://127.0.0.1:3998';

function assert(cond, message) {
  if (!cond) throw new Error(`assertion failed: ${message}`);
}

/** Is a point on one of the element's bounding-box edges? */
function onBoundary(point, element, tolerance = 0.6) {
  const x = element.x ?? 0;
  const y = element.y ?? 0;
  const width = element.width ?? 0;
  const height = element.height ?? 0;
  return (
    Math.abs(point.x - x) < tolerance ||
    Math.abs(point.x - (x + width)) < tolerance ||
    Math.abs(point.y - y) < tolerance ||
    Math.abs(point.y - (y + height)) < tolerance
  );
}

async function waitForHealth() {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`${BASE}/healthz`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('server did not become healthy');
}

function startMcp(env) {
  const proc = spawn(process.execPath, [adapter], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  let buffer = '';
  const pending = new Map();
  let nextId = 1;

  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const index = buffer.indexOf('\n');
      if (index < 0) break;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let payload;
      try {
        payload = JSON.parse(line);
      } catch {
        continue;
      }
      if (payload.id != null && pending.has(payload.id)) {
        const waiter = pending.get(payload.id);
        pending.delete(payload.id);
        if (payload.error) waiter.reject(new Error(JSON.stringify(payload.error)));
        else waiter.resolve(payload.result);
      }
    }
  });

  proc.on('exit', (code) => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`mori-mcp exited (${code})`));
    }
    pending.clear();
  });

  const send = (method, params) => {
    const id = nextId++;
    const message = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
    proc.stdin.write(`${JSON.stringify(message)}\n`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) reject(new Error(`timed out: ${method}`));
      }, 15_000);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  };

  const notify = (method, params) => {
    const message = { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) };
    proc.stdin.write(`${JSON.stringify(message)}\n`);
  };

  return { proc, send, notify };
}

function textResult(result) {
  if (result?.isError) {
    throw new Error(`tool returned an error: ${result.content?.[0]?.text ?? 'unknown'}`);
  }
  const text = result?.content?.[0]?.text;
  return text ? JSON.parse(text) : null;
}

async function main() {
  rmSync(dbPath, { force: true });
  const env = {
    ...process.env,
    MORI_AUTH_MODE: 'dev',
    MORI_DATABASE_URL: 'sqlite://mcp-e2e.db',
    MORI_STATIC_DIR: '../client/dist',
    MORI_BIND: '127.0.0.1:3998',
    MORI_PUBLIC_URL: BASE,
    RUST_LOG: 'warn',
  };
  runMigrations(binary, { cwd: serverDir, env });
  const server = spawn(binary, [], { cwd: serverDir, env, stdio: 'inherit' });

  let mcp;
  try {
    await waitForHealth();

    const board = await (
      await fetch(`${BASE}/api/boards`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'MCP E2E' }),
      })
    ).json();
    assert(board.id, 'board created');

    const token = await (
      await fetch(`${BASE}/api/tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'mcp-e2e', boardId: board.id, expiresInDays: 1 }),
      })
    ).json();
    assert(token.token?.startsWith('mori_pat_'), 'token created');

    mcp = startMcp({
      MORI_URL: BASE,
      MORI_API_TOKEN: token.token,
      MORI_BOARD_ID: board.id,
      // The element surface is draw mode; the default surface is diagram-only.
      MORI_MCP_MODE: 'draw',
    });

    const init = await mcp.send('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'mori-e2e', version: '0.1.0' },
    });
    assert(init.serverInfo?.name === 'mori', 'initialize identifies the mori server');
    mcp.notify('notifications/initialized');

    const tools = await mcp.send('tools/list', {});
    const names = tools.tools.map((tool) => tool.name);
    for (const required of [
      'list_boards',
      'get_board',
      'add_rectangle',
      'add_text',
      'add_line',
      'move_element',
      'delete_element',
      'bring_to_front',
      'group_elements',
      'create_regions',
      'arrange_elements',
    ]) {
      assert(names.includes(required), `tools/list includes ${required}`);
    }

    const rect = textResult(
      await mcp.send('tools/call', {
        name: 'add_rectangle',
        arguments: { boardId: board.id, x: 10, y: 20, width: 120, height: 60, text: 'Agent box' },
      }),
    );
    assert(rect.id, 'add_rectangle returns an id');

    // Contract checks: the adapter must refuse implicit or ambiguous calls
    // loudly instead of silently editing the wrong board or creating an
    // unattached connector.
    const expectToolError = async (name, args, includes) => {
      const result = await mcp.send('tools/call', { name, arguments: args });
      const message = result.content?.[0]?.text ?? '';
      assert(result.isError, `${name} should fail, but returned: ${message.slice(0, 160)}`);
      if (includes) {
        assert(message.includes(includes), `${name} error should mention "${includes}": ${message}`);
      }
    };
    await expectToolError(
      'add_rectangle',
      { x: 1, y: 1, width: 10, height: 10 },
      'boardId',
    );
    await expectToolError(
      'add_line',
      { boardId: board.id, fromId: rect.id, fromX: 1, fromY: 2, toX: 3, toY: 4 },
      'not both',
    );
    await expectToolError(
      'add_line',
      { boardId: board.id, fromX: 1, fromY: 2, toX: 3, toY: 4, fromSide: 'right' },
      'require fromId',
    );
    await expectToolError(
      'delete_element',
      { boardId: board.id, id: 'definitely-not-on-this-board' },
      'not on board',
    );

    const line = textResult(
      await mcp.send('tools/call', {
        name: 'add_line',
        arguments: { boardId: board.id, fromX: 200, fromY: 20, toX: 320, toY: 90, label: 'edge' },
      }),
    );
    assert(line.id, 'add_line returns an id');

    const text = textResult(
      await mcp.send('tools/call', {
        name: 'add_text',
        arguments: { boardId: board.id, x: 40, y: 140, text: 'hello from the agent' },
      }),
    );
    assert(text.id, 'add_text returns an id');

    const moved = textResult(
      await mcp.send('tools/call', {
        name: 'move_element',
        arguments: { boardId: board.id, id: rect.id, dx: 5, dy: 7 },
      }),
    );
    assert(moved.x === 15 && moved.y === 27, 'move_element applies a delta');

    const boardAfter = await (
      await fetch(`${BASE}/api/boards/${board.id}`, {
        headers: { authorization: `Bearer ${token.token}` },
      })
    ).json();
    assert(boardAfter.elements.length === 3, 'three elements persisted');
    const storedRect = boardAfter.elements.find((element) => element.id === rect.id);
    assert(storedRect && storedRect.x === 15 && storedRect.y === 27, 'moved rectangle persisted');
    assert(storedRect.text?.text === 'Agent box', 'rectangle label persisted');
    const storedLine = boardAfter.elements.find((element) => element.id === line.id);
    assert(storedLine.endArrowhead === 'solid', 'line has a solid end arrowhead');

    const updated = textResult(
      await mcp.send('tools/call', {
        name: 'update_element',
        arguments: { boardId: board.id,
          element: {
            ...boardAfter.elements.find((element) => element.id === text.id),
            text: 'updated by agent',
          },
        },
      }),
    );
    assert(updated.id === text.id, 'update_element returns the id');

    const grouped = textResult(
      await mcp.send('tools/call', {
        name: 'group_elements',
        arguments: { boardId: board.id, ids: [rect.id, text.id] },
      }),
    );
    assert(grouped.groupId, 'group_elements returns a group id');

    const fronted = textResult(
      await mcp.send('tools/call', {
        name: 'bring_to_front',
        arguments: { boardId: board.id, ids: [rect.id] },
      }),
    );
    assert(fronted.ids.length === 1, 'bring_to_front returns the ids');

    textResult(
      await mcp.send('tools/call', {
        name: 'ungroup_elements',
        arguments: { boardId: board.id, ids: [rect.id, text.id] },
      }),
    );

    const finalBoard = await (
      await fetch(`${BASE}/api/boards/${board.id}`, {
        headers: { authorization: `Bearer ${token.token}` },
      })
    ).json();
    const finalText = finalBoard.elements.find((element) => element.id === text.id);
    assert(finalText.text === 'updated by agent', 'update_element persisted');
    assert(!finalText.groupId, 'ungroup_elements cleared the group');
    assert(
      finalBoard.elements[finalBoard.elements.length - 1].id === rect.id,
      'bring_to_front moved the rectangle to the front',
    );

    const readBoard = textResult(
      await mcp.send('tools/call', { name: 'get_board', arguments: {} }),
    );
    assert(readBoard.elements.length === 3, 'get_board returns the snapshot');

    const listed = await mcp.send('resources/read', { uri: 'mori://boards' });
    const boards = JSON.parse(listed.contents[0].text);
    assert(
      boards.some((entry) => entry.id === board.id),
      'mori://boards resource lists the board',
    );

    const readResource = await mcp.send('resources/read', {
      uri: `mori://board/${board.id}`,
    });
    const resourceBoard = JSON.parse(readResource.contents[0].text);
    assert(resourceBoard.elements.length === 3, 'mori://board/{id} returns the board');

    const fetchBoard = async () =>
      (
        await fetch(`${BASE}/api/boards/${board.id}`, {
          headers: { authorization: `Bearer ${token.token}` },
        })
      ).json();

    // Connectors can be created between elements, and stay attached.
    const box2 = textResult(
      await mcp.send('tools/call', {
        name: 'add_rectangle',
        arguments: { boardId: board.id, x: 400, y: 220, width: 120, height: 60 },
      }),
    );
    const bound = textResult(
      await mcp.send('tools/call', {
        name: 'add_line',
        arguments: { boardId: board.id, fromId: box2.id, toId: rect.id },
      }),
    );
    assert(
      bound.startBinding?.elementId === box2.id && bound.endBinding?.elementId === rect.id,
      'add_line binds both ends',
    );

    const connected = await fetchBoard();
    const lineBefore = connected.elements.find((element) => element.id === bound.id);
    const boxBefore = connected.elements.find((element) => element.id === box2.id);
    assert(lineBefore.startBinding.elementId === box2.id, 'binding persisted');
    assert(
      onBoundary(lineBefore.points[0], boxBefore),
      'attached start sits on the target outline',
    );

    const movedBox = textResult(
      await mcp.send('tools/call', {
        name: 'move_element',
        arguments: { boardId: board.id, id: box2.id, dx: 40, dy: 30 },
      }),
    );
    assert(movedBox.reflowed.includes(bound.id), 'move_element reflows the attached connector');

    const afterMove = await fetchBoard();
    const lineAfter = afterMove.elements.find((element) => element.id === bound.id);
    const boxAfter = afterMove.elements.find((element) => element.id === box2.id);
    assert(lineAfter.startBinding.elementId === box2.id, 'binding survives a move');
    assert(
      lineAfter.points[0].x !== lineBefore.points[0].x ||
        lineAfter.points[0].y !== lineBefore.points[0].y,
      'attached end follows the moved shape',
    );
    assert(onBoundary(lineAfter.points[0], boxAfter), 'attached end stays on the outline');

    // Moving a bound connector must not snap its ends off the targets.
    textResult(
      await mcp.send('tools/call', {
        name: 'move_element',
        arguments: { boardId: board.id, id: bound.id, dx: 10, dy: 10 },
      }),
    );
    const afterLineMove = await fetchBoard();
    const shifted = afterLineMove.elements.find((element) => element.id === bound.id);
    assert(shifted.startBinding.elementId === box2.id, 'connector keeps its binding when moved');
    assert(
      onBoundary(shifted.points[0], boxAfter),
      'bound end stays attached after moving the connector',
    );

    // Deleting a target detaches its connectors and keeps the other binding.
    textResult(
      await mcp.send('tools/call', { name: 'delete_element', arguments: { boardId: board.id, id: box2.id } }),
    );
    const afterDelete = await fetchBoard();
    const detached = afterDelete.elements.find((element) => element.id === bound.id);
    assert(detached && !detached.startBinding, 'deleting a target detaches its connectors');
    assert(detached.endBinding.elementId === rect.id, 'the other binding is kept');

    // Semantic diagrams: nodes + edges in, laid out with attached connectors out.
    const madeDiagram = textResult(
      await mcp.send('tools/call', {
        name: 'create_diagram',
        arguments: { boardId: board.id,
          direction: 'right',
          nodes: [
            { id: 'a', label: 'Alpha' },
            { id: 'b', label: 'Beta' },
            { id: 'c', label: 'Gamma' },
          ],
          edges: [
            { from: 'a', to: 'b', label: 'one' },
            { from: 'b', to: 'c', label: 'two' },
            { from: 'a', to: 'c' },
          ],
        },
      }),
    );
    assert(
      madeDiagram.nodes.length === 3 && madeDiagram.edges.length === 3,
      'create_diagram creates nodes and edges',
    );

    const diagramBoard = await fetchBoard();
    const alpha = diagramBoard.elements.find((element) => element.id === madeDiagram.nodes[0].id);
    const beta = diagramBoard.elements.find((element) => element.id === madeDiagram.nodes[1].id);
    const gamma = diagramBoard.elements.find((element) => element.id === madeDiagram.nodes[2].id);
    assert(alpha && beta && gamma, 'diagram nodes persisted');
    assert(alpha.x < beta.x && beta.x < gamma.x, 'create_diagram lays ranks left to right');
    assert(alpha.x + alpha.width <= beta.x, 'layout leaves room between ranks');
    const firstEdge = diagramBoard.elements.find(
      (element) => element.id === madeDiagram.edges[0].id,
    );
    assert(
      firstEdge.startBinding.elementId === alpha.id &&
        firstEdge.endBinding.elementId === beta.id,
      'diagram edges are attached',
    );

    // Anchors on add_line (for parallel edges without a second round trip).
    const parallel = textResult(
      await mcp.send('tools/call', {
        name: 'add_line',
        arguments: { boardId: board.id,
          fromId: alpha.id,
          toId: beta.id,
          fromAnchor: { x: 1, y: 0.25 },
          toAnchor: { x: 0, y: 0.25 },
        },
      }),
    );
    assert(parallel.startBinding.anchor.y === 0.25, 'add_line accepts continuous anchors');
    const anchored = (await fetchBoard()).elements.find(
      (element) => element.id === parallel.id,
    );
    assert(
      Math.abs(anchored.points[0].y - (alpha.y + alpha.height * 0.25)) < 0.01,
      'anchor resolves to the normalized spot',
    );

    // Batched authoring: connectors can reference ids created in the same call.
    const batch = textResult(
      await mcp.send('tools/call', {
        name: 'add_elements',
        arguments: { boardId: board.id,
          elements: [
            {
              id: 'batch-box-1',
              type: 'rectangle',
              x: 1000,
              y: 120,
              width: 140,
              height: 70,
            },
            {
              id: 'batch-box-2',
              type: 'rectangle',
              x: 1240,
              y: 120,
              width: 140,
              height: 70,
            },
            {
              id: 'batch-line',
              type: 'line',
              points: [
                { x: 1140, y: 155 },
                { x: 1240, y: 155 },
              ],
              startArrowhead: 'none',
              endArrowhead: 'solid',
              startBinding: { elementId: 'batch-box-1', anchor: { x: 1, y: 0.5 } },
              endBinding: { elementId: 'batch-box-2', anchor: { x: 0, y: 0.5 } },
            },
          ],
        },
      }),
    );
    assert(batch.ids.length === 3, 'add_elements returns the created ids');
    const batched = await fetchBoard();
    const batchLine = batched.elements.find((element) => element.id === 'batch-line');
    assert(
      batchLine.startBinding.elementId === 'batch-box-1' &&
        batchLine.endBinding.elementId === 'batch-box-2',
      'batch connectors keep their bindings',
    );
    assert(
      Math.abs(batchLine.points[0].x - 1140) < 0.01 &&
        Math.abs(batchLine.points[1].x - 1240) < 0.01,
      'batch anchors resolve to the box edges',
    );

    // Incremental spatial ops: no coordinates to recompute by hand.
    const placed = textResult(
      await mcp.send('tools/call', {
        name: 'place_beside',
        arguments: { boardId: board.id, ids: ['batch-box-2'], beside: 'batch-box-1', side: 'right', gap: 40 },
      }),
    );
    assert(placed.dx === -60 && placed.dy === 0, 'place_beside moves to the exact gap');
    const placedBoard = await fetchBoard();
    const placedBox = placedBoard.elements.find((element) => element.id === 'batch-box-2');
    assert(placedBox.x === 1180 && placedBox.y === 120, 'place_beside aligns and repositions');
    const placedLine = placedBoard.elements.find((element) => element.id === 'batch-line');
    assert(
      Math.abs(placedLine.points[1].x - 1180) < 0.01,
      'place_beside reflows attached connectors',
    );

    textResult(
      await mcp.send('tools/call', {
        name: 'move_element',
        arguments: { boardId: board.id, id: 'batch-box-2', dy: 50 },
      }),
    );
    const aligned = textResult(
      await mcp.send('tools/call', {
        name: 'align_elements',
        arguments: { boardId: board.id, ids: ['batch-box-2'], axis: 'top', relativeTo: 'batch-box-1' },
      }),
    );
    assert(aligned.axis === 'top', 'align_elements reports the axis');
    const alignedBox = (await fetchBoard()).elements.find(
      (element) => element.id === 'batch-box-2',
    );
    assert(alignedBox.y === 120, 'align_elements snaps to the reference edge');

    // Labels on any element, and the compact read mode agents need to find them.
    textResult(
      await mcp.send('tools/call', {
        name: 'set_label',
        arguments: { boardId: board.id, id: 'batch-line', text: 'depends on' },
      }),
    );
    const summary = textResult(
      await mcp.send('tools/call', {
        name: 'get_board',
        arguments: { summary: true },
      }),
    );
    const summaryLine = summary.elements.find((element) => element.id === 'batch-line');
    assert(summaryLine.label === 'depends on', 'get_board summary carries labels');
    assert(
      summaryLine.bounds && typeof summaryLine.bounds.width === 'number',
      'get_board summary carries bounds',
    );
    assert(!('points' in summaryLine), 'get_board summary omits raw geometry');

    textResult(
      await mcp.send('tools/call', {
        name: 'set_label',
        arguments: { boardId: board.id, id: 'batch-line', text: '' },
      }),
    );
    const cleared = (await fetchBoard()).elements.find(
      (element) => element.id === 'batch-line',
    );
    assert(!cleared.text, 'an empty set_label clears the label');

    // Generic workshop regions + arrangement: visual boxes with region metadata.
    const createdRegions = textResult(
      await mcp.send('tools/call', {
        name: 'create_regions',
        arguments: {
          boardId: board.id,
          regions: [{ label: 'Bucket', x: 500, y: 400, width: 500, height: 300 }],
        },
      }),
    );
    assert(createdRegions.regions.length === 1, 'create_regions returns one region');
    const region = createdRegions.regions[0];
    assert(
      region.rectangleId && region.headerId && region.groupId,
      'create_regions returns rectangleId/headerId/groupId',
    );

    const noteA = textResult(
      await mcp.send('tools/call', {
        name: 'add_rectangle',
        arguments: { boardId: board.id, x: 520, y: 430, width: 160, height: 120 },
      }),
    );
    const noteB = textResult(
      await mcp.send('tools/call', {
        name: 'add_rectangle',
        arguments: { boardId: board.id, x: 520, y: 600, width: 160, height: 120 },
      }),
    );

    const arranged = textResult(
      await mcp.send('tools/call', {
        name: 'arrange_elements',
        arguments: { boardId: board.id, ids: [noteA.id, noteB.id], x: 520, y: 440, columns: 2 },
      }),
    );
    assert(arranged.placed.length === 2, 'arrange_elements returns each placed element');
    assert(
      arranged.bounds && typeof arranged.bounds.width === 'number',
      'arrange_elements returns the block bounds',
    );

    const regionBoard = await fetchBoard();
    const regionRect = regionBoard.elements.find((element) => element.id === region.rectangleId);
    const regionHeader = regionBoard.elements.find((element) => element.id === region.headerId);
    assert(
      regionRect.meta?.regionId === region.groupId &&
        regionRect.meta?.regionLabel === 'Bucket',
      'the region rectangle carries region metadata',
    );
    assert(
      regionHeader.meta?.regionId === region.groupId &&
        regionHeader.meta?.regionLabel === 'Bucket',
      'the region header carries region metadata',
    );
    assert(
      regionBoard.elements[0].id === region.rectangleId,
      'the region box is sent to the back of the z-order',
    );
    for (const placed of arranged.placed) {
      const element = regionBoard.elements.find((candidate) => candidate.id === placed.id);
      assert(
        element &&
          Math.abs(element.x - placed.x) < 0.01 &&
          Math.abs(element.y - placed.y) < 0.01,
        'arranged elements are packed where arrange_elements reported',
      );
    }

    const regionSummary = textResult(
      await mcp.send('tools/call', { name: 'get_board', arguments: { summary: true } }),
    );
    const rectSummary = regionSummary.elements.find(
      (element) => element.id === region.rectangleId,
    );
    assert(
      rectSummary.regionId === region.groupId && rectSummary.regionLabel === 'Bucket',
      'get_board summary carries regionId/regionLabel',
    );
    const noteSummary = regionSummary.elements.find((element) => element.id === noteA.id);
    assert(
      noteSummary.regionId === null && noteSummary.regionLabel === null,
      'non-region content has null region metadata',
    );

    // Mermaid import: semantic text in, editable shapes with connectors out.
    const imported = textResult(
      await mcp.send('tools/call', {
        name: 'import_mermaid',
        arguments: { boardId: board.id,
          mermaid: [
            'flowchart LR',
            '  A[Client] -->|HTTPS| B(Server)',
            '  B --> C((Database))',
            '  A --- C',
            '  classDef muted fill:#eee',
          ].join('\n'),
        },
      }),
    );
    assert(
      imported.imported.nodes === 3 && imported.imported.edges === 3,
      'import_mermaid parses nodes and edges',
    );
    assert(imported.direction === 'right', 'import_mermaid reads the flow direction');
    const importedBoard = await fetchBoard();
    const importedNodes = imported.nodes.map((node) =>
      importedBoard.elements.find((element) => element.id === node.id),
    );
    assert(
      importedNodes.every((node) => node && node.type === 'rectangle' || node.type === 'ellipse'),
      'imported nodes are shapes',
    );
    assert(
      importedBoard.elements.filter((element) => element.type === 'ellipse').length >= 2,
      'parenthesised Mermaid nodes become ellipses',
    );
    const importedEdge = importedBoard.elements.find(
      (element) => element.id === imported.edges[0].id,
    );
    assert(importedEdge.startBinding && importedEdge.endBinding, 'imported connectors are attached');

    // Regenerating with the same diagramId replaces the diagram in place.
    const regenerated = textResult(
      await mcp.send('tools/call', {
        name: 'import_mermaid',
        arguments: { boardId: board.id,
          diagramId: imported.diagramId,
          mermaid: [
            'flowchart LR',
            '  A[Client] -->|HTTPS| B(Server)',
            '  B --> C((Storage))',
          ].join('\n'),
        },
      }),
    );
    assert(regenerated.diagramId === imported.diagramId, 'regeneration keeps the diagram id');
    assert(
      regenerated.removed === 1,
      `regeneration deletes only the elements it no longer produces (removed ${regenerated.removed})`,
    );
    assert(
      regenerated.written < imported.nodes.length + imported.edges.length,
      `regeneration does not rewrite every element (wrote ${regenerated.written} of ${imported.nodes.length + imported.edges.length})`,
    );
    assert(
      regenerated.origin.x === imported.origin.x && regenerated.origin.y === imported.origin.y,
      'regeneration keeps the diagram where it was',
    );
    const regeneratedBoard = await fetchBoard();
    // Six old elements became five (three nodes, two edges): no duplicate copy.
    assert(
      regeneratedBoard.elements.length === importedBoard.elements.length - 1,
      'regeneration does not duplicate the diagram',
    );
    const databaseNode = imported.nodes.find((node) => node.label === 'Database');
    const storageNode = regenerated.nodes.find((node) => node.label === 'Storage');
    assert(
      databaseNode && storageNode && storageNode.id === databaseNode.id,
      'a relabelled node keeps its element id',
    );
    const droppedEdge = imported.edges.find(
      (edge) => edge.from === 'Client' && edge.to === 'Database',
    );
    assert(
      droppedEdge &&
        !regeneratedBoard.elements.some((element) => element.id === droppedEdge.id),
      'the dropped edge is deleted',
    );
    const clientNode = imported.nodes.find((node) => node.label === 'Client');
    assert(
      clientNode && regeneratedBoard.elements.some((element) => element.id === clientNode.id),
      'unchanged nodes keep their element id',
    );

    // Idempotency, independent of how a layout tweak spaces things: the same
    // spec again must write nothing at all.
    const repeated = textResult(
      await mcp.send('tools/call', {
        name: 'import_mermaid',
        arguments: {
          boardId: board.id,
          diagramId: imported.diagramId,
          mermaid: [
            'flowchart LR',
            '  A[Client] -->|HTTPS| B(Server)',
            '  B --> C((Storage))',
          ].join('\n'),
        },
      }),
    );
    assert(
      repeated.removed === 0 && repeated.written === 0,
      `an identical regeneration writes nothing (wrote ${repeated.written}, removed ${repeated.removed})`,
    );

    // A diagram from before node keys were stored: strip `meta` so the diagram
    // mode phase has to fall back to labels.
    const legacy = textResult(
      await mcp.send('tools/call', {
        name: 'create_diagram',
        arguments: { boardId: board.id, nodes: ['Alpha', 'Beta'], edges: [['Alpha', 'Beta']] },
      }),
    );
    const legacyDiagramId = legacy.diagramId;
    for (const element of (await fetchBoard()).elements.filter(
      (candidate) => candidate.groupId === legacyDiagramId,
    )) {
      const stripped = { ...element };
      delete stripped.meta;
      textResult(
        await mcp.send('tools/call', {
          name: 'update_element',
          arguments: { boardId: board.id, element: stripped },
        }),
      );
    }
    assert(
      regenerated.nodes.every((node) => {
        const element = regeneratedBoard.elements.find((candidate) => candidate.id === node.id);
        return element && element.groupId === imported.diagramId;
      }),
      'regenerated nodes carry the diagram id as their group',
    );

    // --- Diagram mode (the default surface) ---------------------------------
    // The narrow contract a weaker model gets: author with create_diagram only.
    mcp.proc.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 150));

    mcp = startMcp({
      MORI_URL: BASE,
      MORI_API_TOKEN: token.token,
      MORI_BOARD_ID: board.id,
    });
    const briefInit = await mcp.send('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'mori-e2e', version: '0.1.0' },
    });
    mcp.notify('notifications/initialized');
    assert(
      (briefInit.instructions ?? '').includes('create_diagram'),
      'initialize carries the diagram recipe',
    );

    const briefTools = (await mcp.send('tools/list', {})).tools
      .map((tool) => tool.name)
      .sort();
    assert(
      briefTools.join(',') ===
        [
          'create_board',
          'create_diagram',
          'edit_diagram',
          'get_board',
          'import_mermaid',
          'list_boards',
          'set_label',
        ]
          .sort()
          .join(','),
      `diagram mode exposes only the authoring surface (got ${briefTools.join(', ')})`,
    );

    const brief = textResult(
      await mcp.send('tools/call', {
        name: 'create_diagram',
        arguments: {
          boardId: board.id,
          nodes: ['Ingest', 'Transform', 'Store'],
          edges: [
            ['Ingest', 'Transform', 'raw'],
            ['Transform', 'Store', 'normalized'],
          ],
        },
      }),
    );
    assert(brief.nodes.length === 3, 'terse labels become nodes');
    assert(
      brief.edges.length === 2 && brief.edges[0].label === 'raw',
      'terse edge tuples keep their label',
    );
    assert(
      brief.ranks.length === 3 && brief.ranks[0][0] === 'Ingest',
      'ranks describe the layout',
    );
    assert(
      brief.outline.split('\n')[0] === 'Ingest → Transform (raw)',
      'the outline summarises the diagram',
    );

    const briefEdge = (await fetchBoard()).elements.find(
      (element) => element.id === brief.edges[0].id,
    );
    assert(
      briefEdge.startBinding && briefEdge.endBinding,
      'terse edges are bound at both ends',
    );

    // Semantic containers: nodes share a container group id, get a visible
    // label, and stay inside the managed diagram through edits.
    const containerDiagram = textResult(
      await mcp.send('tools/call', {
        name: 'create_diagram',
        arguments: {
          boardId: board.id,
          nodes: ['Gateway', 'Postgres', 'Redis'],
          edges: [
            ['Gateway', 'Postgres'],
            ['Gateway', 'Redis'],
          ],
          containers: [
            { id: 'storage', label: 'Storage', nodes: ['Postgres', 'Redis'] },
          ],
        },
      }),
    );
    assert(
      containerDiagram.containers.length === 1 &&
        containerDiagram.containers[0].label === 'Storage' &&
        containerDiagram.containers[0].nodes.length === 2,
      'create_diagram returns the container',
    );
    const groupedBoard = await fetchBoard();
    const gateway = groupedBoard.elements.find(
      (element) => element.id === containerDiagram.nodes.find((node) => node.label === 'Gateway').id,
    );
    const postgres = groupedBoard.elements.find(
      (element) => element.id === containerDiagram.nodes.find((node) => node.label === 'Postgres').id,
    );
    const redis = groupedBoard.elements.find(
      (element) => element.id === containerDiagram.nodes.find((node) => node.label === 'Redis').id,
    );
    assert(gateway && postgres && redis, 'container nodes persisted');
    assert(
      postgres.groupId === redis.groupId && postgres.groupId === containerDiagram.containers[0].id,
      'container members share the container group id',
    );
    assert(
      postgres.groupId !== gateway.groupId,
      'a container group is distinct from the diagram group',
    );
    const storageLabel = groupedBoard.elements.find(
      (element) => element.type === 'text' && element.meta?.kind === 'diagram-container-label',
    );
    assert(
      storageLabel && storageLabel.groupId === postgres.groupId,
      'the container label is grouped with its members',
    );
    assert(
      storageLabel.meta?.diagramId === containerDiagram.diagramId,
      'container elements carry the diagram id in meta',
    );

    const groupedSummary = textResult(
      await mcp.send('tools/call', { name: 'get_board', arguments: { summary: true } }),
    );
    const postgresSummary = groupedSummary.elements.find(
      (element) => element.id === postgres.id,
    );
    assert(
      postgresSummary.diagramId === containerDiagram.diagramId &&
        postgresSummary.container === 'Storage',
      'get_board summary exposes diagramId and container',
    );

    const containerEdit = textResult(
      await mcp.send('tools/call', {
        name: 'edit_diagram',
        arguments: {
          boardId: board.id,
          diagramId: containerDiagram.diagramId,
          containers: [
            { id: 'storage', label: 'Data stores', nodes: ['Postgres', 'Redis'] },
          ],
        },
      }),
    );
    assert(
      containerEdit.containers[0].label === 'Data stores',
      'edit_diagram relabels a container',
    );
    const renamedBoard = await fetchBoard();
    const postgresAfterRename = renamedBoard.elements.find(
      (element) => element.id === postgres.id,
    );
    const renamedLabel = renamedBoard.elements.find(
      (element) => element.type === 'text' && element.meta?.kind === 'diagram-container-label',
    );
    assert(
      postgresAfterRename.groupId === postgres.groupId,
      'a container rename keeps the group id',
    );
    assert(
      postgresAfterRename.x === postgres.x && postgresAfterRename.y === postgres.y,
      'a container rename does not move the node grid',
    );
    assert(
      renamedLabel &&
        renamedLabel.groupId === postgres.groupId &&
        (renamedLabel.text === 'Data stores' || renamedLabel.text?.text === 'Data stores'),
      'the visible label follows the rename',
    );

    const containerRemoved = textResult(
      await mcp.send('tools/call', {
        name: 'edit_diagram',
        arguments: { boardId: board.id, diagramId: containerDiagram.diagramId, containers: [] },
      }),
    );
    assert(
      containerRemoved.removedContainers.includes('Data stores'),
      'edit_diagram reports removed containers',
    );
    const ungroupedBoard = await fetchBoard();
    const postgresUngrouped = ungroupedBoard.elements.find(
      (element) => element.id === postgres.id,
    );
    assert(
      postgresUngrouped.groupId === containerDiagram.diagramId,
      'removing a container returns its members to the diagram group',
    );
    assert(
      !ungroupedBoard.elements.some((element) => element.id === renamedLabel.id),
      'removing a container deletes its visible label',
    );
    const groupedEdge = ungroupedBoard.elements.find(
      (element) => element.id === containerDiagram.edges[0].id,
    );
    assert(
      groupedEdge.startBinding && groupedEdge.endBinding,
      'container edits do not detach edges',
    );

    const twoContainers = await mcp.send('tools/call', {
      name: 'create_diagram',
      arguments: {
        boardId: board.id,
        nodes: ['A', 'B'],
        containers: [
          { label: 'One', nodes: ['A'] },
          { label: 'Two', nodes: ['A', 'B'] },
        ],
      },
    });
    assert(
      twoContainers.isError && twoContainers.content[0].text.includes('more than one container'),
      'a node cannot be in two containers',
    );

    const briefRegen = textResult(
      await mcp.send('tools/call', {
        name: 'create_diagram',
        arguments: {
          boardId: board.id,
          diagramId: brief.diagramId,
          nodes: ['Ingest', 'Transform', { label: 'Archive', shape: 'ellipse' }, 'Store'],
          edges: [
            ['Ingest', 'Transform', 'raw'],
            ['Transform', 'Store', 'normalized'],
            ['Store', 'Archive', 'cold'],
          ],
        },
      }),
    );
    assert(briefRegen.diagramId === brief.diagramId, 'regeneration keeps the diagram id');
    assert(
      briefRegen.removed === 0,
      `adding a node removes nothing (removed ${briefRegen.removed})`,
    );
    assert(
      briefRegen.written === 2,
      `adding one node and one edge writes only those (wrote ${briefRegen.written})`,
    );
    const idsByKey = new Map(briefRegen.nodes.map((node) => [node.key, node.id]));
    assert(
      brief.nodes.every((node) => idsByKey.get(node.key) === node.id),
      'existing nodes keep their element ids',
    );

    // Semantic editing: rename, add a branch, prune it — by name, not by id.
    const edited = textResult(
      await mcp.send('tools/call', {
        name: 'edit_diagram',
        arguments: {
          boardId: board.id,
          diagramId: brief.diagramId,
          renameNodes: [{ node: 'Transform', label: 'Normalize' }],
          addNodes: ['Publish'],
          addEdges: [['Archive', 'Publish', 'export']],
        },
      }),
    );
    const renamed = edited.nodes.find((node) => node.label === 'Normalize');
    assert(renamed, 'renameNodes relabels the node');
    assert(
      renamed.id === brief.nodes[1].id,
      'renaming keeps the element id (the key does not change)',
    );
    assert(
      edited.edges.some((edge) => edge.from === 'Archive' && edge.to === 'Publish'),
      'addEdges adds an edge between existing and new nodes',
    );
    assert(
      edited.ranks.some((rank) => rank.includes('Publish')),
      'the new node is laid out in a rank',
    );

    const pruned = textResult(
      await mcp.send('tools/call', {
        name: 'edit_diagram',
        arguments: { boardId: board.id, diagramId: brief.diagramId, removeNodes: ['Publish'] },
      }),
    );
    assert(pruned.removedNodes.includes('Publish'), 'removeNodes reports the node');
    assert(
      pruned.removedEdges.some((edge) => edge.includes('Publish')),
      'edges of a removed node go with it',
    );
    assert(
      !pruned.nodes.some((node) => node.label === 'Publish'),
      'the removed node is gone from the diagram',
    );

    const unchanged = textResult(
      await mcp.send('tools/call', {
        name: 'edit_diagram',
        arguments: {
          boardId: board.id,
          diagramId: brief.diagramId,
          renameNodes: [{ node: 'Ingest', label: 'Ingest' }],
        },
      }),
    );
    assert(
      unchanged.written === 0 && unchanged.removed === 0,
      `a no-op edit writes nothing (wrote ${unchanged.written}, removed ${unchanged.removed})`,
    );

    const unknownEdit = await mcp.send('tools/call', {
      name: 'edit_diagram',
      arguments: { boardId: board.id, diagramId: brief.diagramId, removeNodes: ['Nope'] },
    });
    assert(
      unknownEdit.isError && unknownEdit.content[0].text.includes('matches no node'),
      'edit_diagram names unknown nodes',
    );

    const missingDiagram = await mcp.send('tools/call', {
      name: 'edit_diagram',
      arguments: { boardId: board.id, diagramId: 'no-such-diagram', removeNodes: ['Ingest'] },
    });
    assert(
      missingDiagram.isError && missingDiagram.content[0].text.includes('no diagram'),
      'an unknown diagram id is an error',
    );

    // Diagrams made before node keys were stored still edit: keys fall back to
    // the labels (the draw phase stripped `meta` from one).
    const legacyEdit = textResult(
      await mcp.send('tools/call', {
        name: 'edit_diagram',
        arguments: {
          boardId: board.id,
          diagramId: legacyDiagramId,
          renameNodes: [{ node: 'Alpha', label: 'First' }],
        },
      }),
    );
    assert(
      legacyEdit.nodes.some((node) => node.label === 'First'),
      'edit_diagram falls back to labels for diagrams without stored keys',
    );

    const unknownNode = await mcp.send('tools/call', {
      name: 'create_diagram',
      arguments: { boardId: board.id, nodes: ['A', 'B'], edges: [['A', 'Nope']] },
    });
    assert(unknownNode.isError, 'an unknown edge endpoint is rejected');
    assert(
      unknownNode.content[0].text.includes('matches no node'),
      'the error names the known nodes',
    );

    const ambiguous = await mcp.send('tools/call', {
      name: 'create_diagram',
      arguments: {
        boardId: board.id,
        nodes: ['Client', 'Client', 'Server'],
        edges: [['Client', 'Server']],
      },
    });
    assert(
      ambiguous.isError && ambiguous.content[0].text.includes('ambiguous'),
      'duplicate labels make an endpoint ambiguous, and the error says so',
    );

    console.log(
      'MCP E2E PASS: draw mode -> edits -> connectors -> diagram -> mermaid -> stable ids; diagram mode -> terse spec -> ranks -> regenerate -> edit by name -> containers -> loud errors',
    );
  } finally {
    mcp?.proc.kill('SIGTERM');
    server.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (process.env.MORI_E2E_KEEP === '1') {
      console.log(`kept database at ${dbPath}`);
    } else {
      rmSync(dbPath, { force: true });
    }
  }
}

main().catch((error) => {
  console.error('MCP E2E FAIL:', error.message);
  process.exit(1);
});
