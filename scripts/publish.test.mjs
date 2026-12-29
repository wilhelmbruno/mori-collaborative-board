import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function cleanEnv(env = {}) {
  const base = { ...process.env };
  for (const key of [
    'IMAGE',
    'VERSION',
    'IMAGE_REPO',
    'TAGS',
    'DOCKER_FAIL_TAG',
    'DOCKER_FAIL_PUSH',
  ]) {
    delete base[key];
  }
  return { ...base, ...env };
}

function runPublish(args, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mori-publish-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(dir, 'docker.log');
  const stub = join(bin, 'docker');
  writeFileSync(
    stub,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_LOG"
if [ "$1" = "tag" ] && [ "\${DOCKER_FAIL_TAG:-0}" = "1" ]; then exit 1; fi
if [ "$1" = "push" ] && [ "\${DOCKER_FAIL_PUSH:-0}" = "1" ]; then exit 1; fi
exit 0
`,
  );
  chmodSync(stub, 0o755);
  const result = spawnSync('make', ['--no-print-directory', 'publish', ...args], {
    cwd: ROOT,
    env: cleanEnv({
      PATH: `${bin}:${process.env.PATH}`,
      DOCKER_LOG: log,
      ...env,
    }),
    encoding: 'utf8',
  });
  const calls = existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    : [];
  return { result, calls };
}

test('make publish tags and pushes the built image for every tag', () => {
  const { result, calls } = runPublish([
    'IMAGE=mori:ci-deadbeef',
    'IMAGE_REPO=ghcr.io/owner/repo',
    'TAGS=sha-0123456789ab main',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls, [
    'tag mori:ci-deadbeef ghcr.io/owner/repo:sha-0123456789ab',
    'push ghcr.io/owner/repo:sha-0123456789ab',
    'tag mori:ci-deadbeef ghcr.io/owner/repo:main',
    'push ghcr.io/owner/repo:main',
  ]);
});

test('make publish requires IMAGE_REPO and TAGS before running docker', () => {
  const noRepo = runPublish(['IMAGE=mori:ci-deadbeef', 'TAGS=main']);
  assert.notEqual(noRepo.result.status, 0);
  assert.match(noRepo.result.stderr, /IMAGE_REPO/);
  assert.deepEqual(noRepo.calls, []);

  const noTags = runPublish(['IMAGE=mori:ci-deadbeef', 'IMAGE_REPO=ghcr.io/owner/repo']);
  assert.notEqual(noTags.result.status, 0);
  assert.match(noTags.result.stderr, /TAGS/);
  assert.deepEqual(noTags.calls, []);
});

test('make publish derives IMAGE from VERSION when IMAGE is not passed', () => {
  const { result, calls } = runPublish([
    'VERSION=ci-deadbeef',
    'IMAGE_REPO=ghcr.io/owner/repo',
    'TAGS=sha-0123456789ab',
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls, [
    'tag mori:ci-deadbeef ghcr.io/owner/repo:sha-0123456789ab',
    'push ghcr.io/owner/repo:sha-0123456789ab',
  ]);
});

test('make publish stops on the first failed tag', () => {
  const { result, calls } = runPublish(
    [
      'IMAGE=mori:ci-deadbeef',
      'IMAGE_REPO=ghcr.io/owner/repo',
      'TAGS=sha-0123456789ab main',
    ],
    { DOCKER_FAIL_TAG: '1' },
  );
  assert.notEqual(result.status, 0);
  assert.deepEqual(calls, [
    'tag mori:ci-deadbeef ghcr.io/owner/repo:sha-0123456789ab',
  ]);
});

test('make publish rejects shell metacharacters without executing them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mori-publish-inject-'));
  const injected = join(dir, 'injected');
  const result = spawnSync(
    'make',
    ['--no-print-directory', 'publish', 'IMAGE=mori:ci-deadbeef', 'IMAGE_REPO=ghcr.io/owner/repo', `TAGS=\`touch ${injected}\``],
    {
      cwd: ROOT,
      env: cleanEnv(),
      encoding: 'utf8',
    },
  );
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(injected), false, 'shell metacharacters must not execute');
});

test('make publish stops on the first failed push', () => {
  const { result, calls } = runPublish(
    [
      'IMAGE=mori:ci-deadbeef',
      'IMAGE_REPO=ghcr.io/owner/repo',
      'TAGS=sha-0123456789ab main',
    ],
    { DOCKER_FAIL_PUSH: '1' },
  );
  assert.notEqual(result.status, 0);
  assert.deepEqual(calls, [
    'tag mori:ci-deadbeef ghcr.io/owner/repo:sha-0123456789ab',
    'push ghcr.io/owner/repo:sha-0123456789ab',
  ]);
});
