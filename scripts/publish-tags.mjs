// Compute the GHCR image repo and tags for a GitHub Actions event.
//
// Exports computePublishTarget for tests; as a CLI it reads the standard
// GitHub Actions environment variables and writes `repo=` / `tags=` lines to
// $GITHUB_OUTPUT (or stdout when unset).

import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const GHCR_REGISTRY = 'ghcr.io';
const SHA_LENGTH = 12;
// OCI/Docker tag grammar (up to 128 chars, must start with [A-Za-z0-9_]).
const OCI_TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const IMAGE_REPO_PART = /^[a-z0-9][a-z0-9._-]*$/;

function validRepository(repository) {
  const lowered = repository.toLowerCase();
  const parts = lowered.split('/');
  return (
    parts.length === 2 && parts.every((part) => IMAGE_REPO_PART.test(part))
  );
}

/**
 * @param {{ eventName: string, ref: string, sha: string, repository: string }} context
 * @returns {{ repo: string, tags: string[] } | null}
 */
export function computePublishTarget({ eventName, ref, sha, repository }) {
  if (eventName !== 'push') return null;
  if (typeof ref !== 'string' || typeof sha !== 'string' || typeof repository !== 'string') {
    return null;
  }
  if (sha.length < SHA_LENGTH || !validRepository(repository)) return null;

  const repo = `${GHCR_REGISTRY}/${repository.toLowerCase()}`;

  if (ref === 'refs/heads/main') {
    // `sha-*` identifies main builds; release tags use version tags only so the
    // two builds of a release commit cannot overwrite each other's tags.
    return { repo, tags: [`sha-${sha.slice(0, SHA_LENGTH)}`, 'main'] };
  }
  if (ref.startsWith('refs/tags/v')) {
    const tag = ref.slice('refs/tags/'.length);
    const stripped = tag.slice(1);
    // Only publish tags that are valid Docker tags both as-is and after
    // stripping the leading `v`, and never let a tag shadow the moving tags or
    // the immutable `sha-*` namespace.
    if (
      !OCI_TAG.test(tag) ||
      !OCI_TAG.test(stripped) ||
      stripped === 'main' ||
      stripped === 'latest' ||
      stripped.startsWith('sha-')
    ) {
      return null;
    }
    // `latest` tracks the newest stable release only. Pre-release tags such as
    // `v1.4.0-rc.1` publish their own version tags and leave `latest` alone.
    const tags = [tag, stripped];
    if (!stripped.includes('-')) {
      tags.push('latest');
    }
    return { repo, tags };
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
