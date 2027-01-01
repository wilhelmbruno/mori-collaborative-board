# CI Deduplication — Design

- **Date:** 2027-01-01
- **Status:** Approved by the product owner (`go with option A`)

## Intent

Releasing v1.3.5 triggered five workflow runs and about 44 minutes of runner
time: CI and CodeQL on the PR, CI and CodeQL again after merge to `main`, CI
again on the release tag, plus a daily full CI run. Protected `main` already
requires `verify`, `dependency-review`, both CodeQL checks, and `image` on the
PR, so the post-merge and tag runs repeat gates that already passed for the same
code. The daily scheduled run rebuilds an unchanged image and reruns the whole
suite.

## Goals

- Run each gate once per change: PRs run `verify`, `image`,
  `dependency-review`, and CodeQL; merging to `main` triggers no duplicate CI
  or CodeQL run.
- Release tags build, scan, smoke-test, publish, and sign the image, without
  repeating `verify` or CodeQL.
- Replace the daily full scheduled run with a weekly, lightweight `audit` job.
- Stop publishing `main`/`sha-*` images on every merge; releases publish the
  versioned image tags.
- Guard release tags: the tag workflow only builds/publishes when the tagged
  commit is an ancestor of `main`.
- Keep required check names and the Makefile contract unchanged.

## Non-goals

- Building once and promoting the same digest from `main` to a release tag
  (option B).
- Docker layer caching or other image build-speed work (option C).
- Changing release tag creation, deployment promotion, or branch rules.
- Deploy-time signature verification.

## Approaches considered

1. **Run each gate once (chosen).** PRs keep all required checks; `main` pushes
   stop triggering `ci`/`codeql`; tags only run the image pipeline; a weekly
   scheduled `audit` job replaces the daily full run. Simplest change, about
   half the runner time per release, no reduction in merge gates.
2. **Keep `main` images and promote the digest.** Build/publish on merge and
   retag/sign the same digest on release. Keeps `main`/`sha-*` images but is a
   larger, more complex supply-chain change.
3. **Keep the triggers, make the jobs cheaper.** Add Docker caching and
   path filters; smaller savings and still repeats every gate.

## Design

### `.github/workflows/ci.yml`

- Triggers: `pull_request`, `push` on `tags: ['v*']`, weekly schedule
  (`0 5 * * 1`), and `workflow_dispatch`. No `push` on `branches: [main]`.
- `dependency-review`: unchanged, PRs only.
- `verify`: runs on `pull_request` or `workflow_dispatch`; skipped on tags and
  scheduled runs.
- `image`: keeps `needs: verify`; runs when `verify` succeeded or when the event
  is a tag push (`!cancelled() && (github.event_name == 'push' ||
  needs.verify.result == 'success')`). Scheduled runs skip it. Checkout uses
  `fetch-depth: 0` so tag ancestry can be checked. On tag pushes, a step before
  the build fetches `main` and runs `git merge-base --is-ancestor "$GITHUB_SHA"
  FETCH_HEAD`, failing if the tag is not on `main`. Build, scan, SBOM, smoke,
  publish, sign, and provenance steps stay unchanged.
- `audit`: runs only on the weekly schedule; sets up Node and Rust, runs
  `make install`, installs `cargo-audit` and `cargo-deny` via the pinned
  `taiki-e/install-action`, and runs `make audit`. No Postgres/Valkey services,
  browser, tests, or image build.

### `.github/workflows/codeql.yml`

- Remove the `push` on `main` trigger. Keep `pull_request`, weekly schedule, and
  `workflow_dispatch`; required check names stay
  `Analyze JavaScript/TypeScript` and `Analyze Rust`.

### `scripts/publish-tags.mjs`

- Only tag pushes publish. Remove the `refs/heads/main` branch and its
  `sha-<12>`/`main` tags. Keep validation and release tag rules: stable
  `vX.Y.Z` publishes `vX.Y.Z`, `X.Y.Z`, `latest`; pre-release publishes only
  the version tags. Non-push events and other refs still return `null`.

### Docs and changelog

- `docs/deployment/ci-cd.md`: update triggers, gates summary, publish stage,
  and workflow description for PR-only gates, tag-only publishing, weekly
  audit, and the tag ancestry guard.
- `docs/deployment/image.md`: remove `main`/`sha-*` tags; update signing
  verification identity to tag refs.
- `docs/deployment/security-and-dependencies.md`: update status paragraph and
  scheduled scanning wording.
- `README.md`: update CI trigger and publishing descriptions.
- `CHANGELOG.md`: add an Unreleased Changed entry describing the reduction.
