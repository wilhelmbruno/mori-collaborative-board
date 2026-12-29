import { spawnSync } from 'node:child_process';

/** Run the server binary's explicit `migrate` subcommand before starting it. */
export function runMigrations(binary, { cwd, env }) {
  const result = spawnSync(binary, ['migrate'], { cwd, env, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(
      `database migration failed: ${(result.stderr || result.stdout || '').trim()}`,
    );
  }
}
