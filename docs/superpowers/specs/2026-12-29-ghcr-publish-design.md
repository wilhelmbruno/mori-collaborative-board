# Publish to GitHub Container Registry — Design

- **Date:** 2026-12-29
- **Status:** Approved by the product owner

## Intent

Extend the implemented PR pipeline so the image that passes every gate is
published to **ghcr.io**. There is no acceptance or production environment yet,
so publishing to the registry is the last pipeline step for now (no deploy
overlays, no promotion, no signing yet).

Approved decisions from the conversation: use GitHub Actions' built-in
`GITHUB_TOKEN` (not a personal PAT), publish to
`ghcr.io/wilhelmbruno/mori-collaborative-board`, publish both on green pushes
to `main` and on `v*` tag pushes, and build `linux/amd64` only for now.

## Goals

- On a push to `main` (after `verify` and the `image` gates pass for that
  commit), publish the tested image as:
  - `sha-<12>` — immutable tag tied to the commit (`GITHUB_SHA::12`),
  - `main` — moving tag.
- On a push of a `v*` tag (e.g. `v0.6.3`), publish the tested image as:
  - `sha-<12>`,
  - `v0.6.3` (the git tag),
  - `0.6.3` (leading `v` stripped).
- Publish only inside the existing `image` job, after `make scan`, `make sbom`,
  and `make image-smoke`, so the exact image built and verified in that job is
  what is pushed (no rebuild, no cross-job transfer).
- Authenticate with the built-in `GITHUB_TOKEN`: job-level
  `permissions: { contents: read, packages: write }` on `image` only, and
  `docker/login-action` pinned by SHA
  (`8aa5831fb8d48d8f76594c7ddde61ae58019f550`, v4.8.0) with
  `username: ${{ github.actor }}`, `password: ${{ secrets.GITHUB_TOKEN }}`,
  `registry: ghcr.io`.
- Keep the Makefile the contract: add a `make publish` target that tags and
  pushes `$(IMAGE)` to `$(IMAGE_REPO):<tag>` for each tag in `$(TAGS)`; login
  stays in the workflow (credential handling is adapter-specific).
- Keep tag/publish decisions testable: a small `scripts/publish-tags.mjs` module
  computes the registry repo and tags from the GitHub event/ref/sha/repository;
  the workflow writes its output to `GITHUB_OUTPUT`.
- Update docs (`ci-cd.md`, `image.md`, `security-and-dependencies.md`, `README.md`,
  `CHANGELOG.md`) to describe the implemented publish step and remaining gaps.

## Non-goals

- Deployment/promotion (`deploy/` tree, acc/prod, ArgoCD, owner summaries) and
  image signing/attestation/provenance — still planned.
- Multi-arch (`arm64`) publishing — deferred; the registry publishes
  `linux/amd64` only for now, and this is documented.
- Attaching the SBOM to the registry referrers API — it remains a workflow
  artifact for now.
- Publishing on PRs, schedule, or manual dispatch; personal PAT authentication;
  automatic GHCR package visibility changes (first push links the package to
  the repo; public visibility is a one-time manual setting).

## Approaches

1. **Conditional publish steps at the end of the existing `image` job, driven by
   a tested tag-computation script and a `make publish` target (chosen).**
   The published image is by construction the one built, scanned, SBOM'd and
   smoke-tested; no artifact transfer; auth is scoped and secret-free.
2. **Separate `publish` job that rebuilds or downloads the built image** — breaks
   "build once, scan once", or needs a large image tarball artifact; rejected.
3. **Publish from a laptop / workflow using a personal PAT secret** — needs a
   long-lived credential to store and rotate, and couples releases to one
   person's machine; rejected in favour of `GITHUB_TOKEN`.

## Design details

- **Workflow triggers:** `on.push` gains `tags: ['v*']` alongside
  `branches: [main]`; PRs, the daily schedule and `workflow_dispatch` keep
  running the gates but never publish.
- **Publish condition:** `github.event_name == 'push'` and the ref is
  `refs/heads/main` or matches `refs/tags/v*`. The computed `repo`/`tags`
  outputs are empty for every other run, and the login/publish steps are
  skipped when `repo` is empty.
- **Repo name:** `ghcr.io/${GITHUB_REPOSITORY,,}` (lowercased; equals
  `ghcr.io/wilhelmbruno/mori-collaborative-board` for this repo).
- **`scripts/publish-tags.mjs`:**
  - `computePublishTarget({ eventName, ref, sha, repository })` → `{ repo, tags }`
    with `tags` an array: `['sha-<12>', 'main']` for main pushes,
    `['sha-<12>', '<tag>', '<tag without leading v>']` for `v*` tag pushes, or
    `null` when not publishable (PR, schedule, non-v tag, other branch).
  - CLI writes `repo=<repo or empty>` and `tags=<space-joined tags or empty>`
    to the file named by `GITHUB_OUTPUT` (one line per key; readable by the
    workflow), reading the standard `GITHUB_EVENT_NAME`, `GITHUB_REF`,
    `GITHUB_SHA`, `GITHUB_REPOSITORY` environment variables.
- **`make publish`:** requires `IMAGE_REPO` and `TAGS`; tags `$(IMAGE)` as
  `$(IMAGE_REPO):<tag>` and pushes each; fails fast on the first failure; help
  text and top comment updated.
- **Workflow steps added to `image`:** compute tags (using the script), log in
  to GHCR (conditional), publish via
  `make publish VERSION=ci-${{ github.sha }} IMAGE_REPO=... TAGS="..."`.
  `image` job gets `permissions: contents: read` + `packages: write`.
- **Docs:** `ci-cd.md` (workflow section, gates summary, Makefile table,
  publish artifact stage, open decisions — add deferred multi-arch note);
  `image.md` (published image location/tags/arch/credentials); `security-and-
  dependencies.md` (implemented publish step + remaining signing gap);
  `README.md` (brief note); `CHANGELOG.md` (Unreleased Added).

## What is left to the builder

Exact test cases for the tag script and `make publish` (including a stubbed
`docker` on `PATH`), workflow step names/order, and exact doc wording are
pinned in the implementation plan.
