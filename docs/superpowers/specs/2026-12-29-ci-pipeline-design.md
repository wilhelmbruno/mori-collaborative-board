# CI Pipeline — Design

- **Date:** 2026-12-29
- **Status:** Approved by the product owner (`go ahead with the pipeline`)
- **Implements:** the PR-gate half of [ADR-0013](../../decisions/adr-0013-delivery-model.md)
  and [ci-cd.md](../../deployment/ci-cd.md)

## Intent

The delivery model is documented (ADR-0013) but not built: the repository has a
`Makefile` contract with `make verify` / `image` / `scan` / `sbom`, no CI
workflow, and no implementation of the three gates the docs already call part
of the PR pipeline (`audit`, `image-smoke`, `a11y`). The next step is to make
the documented PR gate real without waiting on the still-open promotion
decisions (deploy tree, signing backend, migration tool).

## Goals

- Implement the host-neutral Makefile targets `audit`, `image-smoke`, and `a11y`
  exactly as specified in `docs/deployment/ci-cd.md` and
  `docs/deployment/security-and-dependencies.md`.
- Add a thin GitHub Actions adapter (`.github/workflows/ci.yml`) that runs those
  targets on PRs, pushes to `main`, a daily schedule, and manual dispatch.
- Keep every action pinned by commit SHA; keep the Makefile the single source of
  truth for commands.
- Add `renovate.json` so dependency updates keep the pinned actions/base images
  current, per the security design.
- Update the docs, ADR status, and changelog to match reality.

## Non-goals

- Deployment/promotion automation (`make sign`, `make deploy-acc`, the acc/prod
  overlays, ArgoCD, owner summaries). Those stay planned.
- The migration tool decision (open decision #3) and the other open decisions in
  `ci-cd.md` (DAST, load gate, notification channel, preview environments).
- Secret scanning / SAST / license-checker third-party tooling: `make audit`
  covers dependency advisories (cargo-audit + npm audit) and an offline license
  allowlist checker; the remaining security gates stay open items.

## Approaches considered

1. **Makefile-native targets + a thin GitHub Actions workflow (chosen).** The
   targets work locally and on any runner; GitHub Actions only calls them. The
   scripts (`scripts/audit.sh`, `scripts/check-licenses.mjs`,
   `scripts/image-smoke.mjs`, `client/e2e/a11y.spec.ts`) are dependency-light
   and testable; the existing pinned toolchains and lockfiles are reused.
2. **Workflow-only steps (YAML inline shell).** Faster to write but duplicates
   the Makefile contract, cannot be run locally, and violates ADR-0013's
   "runners call the Makefile" decision. Rejected.
3. **Wait for all open decisions (deploy repo, signing, promotion).** Leaves
   PRs unguarded and the documented gates unimplemented indefinitely. Rejected.

## Design

### `make audit` (`scripts/audit.sh` + `scripts/check-licenses.mjs`)

- `cargo audit` in `server/` (requires `cargo-audit`; clear failure message if
  missing), `npm audit --audit-level=high` in `client/` and `mcp/`.
- License check is a self-contained Node script: runs `cargo metadata --locked`
  (skips the local workspace crate with `source: null`), walks
  `client/node_modules` and `mcp/node_modules`, parses SPDX expressions with
  `OR` / `AND` / `WITH` / parentheses and legacy `/` as OR, and checks against
  the allowlist:
  `MIT, MIT-0, Apache-2.0, Apache-2.0 WITH LLVM-exception, BSD-2-Clause,
  BSD-3-Clause, 0BSD, ISC, Zlib, BSL-1.0, CC0-1.0, Unlicense, Unicode-3.0,
  Unicode-DFS-2016, CDLA-Permissive-2.0, MPL-2.0, OFL-1.1, BlueOak-1.0.0`.
  Missing license info fails. This resolves the "license allowlist contents"
  open question in `security-and-dependencies.md`.
- Unit tests for the expression parser and package collectors run in `make test`.

### `make image-smoke` (`scripts/image-smoke.mjs` + `scripts/lib/frames.mjs`)

- Starts the built image with `docker run --rm -d` using the production shape
  (`--read-only`, `--tmpfs /tmp`, `--cap-drop ALL`, `no-new-privileges`, dev
  auth, SQLite in `/tmp`, port published on loopback; default 3997, overridable
  via `MORI_SMOKE_PORT`; image via `IMAGE`, default `mori:dev`).
- Waits for `/healthz`, requires `/readyz` 200, fetches `/` (checks `id="app"`,
  CSP/nosniff/`no-cache` headers, hashed asset present and `immutable`), fetches
  `/downloads/mori-mcp.tgz` and verifies via `tar` that its `package.json`
  version matches `mcp/package.json` and `dist/index.js` is inside.
- Drives a REST + WebSocket round trip: create board, HELLO → WELCOME, EDIT
  upsert a rectangle → APPLY, read back via REST.
- Always removes the container; on failure prints `docker logs` to stderr and
  exits non-zero.
- Frame encode/decode lives in `scripts/lib/frames.mjs` with unit tests in
  `make test`.

### `make a11y` (`client/e2e/a11y.spec.ts`)

- Adds `@axe-core/playwright` as a client devDependency.
- Playwright spec, also picked up by `make e2e` / `make verify`:
  - axe scans with tags `wcag2a, wcag2aa, wcag21a, wcag21aa, wcag22aa` on the
    board load (light and dark app theme), the open menu, and every dialog
    (Drawings, Export, Invite, Agent token, Appearance, Shortcuts).
  - keyboard-only journey: reach Menu with Tab, open with Enter, arrow to a menu
    item, open a dialog, Tab stays inside (focus trap), Esc closes, focus
    returns to the trigger; visible focus indicator check on the Menu button.
  - canvas contrast: WCAG contrast ratio ≥ 4.5 for `TEXT_COLOR` on
    `CANVAS_BACKGROUND` and every `DEFAULT_FILL_PALETTE` / transformed dark fill.
- Any real violations found are fixed in product code/CSS (not by narrowing the
  axe tag list or blanket excludes).
- `make a11y` builds, then runs only `e2e/a11y.spec.ts`.

### CI workflow (`.github/workflows/ci.yml`) + `renovate.json`

- Triggers: `pull_request`, `push` to `main`, daily schedule, `workflow_dispatch`.
  `permissions: contents: read`; concurrent PR runs cancelled, pushes not.
- `verify` job: checkout (`fetch-depth: 0`), Node from `.nvmrc` with npm cache,
  Rust cache, `rustup show` to install the toolchain from `rust-toolchain.toml`,
  `make install`, `make browsers`, `make verify` (includes a11y via Playwright),
  install `cargo-audit` with `taiki-e/install-action`, `make audit`; upload
  Playwright artifacts on failure.
- `image` job (`needs: verify`): Node setup, install `trivy,syft` via
  `taiki-e/install-action`, `make image VERSION=ci-${{ github.sha }}`,
  `make scan`, `make sbom` (upload SBOM artifact), `make image-smoke`.
- All actions pinned by 40-hex commit SHA with a `# vX.Y.Z` comment:
  checkout v7.0.1, setup-node v7.2.0, upload-artifact v7.0.2, rust-cache
  v2.9.3, install-action v2.91.12.
- `renovate.json`: the sketch from `security-and-dependencies.md` (grouped
  patch/minor automerge, majors separate, Docker + GitHub Actions digest pins,
  weekly lockfile maintenance).

### Documentation

- `ci-cd.md`: mark `audit`, `image-smoke`, `a11y` implemented; point at the
  committed workflow instead of the illustrative one; mark runner host resolved
  (GitHub Actions adapter, Makefile still the contract); update test table.
- ADR-0013 → Accepted (GitHub Actions is the first adapter; promotion jobs and
  remaining open decisions unchanged); update the ADR index.
- `security-and-dependencies.md`: note implemented PR gates and resolved
  runner-host + license-allowlist questions.
- `CHANGELOG.md` (Unreleased), `README.md` (Testing), `AGENTS.md` (dev commands).

## What is left to the builder

Exact script structure, test names, and fixed action SHAs are pinned in the
implementation plan. Remaining delivery work after this change: signing
(`make sign`), deploy overlays/`make deploy-acc`, migration tooling, promotion
jobs, and the other open decisions tracked in `ci-cd.md`.
