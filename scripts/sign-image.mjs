// Sign the published container image digest and attach its CycloneDX SBOM
// attestation with keyless cosign.
//
// Environment:
//   IMAGE_REPO  published repository (e.g. ghcr.io/owner/repo), required
//   IMAGE       local Docker image ref used to resolve the pushed digest
//   SBOM        path to the CycloneDX SBOM JSON, required
//   GITHUB_OUTPUT  optional; receives digest=... and ref=...
//
// Run through `make sign` after `make publish`; the local image must carry the
// pushed RepoDigest (Docker records it on `docker push`).

import { appendFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Pick the repository digest from `docker image inspect` RepoDigests output. */
export function parseRepoDigest(output, repo) {
  const prefix = `${repo}@`;
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith(prefix)) continue;
    const digest = line.slice(prefix.length);
    if (DIGEST.test(digest)) return digest;
  }
  return null;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (exit ${result.status})${
        result.stderr ? `: ${result.stderr.trim()}` : ''
      }`,
    );
  }
  return result.stdout ?? '';
}

export function resolveImageDigest(image, repo) {
  const output = run('docker', [
    'image',
    'inspect',
    image,
    '--format',
    '{{range .RepoDigests}}{{println .}}{{end}}',
  ]);
  const digest = parseRepoDigest(output, repo);
  if (!digest) {
    throw new Error(
      `no published digest for ${repo} on local image ${image}; run make publish first`,
    );
  }
  return digest;
}

export function signImage({ image, repo, sbom }) {
  if (!repo) throw new Error('IMAGE_REPO is required');
  if (!sbom) throw new Error('SBOM is required');
  if (!existsSync(sbom)) {
    throw new Error(`SBOM file not found: ${sbom} (run make sbom first)`);
  }
  const digest = resolveImageDigest(image, repo);
  const ref = `${repo}@${digest}`;
  run('cosign', ['sign', '--yes', ref], { stdio: 'inherit' });
  run('cosign', ['attest', '--yes', '--predicate', sbom, '--type', 'cyclonedx', ref], {
    stdio: 'inherit',
  });
  return { digest, ref };
}

function runCli() {
  const image = process.env.IMAGE || 'mori:dev';
  const repo = process.env.IMAGE_REPO || '';
  const sbom = process.env.SBOM || '';
  const { digest, ref } = signImage({ image, repo, sbom });
  const output = `digest=${digest}\nref=${ref}\n`;
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, output);
  } else {
    process.stdout.write(output);
  }
  console.log(`Signed and attested ${ref}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    runCli();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
