// Smoke-test the built container image (the shipped artifact, not the dev build).
//
// Requires a built image (`make image VERSION=...`) and Docker. Verifies the
// server refuses an unmigrated database, runs the image's `migrate` subcommand,
// then starts it in the production shape (read-only root FS, tmpfs /tmp, dropped
// caps, dev auth, SQLite on a bind-mounted host data dir at /data), checks
// health/readiness/static assets/MCP tarball, and drives a REST + WebSocket
// round trip.
//
//   make image-smoke VERSION=smoke
//   IMAGE=mori:smoke node scripts/image-smoke.mjs

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Msg, encodeFrame, decodeFrame } from './lib/frames.mjs';

const IMAGE = process.env.IMAGE || 'mori:dev';
const PORT = Number(process.env.MORI_SMOKE_PORT || 3997);
const BASE = `http://127.0.0.1:${PORT}`;
const CONTAINER = `mori-image-smoke-${process.pid}`;
const ROOT = fileURLToPath(new URL('..', import.meta.url));

function assert(cond, message) {
  if (!cond) throw new Error(`assertion failed: ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function docker(args) {
  return spawnSync('docker', args, { encoding: 'utf8' });
}

function containerRunning() {
  const result = docker(['inspect', '-f', '{{.State.Running}}', CONTAINER]);
  return result.status === 0 && result.stdout.trim() === 'true';
}

async function waitForHealth() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/healthz`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    if (!containerRunning()) {
      throw new Error('container exited before becoming healthy');
    }
    await sleep(200);
  }
  throw new Error('container did not become healthy within 30s');
}

async function checkStatic() {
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
  assert(html.includes('id="app"'), 'index has the app mount point');

  const assetPath = html.match(/\/assets\/[^"']+\.js/)?.[0];
  assert(assetPath, 'index references a hashed JS asset');
  const asset = await fetch(`${BASE}${assetPath}`);
  assert(asset.ok, 'hashed asset is served');
  assert(
    (asset.headers.get('cache-control') || '').includes('immutable'),
    'hashed assets are immutable',
  );
}

async function checkMcpTarball() {
  const res = await fetch(`${BASE}/downloads/mori-mcp.tgz`);
  assert(res.status === 200, 'MCP tarball is served');
  const dir = mkdtempSync(join(tmpdir(), 'mori-smoke-'));
  try {
    const tgz = join(dir, 'mori-mcp.tgz');
    writeFileSync(tgz, Buffer.from(await res.arrayBuffer()));
    const extracted = spawnSync('tar', ['-xzf', tgz, '-C', dir], { encoding: 'utf8' });
    assert(extracted.status === 0, `MCP tarball extracts (${extracted.stderr || 'tar failed'})`);
    const manifestPath = join(dir, 'package', 'package.json');
    assert(existsSync(manifestPath), 'MCP tarball contains package/package.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const expected = JSON.parse(
      readFileSync(join(ROOT, 'mcp', 'package.json'), 'utf8'),
    ).version;
    assert(
      manifest.version === expected,
      `MCP tarball version ${manifest.version} matches repo ${expected}`,
    );
    assert(
      existsSync(join(dir, 'package', 'dist', 'index.js')),
      'MCP tarball contains dist/index.js',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function roundTrip() {
  const createdRes = await fetch(`${BASE}/api/boards`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Image smoke' }),
  });
  assert(createdRes.status === 200, `board creation succeeds (${createdRes.status})`);
  const created = await createdRes.json();
  assert(created.id, 'board has an id');

  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws?board=${created.id}`);
  ws.binaryType = 'arraybuffer';

  const pending = [];
  let waiter = null;
  ws.onmessage = (event) => {
    const frame = decodeFrame(event.data);
    if (waiter) {
      const resolve = waiter;
      waiter = null;
      resolve(frame);
    } else {
      pending.push(frame);
    }
  };
  const nextFrame = () =>
    pending.length > 0
      ? Promise.resolve(pending.shift())
      : new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            waiter = null;
            reject(new Error('timed out waiting for frame'));
          }, 5000);
          waiter = (frame) => {
            clearTimeout(timer);
            resolve(frame);
          };
        });
  const waitForType = async (msgType) => {
    for (let i = 0; i < 20; i++) {
      const frame = await nextFrame();
      if (frame.msgType === msgType) return frame;
    }
    throw new Error(`did not receive frame type ${msgType}`);
  };

  try {
    await new Promise((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('websocket connection failed'));
    });
    ws.send(encodeFrame(Msg.HELLO, { clientVersion: 1 }));

    const welcome = await waitForType(Msg.WELCOME);
    assert(Array.isArray(welcome.payload.board?.elements), 'welcome carries a board');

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
    const apply = await waitForType(Msg.APPLY);
    assert(apply.payload.edit?.op === 'upsert_element', 'apply echoes the upsert');

    const stored = await (await fetch(`${BASE}/api/boards/${created.id}`)).json();
    assert(
      stored.elements.some((item) => item.id === element.id),
      'edit is persisted and read back',
    );
  } finally {
    try {
      ws.close();
    } catch {
      /* already closed */
    }
  }
}

async function main() {
  const dataDir = mkdtempSync(join(tmpdir(), 'mori-smoke-data-'));
  chmodSync(dataDir, 0o777);
  let created = false;
  try {
    const containerFlags = [
      '--read-only',
      '--tmpfs',
      '/tmp',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      '-v',
      `${dataDir}:/data`,
      '-e',
      'MORI_AUTH_MODE=dev',
      '-e',
      'MORI_DATABASE_URL=sqlite:///data/mori.db',
    ];

    // The server must refuse to boot against an unmigrated database.
    const unmigrated = docker([
      'run',
      '--rm',
      ...containerFlags,
      '-e',
      `MORI_PUBLIC_URL=${BASE}`,
      IMAGE,
    ]);
    assert(unmigrated.status !== 0, 'server refuses an unmigrated database');
    assert(
      /pending migrations/i.test(`${unmigrated.stdout || ''}${unmigrated.stderr || ''}`),
      'unmigrated startup reports pending migrations',
    );

    // The shipped image applies migrations through its `migrate` subcommand.
    const migrated = docker(['run', '--rm', ...containerFlags, IMAGE, 'migrate']);
    assert(
      migrated.status === 0,
      `image migration succeeds (${(migrated.stderr || migrated.stdout || '').trim()})`,
    );

    // No `--rm`: an early-exiting container must still exist when the catch
    // block reads its logs. Cleanup always happens in `finally`.
    const started = docker([
      'run',
      '-d',
      '--name',
      CONTAINER,
      ...containerFlags,
      '-p',
      `127.0.0.1:${PORT}:3000`,
      '-e',
      `MORI_PUBLIC_URL=${BASE}`,
      IMAGE,
    ]);
    if (started.status !== 0) {
      throw new Error(
        `docker run failed for ${IMAGE}: ${(started.stderr || started.stdout || '').trim()}`,
      );
    }
    created = true;

    await waitForHealth();
    await checkStatic();
    await checkMcpTarball();
    await roundTrip();
  } catch (err) {
    if (created) {
      const logs = docker(['logs', CONTAINER]);
      if (logs.status === 0 && (logs.stdout || logs.stderr)) {
        console.error('--- container logs ---');
        if (logs.stdout) process.stderr.write(logs.stdout);
        if (logs.stderr) process.stderr.write(logs.stderr);
        if (!logs.stdout.endsWith('\n') && !logs.stderr.endsWith('\n')) {
          process.stderr.write('\n');
        }
      }
    }
    throw err;
  } finally {
    docker(['rm', '-f', CONTAINER]);
    rmSync(dataDir, { recursive: true, force: true });
  }
  console.log(`Image smoke OK: ${IMAGE}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
