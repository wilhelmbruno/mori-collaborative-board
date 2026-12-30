// Multi-replica Redis/Valkey fanout e2e.
//
// Requires PostgreSQL and Redis/Valkey URLs:
//   MORI_TEST_POSTGRES_URL=postgres://mori:mori@127.0.0.1:5432/mori
//   MORI_TEST_REDIS_URL=redis://127.0.0.1:6379
//
// Boots two Mori servers sharing those services and verifies cross-pod edits,
// ordering, presence/cursors, agent attribution, subscriber-loss fail-closed
// recovery, board deletion, and SIGTERM drain/reconnect.
// Build first: (cd server && cargo build) && (cd client && npm run build)

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import net from 'node:net';
import WebSocket from '../client/node_modules/ws/index.js';
import { runMigrations } from './lib/migrate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const serverDir = join(root, 'server');
const binary = join(serverDir, 'target', 'debug', 'mori-server');
const staticDir = join(root, 'client', 'dist');

const Msg = { HELLO: 1, WELCOME: 2, EDIT: 4, APPLY: 5, PRESENCE: 9, CURSOR: 10 };
const PORT_A = 3995;
const PORT_B = 3996;

function stage(message) {
  console.error(`[fanout-e2e] ${message}`);
}

function assert(cond, message) {
  if (!cond) throw new Error(`assertion failed: ${message}`);
}

function encodeFrame(msgType, payload = {}) {
  const json = Buffer.from(JSON.stringify(payload));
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
  const length = b.readUInt32BE(3);
  return {
    msgType: b.readUInt8(2),
    payload: length === 0 ? {} : JSON.parse(b.subarray(8, 8 + length).toString('utf8')),
  };
}

function rect(id, x, y) {
  return {
    type: 'rectangle',
    id,
    x,
    y,
    width: 80,
    height: 60,
    stroke: { color: '#1e1e1e', width: 2, opacity: 1 },
    fill: { color: 'transparent', opacity: 1 },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, message, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      /* keep polling */
    }
    if (Date.now() > deadline) throw new Error(`timed out: ${message}`);
    await sleep(80);
  }
}

function startServer(port) {
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    MORI_AUTH_MODE: 'dev',
    MORI_ENV: 'development',
    MORI_DATABASE_URL: process.env.MORI_TEST_POSTGRES_URL,
    MORI_REDIS_URL: process.env.MORI_TEST_REDIS_URL,
    MORI_STATIC_DIR: staticDir,
    MORI_BIND: `127.0.0.1:${port}`,
    MORI_PUBLIC_URL: base,
    MORI_DRAIN_DELAY_SECS: '2',
    MORI_SHUTDOWN_GRACE_SECS: '1',
    MORI_RECONCILE_SECS: '1',
    RUST_LOG: 'info,mori_server::redis_hub=info',
  };
  const proc = spawn(binary, [], { cwd: serverDir, env, stdio: ['ignore', 'inherit', 'inherit'] });
  return { proc, port, base };
}

async function waitReady(base, expected = true, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const status = (await fetch(`${base}/readyz`)).status;
      if ((status === 200) === expected) return status;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`readyz timeout (${base}, expected=${expected})`);
    await sleep(100);
  }
}

class Client {
  constructor(ws, base) {
    this.ws = ws;
    this.base = base;
    this.messages = [];
    this.waiters = [];
    this.applies = [];
    this.closed = new Promise((resolve) => {
      ws.on('close', (code, reason) => resolve({ code, reason: Buffer.from(reason).toString() }));
    });
    ws.on('message', (data) => {
      const frame = decodeFrame(data);
      if (frame.msgType === Msg.APPLY) this.applies.push(frame.payload);
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(frame)) {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          clearTimeout(waiter.timer);
          waiter.resolve(frame);
          return;
        }
      }
      this.messages.push(frame);
    });
  }

  send(msgType, payload) {
    this.ws.send(encodeFrame(msgType, payload));
  }

  edit(element) {
    this.send(Msg.EDIT, { op: 'upsert_element', element });
  }

  waitFor(type, predicate = () => true, timeoutMs = 8000) {
    const match = (frame) => frame && frame.msgType === type && predicate(frame.payload);
    const existing = this.messages.find(match);
    if (existing) {
      this.messages.splice(this.messages.indexOf(existing), 1);
      return Promise.resolve(existing.payload);
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate: match, resolve: (f) => resolve(f.payload) };
      waiter.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        reject(new Error(`timed out waiting for msg ${type}`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
}

async function connect(port, boardId, headers = undefined) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?board=${boardId}`, { headers });
  const client = new Client(ws, `http://127.0.0.1:${port}`);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  client.send(Msg.HELLO, { clientVersion: 1 });
  const welcome = await client.waitFor(Msg.WELCOME);
  client.welcome = welcome;
  client.connectionId = welcome.connectionId;
  return client;
}

async function createBoard(base) {
  const res = await fetch(`${base}/api/boards`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Fanout E2E' }),
  });
  assert(res.status === 200, 'board created');
  return res.json();
}

function redisKillPubsub(redisUrl) {
  const parsed = new URL(redisUrl);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(parsed.port || 6379), parsed.hostname, () => {
      const parts = ['CLIENT', 'KILL', 'TYPE', 'pubsub'];
      let cmd = `*${parts.length}\r\n`;
      for (const part of parts) cmd += `$${Buffer.byteLength(part)}\r\n${part}\r\n`;
      socket.write(cmd);
    });
    let response = '';
    socket.on('data', (chunk) => {
      response += chunk.toString();
      if (response.includes('\r\n')) {
        socket.end();
        resolve(response.trim());
      }
    });
    socket.on('error', reject);
  });
}

async function main() {
  if (!process.env.MORI_TEST_POSTGRES_URL || !process.env.MORI_TEST_REDIS_URL) {
    throw new Error('set MORI_TEST_POSTGRES_URL and MORI_TEST_REDIS_URL to run fanout-e2e');
  }
  const env = {
    ...process.env,
    MORI_DATABASE_URL: process.env.MORI_TEST_POSTGRES_URL,
  };
  runMigrations(binary, { cwd: serverDir, env });

  const podA = startServer(PORT_A);
  const podB = startServer(PORT_B);
  const clients = [];
  const track = (client) => {
    clients.push(client);
    return client;
  };
  try {
    stage('waiting for two pods ready');
    await Promise.all([waitReady(podA.base), waitReady(podB.base)]);

    stage('cross-pod edits/presence/cursor/agent');
    // 1. Cross-pod edits, presence, cursors, concurrent ordering, agent attribution.
    const board = await createBoard(podA.base);
    const a = track(await connect(PORT_A, board.id));
    const b = track(await connect(PORT_B, board.id));
    await Promise.all([
      a.waitFor(Msg.PRESENCE, (p) => p.participants.length === 2),
      b.waitFor(Msg.PRESENCE, (p) => p.participants.length === 2),
    ]);

    a.edit(rect('a1', 10, 10));
    const [applyA1, applyB1] = await Promise.all([
      a.waitFor(Msg.APPLY, (p) => p.seq === 1),
      b.waitFor(Msg.APPLY, (p) => p.seq === 1),
    ]);
    assert(applyA1.edit.element.id === 'a1' && applyB1.edit.element.id === 'a1', 'edit crosses pods');
    assert(applyA1.origin === 'user', 'user origin');

    b.edit(rect('b1', 100, 10));
    await Promise.all([
      a.waitFor(Msg.APPLY, (p) => p.seq === 2),
      b.waitFor(Msg.APPLY, (p) => p.seq === 2),
    ]);
    const rest = await (await fetch(`${podA.base}/api/boards/${board.id}`)).json();
    assert(rest.elements.length === 2, 'both edits persisted');

    a.send(Msg.CURSOR, { x: 12, y: 34, selection: [] });
    const cursor = await b.waitFor(Msg.CURSOR, (p) => p.connectionId === a.connectionId);
    assert(cursor.x === 12 && cursor.y === 34, 'cursor crosses pods');

    a.applies.length = 0;
    b.applies.length = 0;
    a.edit(rect('c1', 200, 10));
    b.edit(rect('d1', 300, 10));
    await Promise.all([
      a.waitFor(Msg.APPLY, (p) => p.seq === 4),
      b.waitFor(Msg.APPLY, (p) => p.seq === 4),
    ]);
    await waitFor(() => a.applies.length >= 2 && b.applies.length >= 2, 'both concurrent applies');
    const seqsA = a.applies.map((p) => p.seq).sort((x, y) => x - y);
    const seqsB = b.applies.map((p) => p.seq).sort((x, y) => x - y);
    assert(JSON.stringify(seqsA) === '[3,4]' && JSON.stringify(seqsB) === '[3,4]', 'concurrent edits ordered');
    assert(a.applies.every((p, i) => i === 0 || p.seq > a.applies[i - 1].seq), 'pod A APPLY order');
    assert(b.applies.every((p, i) => i === 0 || p.seq > b.applies[i - 1].seq), 'pod B APPLY order');

    const token = await (
      await fetch(`${podA.base}/api/tokens`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'fanout-agent', boardId: board.id, expiresInDays: 1 }),
      })
    ).json();
    const agent = track(
      await connect(PORT_B, board.id, { authorization: `Bearer ${token.token}` }),
    );
    agent.edit(rect('agent1', 400, 10));
    const agentApply = await a.waitFor(Msg.APPLY, (p) => p.seq === 5);
    assert(agentApply.origin === 'agent', 'agent edit attributed across pods');

    stage('subscriber loss fail-closed');
    // 2. Subscriber loss (CLIENT KILL pubsub) -> fail closed, 503, recovery/resync.
    await redisKillPubsub(process.env.MORI_TEST_REDIS_URL);
    await Promise.all([a.closed, b.closed]);
    await waitReady(podA.base, false);
    await waitReady(podB.base, false);
    await waitReady(podA.base, true);
    await waitReady(podB.base, true);

    stage('reconnecting after recovery');
    const a2 = track(await connect(PORT_A, board.id));
    const b2 = track(await connect(PORT_B, board.id));
    const expectedIds = ['a1', 'b1', 'c1', 'd1', 'agent1'].sort();
    assert(
      JSON.stringify(a2.welcome.board.elements.map((e) => e.id).sort()) ===
        JSON.stringify(expectedIds),
      'reconnect WELCOME snapshot has all edits after outage',
    );
    assert(
      JSON.stringify(
        (await (await fetch(`${podB.base}/api/boards/${board.id}`)).json()).elements
          .map((e) => e.id)
          .sort(),
      ) === JSON.stringify(expectedIds),
      'all edits persisted before outage',
    );

    stage('board deletion');
    // 3. Board deletion closes sockets on both pods.
    await Promise.all([
      a2.waitFor(Msg.PRESENCE, (p) => p.participants.length === 2),
      b2.waitFor(Msg.PRESENCE, (p) => p.participants.length === 2),
    ]);
    const del = await fetch(`${podA.base}/api/boards/${board.id}`, { method: 'DELETE' });
    assert(del.status === 204, 'board deleted');
    const [closeA, closeB] = await Promise.all([a2.closed, b2.closed]);
    assert(closeA.reason === 'board deleted' && closeB.reason === 'board deleted', 'delete reason both pods');

    stage('SIGTERM drain');
    // 4. SIGTERM drain: unready + reject new WS, existing sockets close, reconnect works.
    const board2 = await createBoard(podB.base);
    const dA = track(await connect(PORT_A, board2.id));
    const dB = track(await connect(PORT_B, board2.id));
    dB.edit(rect('drain1', 50, 50));
    await dA.waitFor(Msg.APPLY, (p) => p.seq === 1);

    stage('killing pod A');
    const podAExited = new Promise((resolve) => podA.proc.once('exit', resolve));
    podA.proc.kill('SIGTERM');
    await waitReady(podA.base, false, 4000);
    const rejected = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT_A}/ws?board=${board2.id}`);
      ws.once('open', () => {
        ws.terminate();
        resolve(false);
      });
      ws.once('unexpected-response', (_req, res) => {
        ws.terminate();
        resolve(res.statusCode === 503);
      });
      ws.once('error', () => resolve(true));
    });
    assert(rejected, 'new WebSocket rejected while draining');
    stage('waiting for drained socket close');
    const drainClose = await dA.closed;
    assert(drainClose.reason !== 'board deleted', 'drain close is reconnectable');

    stage('reconnecting to pod B');
    const dA2 = track(await connect(PORT_B, board2.id));
    const snapshot = await (
      await fetch(`${podB.base}/api/boards/${board2.id}`)
    ).json();
    assert(snapshot.elements.some((e) => e.id === 'drain1'), 'committed edit survives drain');
    if (podA.proc.exitCode === null) {
      await Promise.race([
        podAExited,
        sleep(5000).then(() => {
          throw new Error('pod A did not exit after drain');
        }),
      ]);
    }

    console.log(
      'FANOUT E2E PASS: cross-pod edits/order/presence/cursor/agent, subscriber-loss fail-closed/recovery, board delete, SIGTERM drain',
    );
  } finally {
    for (const client of clients) {
      try {
        client.ws.close();
      } catch {
        /* ignore */
      }
    }
    for (const pod of [podA, podB]) {
      if (pod.proc.exitCode === null) pod.proc.kill('SIGKILL');
    }
  }
}

main().catch((err) => {
  console.error(`FANOUT E2E FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
