import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { computePublishTarget } from './publish-tags.mjs';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const REPO = 'WilhelmBruno/Mori-Collaborative-Board';
const IMAGE_REPO = 'ghcr.io/wilhelmbruno/mori-collaborative-board';

test('main push publishes sha-12 and main with a lowercased repo', () => {
  assert.deepEqual(
    computePublishTarget({
      eventName: 'push',
      ref: 'refs/heads/main',
      sha: SHA,
      repository: REPO,
    }),
    { repo: IMAGE_REPO, tags: ['sha-0123456789ab', 'main'] },
  );
});

test('stable v* tag push publishes the tag, the tag without v, and latest', () => {
  assert.deepEqual(
    computePublishTarget({
      eventName: 'push',
      ref: 'refs/tags/v0.6.3',
      sha: SHA,
      repository: REPO,
    }),
    { repo: IMAGE_REPO, tags: ['v0.6.3', '0.6.3', 'latest'] },
  );
});

test('release candidate tags publish version tags without moving latest', () => {
  assert.deepEqual(
    computePublishTarget({
      eventName: 'push',
      ref: 'refs/tags/v1.0.0-rc.1',
      sha: SHA,
      repository: REPO,
    }),
    {
      repo: IMAGE_REPO,
      tags: ['v1.0.0-rc.1', '1.0.0-rc.1'],
    },
  );
});

test('invalid, colliding, or shell-metacharacter v* tags return null', () => {
  const cases = [
    'refs/tags/v1.0.0+build',
    'refs/tags/vmain',
    'refs/tags/vlatest',
    'refs/tags/vsha-0123456789ab',
    'refs/tags/v$(touch@literal)',
    'refs/tags/v`id`',
    'refs/tags/v1"0',
    'refs/tags/v1;0',
    'refs/tags/v1 0',
    `refs/tags/v${'a'.repeat(129)}`,
  ];
  for (const ref of cases) {
    assert.equal(
      computePublishTarget({ eventName: 'push', ref, sha: SHA, repository: REPO }),
      null,
      ref,
    );
  }
});

test('non-publishable events and refs return null', () => {
  const cases = [
    { eventName: 'pull_request', ref: 'refs/heads/main' },
    { eventName: 'schedule', ref: 'refs/heads/main' },
    { eventName: 'workflow_dispatch', ref: 'refs/heads/main' },
    { eventName: 'push', ref: 'refs/heads/feature' },
    { eventName: 'push', ref: 'refs/tags/1.0.0' },
    { eventName: 'push', ref: 'refs/tags/release-1' },
  ];
  for (const { eventName, ref } of cases) {
    assert.equal(
      computePublishTarget({ eventName, ref, sha: SHA, repository: REPO }),
      null,
      `${eventName} ${ref}`,
    );
  }
});

test('CLI writes repo and tags to GITHUB_OUTPUT', () => {
  const scriptPath = fileURLToPath(new URL('./publish-tags.mjs', import.meta.url));
  const run = (env) => {
    const dir = mkdtempSync(join(tmpdir(), 'mori-publish-tags-'));
    const output = join(dir, 'github_output');
    writeFileSync(output, '');
    const result = spawnSync(process.execPath, [scriptPath], {
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        GITHUB_EVENT_NAME: env.eventName,
        GITHUB_REF: env.ref,
        GITHUB_SHA: SHA,
        GITHUB_REPOSITORY: REPO,
      },
      encoding: 'utf8',
    });
    return { result, content: readFileSync(output, 'utf8') };
  };

  const main = run({ eventName: 'push', ref: 'refs/heads/main' });
  assert.equal(main.result.status, 0, main.result.stderr);
  assert.equal(
    main.content,
    `repo=${IMAGE_REPO}\ntags=sha-0123456789ab main\n`,
  );

  const pr = run({ eventName: 'pull_request', ref: 'refs/heads/main' });
  assert.equal(pr.result.status, 0, pr.result.stderr);
  assert.equal(pr.content, 'repo=\ntags=\n');
});
