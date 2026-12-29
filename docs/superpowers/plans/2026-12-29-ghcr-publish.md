# GHCR Image Publishing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Publish the gated `linux/amd64` image to `ghcr.io` from the existing `image` job on green `main` pushes and `v*` tag pushes, using the built-in `GITHUB_TOKEN`.

**Architecture:** A tested Node module computes the registry repo and tags from the GitHub event/ref/sha/repo; the workflow uses its output to conditionally log in (`docker/login-action`, SHA-pinned) and run a new `make publish` target that tags/pushes the already-built, scanned, SBOM'd and smoke-tested image. Docs/CHANGELOG are updated to match.

**Tech Stack:** Node 22+ (`node:test`), POSIX sh / Make, Docker CLI, GitHub Actions, `docker/login-action` pinned at `8aa5831fb8d48d8f76594c7ddde61ae58019f550`, GNU Make.

**Spec:** `docs/superpowers/specs/2026-12-29-ghcr-publish-design.md`

## Global Constraints

- Registry image repo: `ghcr.io/${GITHUB_REPOSITORY,,}` → `ghcr.io/wilhelmbruno/mori-collaborative-board` for this repo (lowercase).
- Publishable events only: `event_name == 'push'` with `ref == 'refs/heads/main'` → tags `sha-<sha12>` and `main`; OR `event_name == 'push'` with `ref` starting `refs/tags/v` → tags `sha-<sha12>`, `<tag>`, `<tag without leading v>`. Everything else (PR, schedule, workflow_dispatch, other branches, non-`v*` tags) must not publish.
- `<sha12>` is the first 12 characters of `GITHUB_SHA`.
- Workflow auth: `docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550` (`# v4.8.0`), `registry: ghcr.io`, `username: ${{ github.actor }}`, `password: ${{ secrets.GITHUB_TOKEN }}`; `packages: write` only on the `image` job, top-level permission remains `contents: read`.
- Publish steps run only after `make scan`, `make sbom`, and `make image-smoke` on the same built image (`VERSION=ci-${{ github.sha }}`); no rebuild.
- `make publish` interface: `IMAGE` (default `mori:$(VERSION)`), `IMAGE_REPO` (required), `TAGS` (required, space-separated). Tags `$(IMAGE)` as `$(IMAGE_REPO):<tag>` and pushes each; fails fast on first failure; clear error if either variable is missing.
- No new npm runtime/dev dependencies; no registry/SBOM API integration; `linux/amd64` only; signing/promotion out of scope.
- Docs-first: update docs/CHANGELOG in the same change.

## Review Focus

- Non-publishable events (PR, schedule, workflow_dispatch, feature branch, non-`v` tag) must never log in or push: pinned by `computePublishTarget` tests and the workflow's empty-output skip condition (Tasks 1–2).
- Fork/PR token privileges: publish steps gated off for `pull_request`, `packages: write` scoped to the `image` job only, top-level stays `contents: read` (Task 2 checks).
- Tag/repo naming edge cases: uppercase repository lowercased, prerelease `v1.0.0-rc.1` → `v1.0.0-rc.1` and `1.0.0-rc.1`, 12-char sha, non-`v` tag returns null (Task 1 tests).
- Publish failure/missing config: missing `IMAGE_REPO`/`TAGS` fails with a clear message before Docker runs; a failed `docker tag`/`docker push` stops the loop and fails the target (Task 1 `make publish` stub tests).
- Exact artifact: workflow publishes `mori:ci-${{ github.sha }}` in the same `image` job after smoke, with no rebuild step (Task 2 checks).

---

### Task 1: `scripts/publish-tags.mjs` + `make publish`

**Files:**
- Create: `scripts/publish-tags.mjs`
- Create: `scripts/publish-tags.test.mjs`
- Create: `scripts/publish.test.mjs`
- Modify: `Makefile`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `computePublishTarget({ eventName, ref, sha, repository })` → `{ repo: string, tags: string[] } | null`.
  - CLI `node scripts/publish-tags.mjs`: reads `GITHUB_EVENT_NAME`, `GITHUB_REF`, `GITHUB_SHA`, `GITHUB_REPOSITORY`; writes `repo=<repo or ''>` and `tags=<space-joined or ''>` lines to `$GITHUB_OUTPUT` (or stdout when unset).
  - `make publish` (uses `IMAGE`, `IMAGE_REPO`, `TAGS`); tests added to `make test`.

- [ ] **Step 1: Write failing tests** in `scripts/publish-tags.test.mjs` (Node `node:test` + `node:assert/strict`, import `computePublishTarget` from `./publish-tags.mjs`):

```js
const SHA = '0123456789abcdef0123456789abcdef01234567';
// main push -> { repo: 'ghcr.io/wilhelmbruno/mori-collaborative-board', tags: ['sha-0123456789ab', 'main'] }
// (repository passed as 'WilhelmBruno/Mori-Collaborative-Board' to prove lowercasing)
// tag push refs/tags/v0.6.3 -> tags ['sha-0123456789ab', 'v0.6.3', '0.6.3']
// tag push refs/tags/v1.0.0-rc.1 -> tags ['sha-0123456789ab', 'v1.0.0-rc.1', '1.0.0-rc.1']
// null for: pull_request + refs/heads/main; schedule + refs/heads/main;
//   push refs/heads/feature; push refs/tags/1.0.0; push refs/tags/release-1
```

Add a CLI test: spawn `node scripts/publish-tags.mjs` with a temp `GITHUB_OUTPUT` file and env for a main push; assert the file contains `repo=ghcr.io/...` and `tags=sha-0123456789ab main`. Repeat with a PR event and assert `repo=` and `tags=` are empty.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/publish-tags.test.mjs`
Expected: FAIL (module missing).

- [ ] **Step 3: Implement `scripts/publish-tags.mjs`**

Export `computePublishTarget({ eventName, ref, sha, repository })`:
- Return `null` unless `eventName === 'push'` and `typeof ref === 'string'`, `sha.length >= 12`, `repository` includes `/`.
- `repo = \`ghcr.io/${repository.toLowerCase()}\``.
- `shortSha = sha.slice(0, 12)`; `base = [\`sha-${shortSha}\`]`.
- `ref === 'refs/heads/main'` → `tags = [...base, 'main']`.
- `ref.startsWith('refs/tags/v')` → `tag = ref.slice('refs/tags/'.length)`; `tags = [...base, tag, tag.slice(1)]`.
- Otherwise `null`.

CLI entrypoint (`import.meta.url === pathToFileURL(process.argv[1]).href`): call with `GITHUB_EVENT_NAME ?? ''`, `GITHUB_REF ?? ''`, `GITHUB_SHA ?? ''`, `GITHUB_REPOSITORY ?? ''`; result `repo = target?.repo ?? ''`, `tags = target ? target.tags.join(' ') : ''`; if `process.env.GITHUB_OUTPUT` exists, `appendFileSync` `repo=${repo}\n` and `tags=${tags}\n`; else print the same two lines to stdout.

- [ ] **Step 4: Run tests** → PASS.

- [ ] **Step 5: Write failing `make publish` tests** in `scripts/publish.test.mjs`:

Helper creates a temp dir with an executable `docker` stub:

```sh
#!/bin/sh
printf '%s\n' "$*" >> "$DOCKER_LOG"
case "$1" in push) [ "${DOCKER_FAIL_PUSH:-0}" = "1" ] && exit 1 ;; esac
exit 0
```

Use `spawnSync('make', ['--no-print-directory', 'publish', ...], { cwd: repoRoot, env: { ...process.env, PATH: \`${binDir}:${process.env.PATH}\`, DOCKER_LOG: logPath } })` where `repoRoot` is resolved from the script URL.

Assertions:
1. Success: args `['publish','IMAGE=mori:ci-deadbeef','IMAGE_REPO=ghcr.io/owner/repo','TAGS=sha-0123456789ab main']` → status 0; log lines exactly: `tag mori:ci-deadbeef ghcr.io/owner/repo:sha-0123456789ab`, `push ghcr.io/owner/repo:sha-0123456789ab`, `tag mori:ci-deadbeef ghcr.io/owner/repo:main`, `push ghcr.io/owner/repo:main`.
2. Missing `IMAGE_REPO` → non-zero, stderr mentions `IMAGE_REPO`, docker log absent.
3. Missing `TAGS` → non-zero, stderr mentions `TAGS`, docker log absent.
4. `DOCKER_FAIL_PUSH=1` → non-zero; log shows only the first `tag`+`push` attempt (no second tag).

Run: `node --test scripts/publish.test.mjs` → FAIL (target missing).

- [ ] **Step 6: Wire Makefile**

Add `publish` to `.PHONY`, help line `'make publish        Tag and push IMAGE to IMAGE_REPO for each tag in TAGS'`, and target:

```make
publish:
	@test -n "$(IMAGE_REPO)" || { echo 'IMAGE_REPO is required (e.g. ghcr.io/owner/repo)' >&2; exit 1; }
	@test -n "$(TAGS)" || { echo 'TAGS is required (space-separated tags)' >&2; exit 1; }
	@set -e; for tag in $(TAGS); do docker tag $(IMAGE) $(IMAGE_REPO):$$tag; docker push $(IMAGE_REPO):$$tag; done
```

Append `scripts/publish-tags.test.mjs scripts/publish.test.mjs` to the `node --test …` line in `test`.

- [ ] **Step 7: Verify**

Run: `node --test scripts/publish-tags.test.mjs scripts/publish.test.mjs` → PASS.
Run: `make test` → PASS.

- [ ] **Step 8: Commit**

```bash
git add scripts/publish-tags.mjs scripts/publish-tags.test.mjs scripts/publish.test.mjs Makefile
git commit -m "feat(ci): add make publish and publish tag computation"
```

---

### Task 2: Workflow publish steps + docs/changelog

**Files:**
- Modify: `.github/workflows/ci.yml`
- Modify: `docs/deployment/ci-cd.md`
- Modify: `docs/deployment/image.md`
- Modify: `docs/deployment/security-and-dependencies.md`
- Modify: `README.md`
- Modify: `CHANGELOG.md`

**Interfaces:**
- Consumes: `scripts/publish-tags.mjs` output (`repo`, `tags`), `make publish` with `VERSION`/`IMAGE_REPO`/`TAGS` from Task 1.
- Produces: publish job steps in the existing `image` job; updated docs.

- [ ] **Step 1: Update `.github/workflows/ci.yml`**
  - `on.push` gains `tags: ['v*']` (keep `branches: [main]`).
  - `image` job gains:
    ```yaml
    permissions:
      contents: read
      packages: write
    ```
  - After the `make image-smoke` step, add:
    ```yaml
      - name: Compute publish target
        id: publish
        run: node scripts/publish-tags.mjs
      - name: Log in to GitHub Container Registry
        if: steps.publish.outputs.repo != ''
        uses: docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550 # v4.8.0
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - name: Publish image
        if: steps.publish.outputs.repo != ''
        run: make publish VERSION=ci-${{ github.sha }} IMAGE_REPO=${{ steps.publish.outputs.repo }} TAGS="${{ steps.publish.outputs.tags }}"
    ```
  - Keep top-level `permissions: contents: read` and `needs: verify` unchanged.

- [ ] **Step 2: Update docs**
  - `docs/deployment/ci-cd.md`: local contract table add `make publish` (tags/pushes `IMAGE` to `IMAGE_REPO` for each tag in `TAGS`) implemented; workflow section `image` job bullet now includes conditional login+publish to GHCR on main pushes (`sha-<12>`, `main`) and `v*` tag pushes (`sha-<12>`, `vX.Y.Z`, `X.Y.Z`), `packages: write` on that job only, `linux/amd64` only; the workflow runs on PRs, `main`, `v*` tags, schedule and dispatch; stage 8 "Publish artifact" describes the implemented GHCR push and notes signing/provenance/registry SBOM attachment still planned; gates summary "Merge to main" row says publish to GHCR; add note that signing/deploy overlays/promotion remain design; open decisions add deferred multi-arch (amd64 only for now); command reference add `make publish`.
  - `docs/deployment/image.md`: add a short **Registry** section: published by CI after all gates to `ghcr.io/wilhelmbruno/mori-collaborative-board`; tags `sha-<12>` on every publish, `main` on main pushes, `vX.Y.Z`/`X.Y.Z` on `v*` tag pushes; `linux/amd64` only for now (multi-arch deferred); auth uses the workflow's `GITHUB_TOKEN`; first push creates the package and its visibility is set once in GitHub package settings; signing not yet implemented.
  - `docs/deployment/security-and-dependencies.md`: status paragraph notes the image is published to GHCR after the gates on pushes to `main` and `v*` tags using `GITHUB_TOKEN` (`packages: write` scoped to the `image` job); signing/promotion remain design.
  - `README.md` Deployment section: note CI publishes `main` and version-tag images to GHCR.
  - `CHANGELOG.md` Unreleased Added: bullet for GHCR publishing (triggers, tags, `make publish`, `scripts/publish-tags.mjs`, GITHUB_TOKEN, amd64-only note).

- [ ] **Step 3: Validate locally**
  - Parse workflow YAML (`ruby -ryaml -e "YAML.load_file('.github/workflows/ci.yml')"` or `python3` + PyYAML) → parses.
  - Grep checks: every `uses:` still matches `@[0-9a-f]{40} # v[0-9]`; `packages: write` appears only under the `image` job; top-level `permissions:` is still just `contents: read`; `if: steps.publish.outputs.repo != ''` on both login and publish steps; `tags: ['v*']` present; no `pull_request_target`.
  - Docs grep checks: `make publish` present in `ci-cd.md` and `README.md`/`image.md` coverage; no stale claim that publishing is unimplemented; `CHANGELOG.md` mentions GHCR.
  - Run `node scripts/publish-tags.mjs` with simulated envs (main/tag/PR) to eyeball `repo=`/`tags=` output lines.

- [ ] **Step 4: Commit**

```bash
git add .github/workflows/ci.yml docs/deployment/ci-cd.md docs/deployment/image.md docs/deployment/security-and-dependencies.md README.md CHANGELOG.md
git commit -m "ci: publish images to GHCR on main and v* tags"
```

---

## Final verification

- `make verify` → PASS.
- `make test` (includes publish-tags + publish stub tests) → PASS.
- Workflow YAML parses; every action SHA-pinned; `packages: write` scoped to `image`; publish steps gated on non-empty `repo`.
- `git status` clean.
