// Test server harness for Playwright (and any other UI testing).
//
// Runs the built Rust server in dev auth mode against a throwaway SQLite
// database and serves the built client from `client/dist`. Playwright's
// `webServer` starts this and waits for `/healthz`.
//
// Requires the server binary and client bundle to be built first:
//   (cd server && cargo build) && (cd client && npm run build)

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { runMigrations } from './lib/migrate.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..');
const binary = join(repoRoot, 'server', 'target', 'debug', 'mori-server');
const staticDir = join(repoRoot, 'client', 'dist');
const workDir = mkdtempSync(join(tmpdir(), 'mori-pw-'));
const env = {
  ...process.env,
  MORI_AUTH_MODE: 'dev',
  MORI_BIND: '127.0.0.1:3100',
  MORI_PUBLIC_URL: 'http://127.0.0.1:3100',
  MORI_DATABASE_URL: 'sqlite://mori.db',
  MORI_STATIC_DIR: staticDir,
  RUST_LOG: 'warn',
};

try {
  runMigrations(binary, { cwd: workDir, env });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  rmSync(workDir, { recursive: true, force: true });
  process.exit(1);
}

const child = spawn(binary, [], {
  cwd: workDir,
  env,
  stdio: 'inherit',
});

function cleanup() {
  try {
    child.kill('SIGTERM');
  } catch {
    /* already gone */
  }
  rmSync(workDir, { recursive: true, force: true });
}

process.on('SIGTERM', () => {
  cleanup();
  process.exit(0);
});
process.on('SIGINT', () => {
  cleanup();
  process.exit(0);
});
child.on('exit', (code) => {
  rmSync(workDir, { recursive: true, force: true });
  process.exit(code ?? 0);
});
