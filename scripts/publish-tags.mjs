// Compute the GHCR image repo and tags for a GitHub Actions event.
//
// Exports computePublishTarget for tests; as a CLI it reads the standard
// GitHub Actions environment variables and writes `repo=` / `tags=` lines to
// $GITHUB_OUTPUT (or stdout when unset).

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const GHCR_REGISTRY = 'ghcr.io';
const SHA_LENGTH = 12;

/**
 * @param {{ eventName: string, ref: string, sha: string, repository: string }} context
 * @returns {{ repo: string, tags: string[] } | null}
 */
export function computePublishTarget({ eventName, ref, sha, repository }) {
  if (eventName !== 'push') return null;
  if (typeof ref !== 'string' || typeof sha !== 'string' || typeof repository !== 'string') {
    return null;
  }
  if (sha.length < SHA_LENGTH || !repository.includes('/')) return null;

  const repo = `${GHCR_REGISTRY}/${repository.toLowerCase()}`;
  const base = [`sha-${sha.slice(0, SHA_LENGTH)}`];

  if (ref === 'refs/heads/main') {
    return { repo, tags: [...base, 'main'] };
  }
  if (ref.startsWith('refs/tags/v')) {
    const tag = ref.slice('refs/tags/'.length);
    if (tag.length <= 1) return null;
    return { repo, tags: [...base, tag, tag.slice(1)] };
  }
  return null;
}

function runCli() {
  const target = computePublishTarget({
    eventName: process.env.GITHUB_EVENT_NAME ?? '',
    ref: process.env.GITHUB_REF ?? '',
    sha: process.env.GITHUB_SHA ?? '',
    repository: process.env.GITHUB_REPOSITORY ?? '',
  });
  const output = `repo=${target?.repo ?? ''}\ntags=${target ? target.tags.join(' ') : ''}\n`;
  const githubOutput = process.env.GITHUB_OUTPUT;
  if (githubOutput) {
    appendFileSync(githubOutput, output);
  } else {
    process.stdout.write(output);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli();
}
