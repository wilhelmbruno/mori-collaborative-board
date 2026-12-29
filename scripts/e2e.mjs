// End-to-end smoke test for the vertical slice (see docs/decisions/adr-0004).
//
// Spawns the built server, then drives REST + a WebSocket EDIT/APPLY round trip
// and verifies the edit was persisted. Run from the repo root:
//
//   node scripts/e2e.mjs

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { rmSync } from 'node:fs';
import { runMigrations } from './lib/migrate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = join(here, '..', 'server');
const binary = join(serverDir, 'target', 'debug', 'mori-server');
const dbPath = join(serverDir, 'e2e-test.db');
const BASE = 'http://127.0.0.1:3999';

const Msg = { HELLO: 1, WELCOME: 2, EDIT: 4, APPLY: 5, PRESENCE: 9, CURSOR: 10 };

function encodeFrame(msgType, payload) {
  const json = Buffer.from(JSON.stringify(payload ?? {}));
  const buf = Buffer.alloc(8 + json.length);
  buf.writeUInt16BE(1, 0);
  buf.writeUInt8(msgType, 2);
  buf.writeUInt32BE(json.length, 3);
  buf.writeUInt8(0, 7);
  json.copy(buf, 8);
  return buf;
}

function decodeFrame(data) {
  const b = Buffer.from(data);
  const msgType = b.readUInt8(2);
  const len = b.readUInt32BE(3);
  const payload = JSON.parse(b.subarray(8, 8 + len).toString('utf8'));
  return { msgType, payload };
}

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
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not become healthy');
}

async function main() {
  rmSync(dbPath, { force: true });
  const env = {
    ...process.env,
    MORI_DATABASE_URL: 'sqlite://e2e-test.db',
    MORI_STATIC_DIR: '../client/dist',
    MORI_BIND: '127.0.0.1:3999',
    MORI_PUBLIC_URL: 'http://127.0.0.1:3999',
    RUST_LOG: 'warn',
  };
  runMigrations(binary, { cwd: serverDir, env });
  const server = spawn(binary, [], { cwd: serverDir, env, stdio: 'inherit' });

  try {
    await waitForHealth();

    // SPA deep links are served with 200; unknown API paths stay 404.
    const spa = await fetch(`${BASE}/invite/example`);
    assert(spa.status === 200, 'SPA deep links return 200');
    assert((await spa.text()).includes('id="app"'), 'SPA deep link serves index.html');
    const api404 = await fetch(`${BASE}/api/not-a-route`);
    assert(api404.status === 404, 'unknown API routes return 404');

    // Readiness, security headers, and static cache policy.
    const ready = await fetch(`${BASE}/readyz`);
    assert(ready.status === 200, 'readiness endpoint is healthy');

    const root = await fetch(`${BASE}/`);
    assert(root.status === 200, 'index is served');
    assert(
      root.headers.get('x-content-type-options') === 'nosniff',
      'security headers are set',
    );
    assert(
      root.headers.get('content-security-policy')?.includes("default-src 'self'"),
      'content-security-policy is set',
    );
    assert(root.headers.get('cache-control') === 'no-cache', 'index is not cached');
    const html = await root.text();
    const assetPath = html.match(/\/assets\/[^"']+\.js/)?.[0];
    if (assetPath) {
      const asset = await fetch(`${BASE}${assetPath}`);
      assert(asset.ok, 'hashed asset is served');
      assert(
        (asset.headers.get('cache-control') || '').includes('immutable'),
        'hashed assets are immutable',
      );
    }
    const apiHeaders = await fetch(`${BASE}/api/boards`);
    assert(
      apiHeaders.headers.get('cache-control') === 'no-store',
      'API responses are not cached',
    );

    // Create a board via REST.
    const created = await (
      await fetch(`${BASE}/api/boards`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'E2E' }),
      })
    ).json();
    assert(created.id, 'board has id');

    // Invitations: the owner mints a link; another user accepts and gains access.
    const inviteRes = await fetch(`${BASE}/api/boards/${created.id}/invites`, { method: 'POST' });
    assert(inviteRes.status === 200, 'owner can create an invite link');
    const invite = await inviteRes.json();
    assert(invite.token, 'invite carries a token');
    assert(invite.url.includes(`/invite/${invite.token}`), 'invite carries a shareable URL');
    assert(new Date(invite.expiresAt).getTime() > Date.now(), 'invite expires in the future');

    const acceptAsBob = await fetch(`${BASE}/api/invites/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Mori-Test-User': 'bob' },
      body: JSON.stringify({ token: invite.token }),
    });
    assert(acceptAsBob.status === 200, 'invited user can accept');
    const accepted = await acceptAsBob.json();
    assert(accepted.boardId === created.id, 'accept returns the board id');

    const bobBoard = await fetch(`${BASE}/api/boards/${created.id}`, {
      headers: { 'X-Mori-Test-User': 'bob' },
    });
    assert(bobBoard.ok, 'collaborator can read the shared board');
    const bobBoards = await (
      await fetch(`${BASE}/api/boards`, { headers: { 'X-Mori-Test-User': 'bob' } })
    ).json();
    assert(
      bobBoards.some((board) => board.id === created.id),
      'shared board appears in the collaborator\'s list',
    );

    const bobInvite = await fetch(`${BASE}/api/boards/${created.id}/invites`, {
      method: 'POST',
      headers: { 'X-Mori-Test-User': 'bob' },
    });
    assert(bobInvite.status === 403, 'collaborators cannot mint invites');

    // Revocation bumps the board epoch, invalidating links minted before it.
    const revoke = await fetch(`${BASE}/api/boards/${created.id}/invites`, { method: 'DELETE' });
    assert(revoke.status === 204, 'owner can revoke invite links');

    const acceptRevoked = await fetch(`${BASE}/api/invites/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Mori-Test-User': 'carol' },
      body: JSON.stringify({ token: invite.token }),
    });
    assert(acceptRevoked.status === 400, 'revoked invite is rejected');

    const freshInvite = await (
      await fetch(`${BASE}/api/boards/${created.id}/invites`, { method: 'POST' })
    ).json();
    const acceptCarol = await fetch(`${BASE}/api/invites/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Mori-Test-User': 'carol' },
      body: JSON.stringify({ token: freshInvite.token }),
    });
    assert(acceptCarol.status === 200, 'a freshly minted invite works after revocation');

    const bobRevoke = await fetch(`${BASE}/api/boards/${created.id}/invites`, {
      method: 'DELETE',
      headers: { 'X-Mori-Test-User': 'bob' },
    });
    assert(bobRevoke.status === 403, 'collaborators cannot revoke invites');

    // API tokens: board-scoped bearer auth for non-browser clients (agents).
    const tokenRes = await fetch(`${BASE}/api/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'e2e-agent', boardId: created.id, expiresInDays: 1 }),
    });
    assert(tokenRes.status === 200, 'a session can create an API token');
    const createdToken = await tokenRes.json();
    assert(createdToken.token.startsWith('mori_pat_'), 'token has the expected prefix');
    assert(createdToken.boardId === created.id, 'token is board-scoped');
    assert(createdToken.expiresAt, 'token has an expiry');

    const tokenHeaders = { authorization: `Bearer ${createdToken.token}` };
    const tokenMe = await fetch(`${BASE}/api/me`, { headers: tokenHeaders });
    assert(tokenMe.status === 200, 'bearer token authenticates REST requests');

    const tokenBoards = await (
      await fetch(`${BASE}/api/boards`, { headers: tokenHeaders })
    ).json();
    assert(
      tokenBoards.length === 1 && tokenBoards[0].id === created.id,
      'a board-scoped token lists only its board',
    );

    const tokenBoard = await fetch(`${BASE}/api/boards/${created.id}`, { headers: tokenHeaders });
    assert(tokenBoard.ok, 'a board-scoped token can read its board');

    const otherBoard = await fetch(
      `${BASE}/api/boards/00000000-0000-0000-0000-000000000000`,
      { headers: tokenHeaders },
    );
    assert(otherBoard.status === 403, 'a board-scoped token cannot read another board');

    const tokenCreateBoard = await fetch(`${BASE}/api/boards`, {
      method: 'POST',
      headers: { ...tokenHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'nope' }),
    });
    assert(tokenCreateBoard.status === 403, 'a board-scoped token cannot create boards');

    const tokenCreateToken = await fetch(`${BASE}/api/tokens`, {
      method: 'POST',
      headers: { ...tokenHeaders, 'content-type': 'application/json' },
      body: '{}',
    });
    assert(tokenCreateToken.status === 403, 'API tokens cannot mint other tokens');

    const tokenInvite = await fetch(`${BASE}/api/boards/${created.id}/invites`, {
      method: 'POST',
      headers: tokenHeaders,
    });
    assert(tokenInvite.status === 403, 'API tokens cannot mint invites');

    const tokensList = await (await fetch(`${BASE}/api/tokens`)).json();
    assert(
      tokensList.some((token) => token.id === createdToken.id),
      'session can list API tokens',
    );

    const revokeToken = await fetch(`${BASE}/api/tokens/${createdToken.id}`, { method: 'DELETE' });
    assert(revokeToken.status === 204, 'session can revoke an API token');
    const afterRevoke = await fetch(`${BASE}/api/me`, { headers: tokenHeaders });
    assert(afterRevoke.status === 401, 'a revoked token is rejected');

    // Drive the WebSocket: HELLO -> WELCOME -> EDIT -> APPLY.
    const ws = new WebSocket(`ws://127.0.0.1:3999/ws?board=${created.id}`);
    ws.binaryType = 'arraybuffer';

    const pending = [];
    let resolveFrame;
    const nextFrame = () =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolveFrame = undefined;
          reject(new Error('timed out waiting for frame'));
        }, 5000);
        resolveFrame = (frame) => {
          clearTimeout(timer);
          resolve(frame);
        };
      });
    const takeFrame = async () => pending.shift() ?? (await nextFrame());
    const takePresence = async (count) => {
      for (;;) {
        const frame = await takeFrame();
        if (frame.msgType === Msg.PRESENCE && frame.payload.participants.length === count) {
          return frame;
        }
      }
    };
    const takeCursor = async () => {
      for (;;) {
        const frame = await takeFrame();
        if (frame.msgType === Msg.CURSOR) return frame;
      }
    };
    ws.onmessage = (ev) => {
      const frame = decodeFrame(ev.data);
      if (resolveFrame) {
        const r = resolveFrame;
        resolveFrame = undefined;
        r(frame);
      } else {
        pending.push(frame);
      }
    };

    const opened = new Promise((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('ws error'));
    });
    await opened;
    ws.send(encodeFrame(Msg.HELLO, { clientVersion: 1 }));

    const welcome = pending.shift() ?? (await nextFrame());
    assert(welcome.msgType === Msg.WELCOME, 'first frame is WELCOME');
    assert(Array.isArray(welcome.payload.board.elements), 'welcome carries board');

    // Presence: joining broadcasts a roster snapshot that includes this user.
    const me = await (await fetch(`${BASE}/api/me`)).json();
    const initialPresence = await takePresence(1);
    const self = initialPresence.payload.participants[0];
    assert(self.userId === me.id, 'roster includes the current user');
    assert(self.displayName === me.displayName, 'roster carries the display name');

    const element = {
      id: '11111111-1111-1111-1111-111111111111',
      type: 'rectangle',
      x: 10,
      y: 20,
      width: 100,
      height: 50,
      stroke: { color: '#1e1e1e', width: 2, opacity: 1 },
      fill: { color: 'transparent', opacity: 1 },
    };
    ws.send(encodeFrame(Msg.EDIT, { op: 'upsert_element', element }));

    const apply = pending.shift() ?? (await nextFrame());
    assert(apply.msgType === Msg.APPLY, 'second frame is APPLY');
    assert(apply.payload.seq >= 1, 'apply has sequence');
    assert(apply.payload.edit.op === 'upsert_element', 'apply is upsert');

    // Move: upsert the same id with translated geometry (how drag-move persists).
    const moved = { ...element, x: element.x + 50, y: element.y + 25 };
    ws.send(encodeFrame(Msg.EDIT, { op: 'upsert_element', element: moved }));
    const applyMove = pending.shift() ?? (await nextFrame());
    assert(applyMove.msgType === Msg.APPLY, 'move frame is APPLY');
    assert(applyMove.payload.seq >= 2, 'move apply has higher sequence');

    // A text element (exercises a non-rectangle tool type over the wire).
    const textElement = {
      id: '22222222-2222-2222-2222-222222222222',
      type: 'text',
      x: 40,
      y: 40,
      text: 'hello',
      fontFamily: 'sans-serif',
      fontSize: 20,
      horizontalAlign: 'left',
      verticalAlign: 'top',
    };
    ws.send(encodeFrame(Msg.EDIT, { op: 'upsert_element', element: textElement }));
    const apply2 = pending.shift() ?? (await nextFrame());
    assert(apply2.msgType === Msg.APPLY, 'text frame is APPLY');
    assert(apply2.payload.seq >= 3, 'text apply has higher sequence');

    // An arrow (line with an end arrowhead).
    const arrowElement = {
      id: '33333333-3333-3333-3333-333333333333',
      type: 'line',
      points: [
        { x: 100, y: 100 },
        { x: 260, y: 180 },
      ],
      stroke: { color: '#1e1e1e', width: 2, opacity: 1 },
      startArrowhead: 'none',
      endArrowhead: 'solid',
    };
    ws.send(encodeFrame(Msg.EDIT, { op: 'upsert_element', element: arrowElement }));
    const applyArrow = pending.shift() ?? (await nextFrame());
    assert(applyArrow.msgType === Msg.APPLY, 'arrow frame is APPLY');
    assert(applyArrow.payload.seq >= 4, 'arrow apply has higher sequence');

    // Delete the rectangle (the path used by Delete-key / eraser selection).
    ws.send(encodeFrame(Msg.EDIT, { op: 'delete_element', id: element.id }));
    const applyDelete = pending.shift() ?? (await nextFrame());
    assert(applyDelete.msgType === Msg.APPLY, 'delete frame is APPLY');
    assert(applyDelete.payload.seq >= 5, 'delete apply has higher sequence');
    assert(applyDelete.payload.edit.op === 'delete_element', 'apply reflects delete');

    // Group the text + arrow, then bring the text to the front (z-order).
    const groupId = 'grp-e2e';
    ws.send(
      encodeFrame(Msg.EDIT, {
        op: 'set_group',
        ids: [textElement.id, arrowElement.id],
        groupId,
      }),
    );
    const applyGroup = pending.shift() ?? (await nextFrame());
    assert(applyGroup.msgType === Msg.APPLY, 'group frame is APPLY');
    assert(applyGroup.payload.seq >= 6, 'group apply has higher sequence');

    ws.send(encodeFrame(Msg.EDIT, { op: 'reorder', ids: [textElement.id], position: 'front' }));
    const applyOrder = pending.shift() ?? (await nextFrame());
    assert(applyOrder.msgType === Msg.APPLY, 'reorder frame is APPLY');
    assert(applyOrder.payload.seq >= 7, 'reorder apply has higher sequence');

    // Batch: several edits in one frame are applied atomically — one revision,
    // one APPLY and (for a human) one undo step. This is the agent adapter path.
    const batchA = {
      id: '44444444-4444-4444-4444-444444444444',
      type: 'rectangle',
      x: 10,
      y: 300,
      width: 80,
      height: 40,
      stroke: { color: '#1e1e1e', width: 2, opacity: 1 },
      fill: { color: 'transparent', opacity: 1 },
    };
    const batchB = { ...batchA, id: '55555555-5555-5555-5555-555555555555', x: 120 };
    ws.send(
      encodeFrame(Msg.EDIT, {
        op: 'batch',
        edits: [
          { op: 'upsert_element', element: batchA },
          { op: 'upsert_element', element: batchB },
        ],
      }),
    );
    const applyBatch = pending.shift() ?? (await nextFrame());
    assert(applyBatch.msgType === Msg.APPLY, 'batch frame is APPLY');
    assert(applyBatch.payload.edit.op === 'batch', 'apply reflects the batch');
    assert(applyBatch.payload.edit.edits.length === 2, 'batch carries both edits');
    assert(
      applyBatch.payload.seq === applyOrder.payload.seq + 1,
      'a batch advances the revision exactly once',
    );
    const afterBatch = await (
      await fetch(`${BASE}/api/boards/${created.id}`)
    ).json();
    assert(
      afterBatch.elements.some((element) => element.id === batchA.id) &&
        afterBatch.elements.some((element) => element.id === batchB.id),
      'both batch elements are persisted',
    );

    // Clean up so the later persistence checks see the original element set.
    ws.send(
      encodeFrame(Msg.EDIT, {
        op: 'batch',
        edits: [
          { op: 'delete_element', id: batchA.id },
          { op: 'delete_element', id: batchB.id },
        ],
      }),
    );
    const applyBatchDelete = pending.shift() ?? (await nextFrame());
    assert(applyBatchDelete.msgType === Msg.APPLY, 'batch delete frame is APPLY');
    assert(applyBatchDelete.payload.edit.op === 'batch', 'apply reflects the batch delete');

    // Presence: a second, distinct collaborator appears in the roster, then leaves.
    const ws2 = new WebSocket(`ws://127.0.0.1:3999/ws?board=${created.id}&as=bob`);
    ws2.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      ws2.onopen = () => resolve();
      ws2.onerror = () => reject(new Error('second ws error'));
    });
    ws2.send(encodeFrame(Msg.HELLO, { clientVersion: 1 }));

    const joined = await takePresence(2);
    assert(
      joined.payload.participants.some((p) => p.userId === me.id),
      'roster includes the board owner',
    );
    assert(
      joined.payload.participants.some((p) => p.displayName === 'bob'),
      'roster includes the invited collaborator',
    );

    // Live cursors: the server enriches and relays the sender's pointer.
    ws2.send(encodeFrame(Msg.CURSOR, { x: 321, y: 123, selection: [] }));
    const cursor = await takeCursor();
    assert(cursor.payload.x === 321 && cursor.payload.y === 123, 'cursor coordinates are relayed');
    assert(cursor.payload.displayName === 'bob', 'cursor carries the sender identity');
    assert(cursor.payload.connectionId, 'cursor carries a connection id');

    ws2.close();
    const reverted = await takePresence(1);
    assert(reverted.payload.participants[0].userId === me.id, 'closed connection leaves the roster');

    ws.close();

    // Verify persistence via REST.
    const stored = await (await fetch(`${BASE}/api/boards/${created.id}`)).json();
    assert(stored.elements.length === 2, 'delete removed the rectangle');
    assert(!stored.elements.some((e) => e.id === element.id), 'rectangle is gone');
    const persistedText = stored.elements.find((e) => e.type === 'text');
    assert(persistedText && persistedText.id === textElement.id, 'text element persisted');
    const persistedArrow = stored.elements.find((e) => e.id === arrowElement.id);
    assert(persistedArrow, 'arrow element persisted');
    assert(persistedArrow.endArrowhead === 'solid', 'arrow end arrowhead persisted');
    assert(persistedArrow.startArrowhead === 'none', 'arrow start has no head');
    assert(
      stored.elements.every((e) => e.groupId === groupId),
      'both elements share the group',
    );
    assert((stored.groups ?? []).some((g) => g.id === groupId), 'group definition persisted');
    assert(
      stored.elements[stored.elements.length - 1].id === textElement.id,
      'text was brought to the front',
    );

    // Dev auth test-identity override: distinct users are isolated.
    const aliceBoard = await (
      await fetch(`${BASE}/api/boards`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Mori-Test-User': 'alice' },
        body: JSON.stringify({ title: 'alice' }),
      })
    ).json();
    const asBob = await fetch(`${BASE}/api/boards/${aliceBoard.id}`, {
      headers: { 'X-Mori-Test-User': 'bob' },
    });
    assert(asBob.status === 404, 'bob cannot see alice\'s board');
    const asAlice = await fetch(`${BASE}/api/boards/${aliceBoard.id}`, {
      headers: { 'X-Mori-Test-User': 'alice' },
    });
    assert(asAlice.ok, 'alice can see her own board');

    // Deleting drawings: owner-only, cascades, and closes a live room with a reason.
    const doomed = await (
      await fetch(`${BASE}/api/boards`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'doomed' }),
      })
    ).json();

    const collaboratorDelete = await fetch(`${BASE}/api/boards/${created.id}`, {
      method: 'DELETE',
      headers: { 'X-Mori-Test-User': 'bob' },
    });
    assert(collaboratorDelete.status === 403, 'a collaborator cannot delete the board');

    const strangerDelete = await fetch(`${BASE}/api/boards/${doomed.id}`, {
      method: 'DELETE',
      headers: { 'X-Mori-Test-User': 'bob' },
    });
    assert(strangerDelete.status === 404, 'a stranger cannot even see the board');

    const deleteToken = await (
      await fetch(`${BASE}/api/tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json();
    const tokenDelete = await fetch(`${BASE}/api/boards/${doomed.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${deleteToken.token}` },
    });
    assert(tokenDelete.status === 403, 'API tokens cannot delete boards');

    // A live connection must be told to leave rather than silently reconnect.
    const wsDel = new WebSocket(`ws://127.0.0.1:3999/ws?board=${doomed.id}`);
    wsDel.binaryType = 'arraybuffer';
    await new Promise((resolve, reject) => {
      wsDel.onopen = () => resolve();
      wsDel.onerror = () => reject(new Error('delete ws error'));
    });
    wsDel.send(encodeFrame(Msg.HELLO, { clientVersion: 1 }));
    await new Promise((resolve) => {
      wsDel.onmessage = () => resolve();
    });
    const closedEvent = new Promise((resolve) => {
      wsDel.onclose = (event) => resolve(event);
    });
    const delRes = await fetch(`${BASE}/api/boards/${doomed.id}`, { method: 'DELETE' });
    assert(delRes.status === 204, 'the owner deletes the board (204)');
    const closeEvent = await closedEvent;
    assert(closeEvent.reason === 'board deleted', 'the live room closes with a reason');

    const afterDelete = await (await fetch(`${BASE}/api/boards`)).json();
    assert(
      !afterDelete.some((board) => board.id === doomed.id),
      'the deleted board is gone from the list',
    );
    const repeatDelete = await fetch(`${BASE}/api/boards/${doomed.id}`, { method: 'DELETE' });
    assert(repeatDelete.status === 404, 'deleting the same board again is a 404');

    console.log(
      'E2E PASS: ... -> persisted; invites; presence; cursor relay; API tokens; identity isolation; board deletion',
    );
  } finally {
    server.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    if (process.env.MORI_E2E_KEEP === '1') {
      console.log(`kept database at ${dbPath}`);
    } else {
      rmSync(dbPath, { force: true });
    }
  }
}

main().catch((err) => {
  console.error('E2E FAIL:', err.message);
  process.exit(1);
});
