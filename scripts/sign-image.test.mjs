import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseRepoDigest } from './sign-image.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIGEST = `sha256:${'a'.repeat(64)}`;
const REPO = 'ghcr.io/owner/repo';

function cleanEnv(env = {}) {
  const base = { ...process.env };
  for (const key of ['IMAGE', 'VERSION', 'IMAGE_REPO', 'SBOM', 'GITHUB_OUTPUT']) {
    delete base[key];
  }
  return { ...base, ...env };
}

function runSign(args, env = {}, { digest = DIGEST } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mori-sign-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const dockerLog = join(dir, 'docker.log');
  const cosignLog = join(dir, 'cosign.log');
  const output = join(dir, 'github_output');
  writeFileSync(output, '');
  const sbom = join(dir, 'sbom.cdx.json');
  writeFileSync(sbom, '{"bomFormat":"CycloneDX"}');

  const docker = join(bin, 'docker');
  writeFileSync(
    docker,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_LOG"
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  printf 'ghcr.io/other/repo@sha256:${'b'.repeat(64)}\\n'
  printf '%s@%s\\n' "\${DOCKER_REPO:-${REPO}}" "\${DOCKER_DIGEST}"
  exit 0
fi
exit 1
`,
  );
  chmodSync(docker, 0o755);

  const cosign = join(bin, 'cosign');
  writeFileSync(
    cosign,
    `#!/bin/sh
printf '%s\\n' "$*" >> "$COSIGN_LOG"
exit 0
`,
  );
  chmodSync(cosign, 0o755);

  const result = spawnSync(
    'make',
    [
      '--no-print-directory',
      'sign',
      `IMAGE=${env.IMAGE || 'mori:ci-deadbeef'}`,
      `IMAGE_REPO=${env.IMAGE_REPO ?? REPO}`,
      `SBOM=${env.SBOM ?? sbom}`,
      ...args,
    ],
    {
      cwd: ROOT,
      env: cleanEnv({
        PATH: `${bin}:${process.env.PATH}`,
        DOCKER_LOG: dockerLog,
        COSIGN_LOG: cosignLog,
        DOCKER_DIGEST: digest,
        GITHUB_OUTPUT: output,
        ...env,
      }),
      encoding: 'utf8',
    },
  );
  const calls = existsSync(cosignLog)
    ? readFileSync(cosignLog, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    : [];
  return {
    result,
    calls,
    sbom,
    output: readFileSync(output, 'utf8'),
    dockerCalls: existsSync(dockerLog)
      ? readFileSync(dockerLog, 'utf8').split('\n').filter(Boolean)
      : [],
  };
}

test('parseRepoDigest selects the matching repository digest', () => {
  const input = [
    `ghcr.io/other/repo@sha256:${'b'.repeat(64)}`,
    `${REPO}@not-a-digest`,
    `${REPO}@${DIGEST}`,
  ].join('\n');
  assert.equal(parseRepoDigest(input, REPO), DIGEST);
  assert.equal(parseRepoDigest(input, 'ghcr.io/missing/repo'), null);
});

test('make sign signs the published digest and attaches the SBOM attestation', () => {
  const { result, calls, sbom, output } = runSign([]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(calls, [
    `sign --yes ${REPO}@${DIGEST}`,
    `attest --yes --predicate ${sbom} --type cyclonedx ${REPO}@${DIGEST}`,
  ]);
  assert.match(output, new RegExp(`digest=${DIGEST}`));
  assert.match(output, new RegExp(`ref=${REPO}@${DIGEST}`));
});

test('make sign requires IMAGE_REPO and an existing SBOM', () => {
  const noRepo = runSign([], { IMAGE_REPO: '' });
  assert.notEqual(noRepo.result.status, 0);
  assert.match(noRepo.result.stderr, /IMAGE_REPO/);
  assert.deepEqual(noRepo.calls, []);

  const noSbom = runSign([], { SBOM: '/definitely/missing/sbom.json' });
  assert.notEqual(noSbom.result.status, 0);
  assert.match(noSbom.result.stderr, /SBOM/);
  assert.deepEqual(noSbom.calls, []);
});

test('make sign fails when the local image has no published digest', () => {
  const { result, calls } = runSign([], { DOCKER_DIGEST: '' });
  // The stub still prints an empty digest line, which parseRepoDigest rejects.
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no published digest/);
  assert.deepEqual(calls, []);
});
