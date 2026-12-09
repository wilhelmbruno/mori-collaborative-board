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

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = join(here, '..', 'server');
const binary = join(serverDir, 'target', 'debug', 'mori-server');
const adapter = join(here, '..', 'mcp', 'dist', 'index.js');
const dbPath = join(serverDir, 'mcp-e2e.db');
const BASE = 'http://127.0.0.1:3998';

function assert(cond, message) {
  if (!cond) throw new Error(`assertion failed: ${message}`);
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
  const server = spawn(binary, [], {
    cwd: serverDir,
    env: {
      ...process.env,
      MORI_AUTH_MODE: 'dev',
      MORI_DATABASE_URL: 'sqlite://mcp-e2e.db',
      MORI_STATIC_DIR: '../client/dist',
      MORI_BIND: '127.0.0.1:3998',
      MORI_PUBLIC_URL: BASE,
      RUST_LOG: 'warn',
    },
    stdio: 'inherit',
  });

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
    ]) {
      assert(names.includes(required), `tools/list includes ${required}`);
    }

    const rect = textResult(
      await mcp.send('tools/call', {
        name: 'add_rectangle',
        arguments: { x: 10, y: 20, width: 120, height: 60, text: 'Agent box' },
      }),
    );
    assert(rect.id, 'add_rectangle returns an id');

    const line = textResult(
      await mcp.send('tools/call', {
        name: 'add_line',
        arguments: { fromX: 200, fromY: 20, toX: 320, toY: 90, label: 'edge' },
      }),
    );
    assert(line.id, 'add_line returns an id');

    const text = textResult(
      await mcp.send('tools/call', {
        name: 'add_text',
        arguments: { x: 40, y: 140, text: 'hello from the agent' },
      }),
    );
    assert(text.id, 'add_text returns an id');

    const moved = textResult(
      await mcp.send('tools/call', {
        name: 'move_element',
        arguments: { id: rect.id, dx: 5, dy: 7 },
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
        arguments: {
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
        arguments: { ids: [rect.id, text.id] },
      }),
    );
    assert(grouped.groupId, 'group_elements returns a group id');

    const fronted = textResult(
      await mcp.send('tools/call', {
        name: 'bring_to_front',
        arguments: { ids: [rect.id] },
      }),
    );
    assert(fronted.ids.length === 1, 'bring_to_front returns the ids');

    textResult(
      await mcp.send('tools/call', {
        name: 'ungroup_elements',
        arguments: { ids: [rect.id, text.id] },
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

    console.log('MCP E2E PASS: initialize -> tools -> edits -> resources');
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
