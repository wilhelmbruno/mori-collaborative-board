# CI/CD and Testing

Status: **living document** — start here, extend as the pipeline grows.

This describes how changes are validated automatically and shipped as the single
Mori image. It covers the pipeline stages, the testing strategy (including why
tests don't need an external identity provider), the security gates, the exact
commands, and an example workflow you can adapt.

Related decisions and docs:

- Delivery model: [`../decisions/adr-0013-delivery-model.md`](../decisions/adr-0013-delivery-model.md)
- Environments and ArgoCD promotion: [`environments.md`](environments.md)
- Vulnerability policy and owner communication: [`security-and-dependencies.md`](security-and-dependencies.md)
- Artifact/image strategy: [`image.md`](image.md)
- Runtime shape: [`openshift.md`](openshift.md)

## Goals

- Every change is validated automatically: compile, unit/integration, protocol,
  end-to-end, UI, accessibility, and a **container smoke test of the built image**.
- **Fail closed on dangerous findings**: secrets, exploitable vulnerabilities,
  lockfile drift, invalid manifests.
- Tests are **deterministic and IdP-free** (see `../auth/oidc.md` → Testing & CI,
  ADR-0008).
- Dependencies stay current automatically, with a human boundary for majors.
- One artifact is built, verified, and promoted **by digest** through `acc` to
  `prod` (see [`environments.md`](environments.md)).
- A non-technical owner can accept in `acc` and promote with a plain-language
  summary.
- Fast feedback via dependency/build caching; keep failure artifacts.

## Pipeline at a glance

```mermaid
flowchart LR
    subgraph PR["Every PR / commit"]
        A["Validate: fmt · lint · typecheck · tests"] --> B["Security: secrets · SAST · deps · licenses"]
        B --> C["Build: server · client · MCP"]
        C --> D["E2E: wire · OIDC mock · MCP · UI"]
        D --> E["Image: build · SBOM · scan · sign"]
        E --> F["Container smoke: start · health · round trip"]
        F --> G["Accessibility: axe · keyboard · contrast"]
    end
    G -->|main| H["Deploy acc: update overlay digest"]
    H --> I[ArgoCD sync + post-sync check]
    I --> J[Owner tests acc]
    J --> K[CI opens prod PR]
    K --> L[Owner merges → ArgoCD prod]
```

A PR is blocked if any stage fails. The same digest that passes here is the one
promoted; nothing is rebuilt for production.

## Local contract (host-neutral)

The [`Makefile`](../../Makefile) is the executable contract; a CI workflow is a
thin adapter around it. CI installs the pinned toolchains (`rust-toolchain.toml`,
`.nvmrc`), runs `make install` and `make browsers` once per cache, then runs
`make verify`. Release jobs call `make image`, `make scan`, and `make sbom`.

| Target | What it does | Status |
|---|---|---|
| `make install` | `npm ci` for client + MCP (lockfile-exact) | implemented |
| `make browsers` | Install Playwright Chromium (cache this) | implemented |
| `make fmt-check` / `make lint` | `cargo fmt --check`; `cargo clippy -D warnings` + TS typecheck | implemented |
| `make test` | `cargo test` + MCP tests | implemented |
| `make build` | Server, `client/dist`, `mcp/dist` | implemented |
| `make e2e` | Build, then `e2e.mjs`, `oidc-e2e.mjs`, `mcp-e2e.mjs`, Playwright | implemented |
| `make verify` | All PR gates in one command | implemented |
| `make image VERSION=…` | Build the single image | implemented |
| `make scan` / `make sbom` | Trivy / CycloneDX SBOM (tool-dependent) | implemented |
| `make image-smoke` | Start the built image, check health + a REST/WS round trip | **planned** |
| `make a11y` | `axe` + keyboard/contrast checks via Playwright | **planned** |
| `make audit` | `cargo audit` + OSV/npm audit + license check | **planned** |
| `make sign` | cosign sign + attest the image | **planned** |
| `make deploy-acc` | Update the acc overlay digest and commit | **planned** |

Planned targets are added to the Makefile when the CI host is chosen; the stages
below are the contract regardless of how the runner invokes them.

## Stages

### 1. Validate

- **Format & lint:** `cargo fmt --check`; `cargo clippy --all-targets -D warnings`;
  `npm run typecheck`.
- **Unit / integration tests:** `cargo test` (model round-trips, protocol
  framing/serde, storage adapter on in-memory SQLite, `apply_edit`
  group/reorder, auth query parsing); `npm test` for the MCP adapter.
- **Lockfile integrity:** `cargo build --locked`, `npm ci`. CI must never rewrite
  a lockfile; a changed lockfile without a matching manifest change is a failure.

### 2. Security and supply chain

Blocking checks; see [`security-and-dependencies.md`](security-and-dependencies.md)
for the severity policy, SLAs, and exception format.

- Secret scanning (history + tree) — **any verified secret blocks**.
- SAST (Rust + TypeScript) for high-confidence, high-severity issues.
- Dependency advisories on `Cargo.lock`, client and MCP lockfiles.
- License policy (`cargo deny` / license check).
- Container CVE scan of the **built digest** (`make scan`).
- Manifest validation (`kubeconform` / `kube-linter` / Trivy config) on the
  deploy tree.
- SBOM (`make sbom`) and image signature/provenance (planned `make sign`).

### 3. Dependency updates

Handled by **Renovate** (or Dependabot): grouped patch/minor PRs, separate
majors, weekly lockfile maintenance, digest-pinned base images, and SHA-pinned
actions. Auto-merge only after **all** gates pass. See
[`security-and-dependencies.md`](security-and-dependencies.md#dependency-automation).

### 4. Build

- Server: `cargo build` (tests and Playwright use the resulting `mori-server`
  binary).
- Client: `npm ci && npm run build` → `client/dist`.
- MCP adapter: `cd mcp && npm ci && npm run build` → `mcp/dist`; `npm pack`
  produces the tarball that the image also serves.
- Image: one multi-arch build (amd64 + arm64) per commit, addressed by digest.

### 5. End-to-end tests

- `node scripts/e2e.mjs` — spawns the server on loopback with a temp SQLite DB
  and drives REST + WebSocket (create → connect → EDIT → MOVE → text → arrow →
  delete → group → reorder → persist, invite mint/accept/revoke, shared presence,
  API tokens, dev-identity isolation, **board deletion and live-room close**).
- `node scripts/oidc-e2e.mjs` — local mock IdP; login → authorize → callback →
  session → API → logout. No external IdP or network access.
- `node scripts/mcp-e2e.mjs` — mints a board-scoped token, spawns the built
  `mori-mcp`, drives `initialize → tools/list → tools/call → resources/read`.
- Playwright (`client/e2e/*.spec.ts`) via `scripts/serve-test.mjs`.

### 6. Container smoke test (the built image, not the dev build)

The e2e suites run the locally built binary. This stage proves the **shipped
artifact** works:

- `docker run` the image (or `docker compose up` the release shape), non-root,
  read-only root FS;
- wait for `/healthz`, require `/readyz` to report storage reachable;
- fetch `/` and confirm the client bundle loads; check security/cache headers;
- drive one REST + WebSocket round trip inside the container and read it back;
- confirm `/downloads/mori-mcp.tgz` exists and its `package.json` version matches
  the release;
- tear down. Failures capture container logs.

This catches problems the in-process tests cannot: missing static files, wrong
paths, distroless permissions, base-image regressions.

### 7. Accessibility and usability

Automated (blocking for regressions we can detect) plus a manual checklist:

- **axe-core** (`@axe-core/playwright`) on the main surfaces: board load, tool
  bar, menu, dialogs (Drawings, Export, Invite, Token, Appearance, Shortcuts),
  presence bar — target **WCAG 2.2 AA** rules.
- **Keyboard-only** journeys: open menus/dialogs with the keyboard, reach all
  controls, visible focus, `Esc` closes, no focus traps.
- **Color contrast** for app chrome in **both** themes and for canvas text in both
  canvas appearances.
- **Usability smoke:** the same account/drawing journey the owner will run (see
  the plain-language summary), scripted where practical.

Limitations are documented, not hidden: canvas content is a bitmap surface and is
not fully screen-reader accessible. The chrome and exported formats are the
accessible path; see [`../architecture/client-technology.md`](../architecture/client-technology.md).

### 8. Publish artifact

- Push the image by digest to the registry; attach SBOM and provenance.
- Verify the signature before any deploy.
- Keep the MCP tarball as a build artifact (and inside the image).
- Record digest, SBOM, scan report, and test reports for the release.

### 9. Deploy acceptance

- Update `overlays/acc` to the new **digest** and commit (bot branch or `main`).
- ArgoCD reconciles `mori-acc`; run the post-sync synthetic check.
- acc uses `oidc` and its own Entra app registration, so the owner exercises the
  real login path.
- If the post-sync check fails, alert the owner; **do not** open the prod PR.

### 10. Promote to production

- After the owner accepts in acc, CI opens a **pull request** against
  `overlays/prod` with the new digest and the plain-language summary.
- The owner (or a maintainer) reviews and merges; ArgoCD syncs `mori-prod`.
- Post-sync check runs and alerts on failure.
- CI never holds cluster credentials and never applies manifests directly.

See [`environments.md`](environments.md) for the repo layout and ArgoCD apps.

> **Build order matters:** stages 5 require the **server binary** and the
> **client bundle** to exist first (`cargo build` and `npm run build`); the MCP
> test also needs `mcp/dist`. Playwright does not build for you — its `webServer`
> just runs the prebuilt server against `client/dist`.

## Testing strategy

| Layer | What it covers | Where | Needs IdP? |
|---|---|---|---|
| Unit / integration (Rust) | Domain/model, protocol framing + serde, storage adapter, `apply_edit` (group/reorder), auth param parsing | `server/src/**` `#[cfg(test)]` | No |
| Postgres adapter | SQL/JSONB round trips, collaborators, tokens, invite epoch | `server/src/pg_storage.rs` (set `MORI_TEST_POSTGRES_URL`) | No (local Postgres) |
| Identity boundary | `Principal` resolved by `CurrentUser` extractor; domain/storage depend only on user id | `server/src/auth.rs` | No |
| E2E smoke | Full wire flow + persistence + identity isolation + invites + presence/cursors + API tokens + deletion + readiness, security headers, cache policy | `scripts/e2e.mjs` | No (dev auth) |
| UI (Playwright) | Page loads, toolbar/menu, board management, presence badges, invite dialog + cross-user join, remote cursors, exports, undo/redo, connectors | `client/e2e/*.spec.ts` + `scripts/serve-test.mjs` | No (dev auth) |
| Auth flow (OIDC) | Real redirect/callback/session + id_token/JWKS verification, `/api/me`, logout | `scripts/oidc-e2e.mjs` vs a **local mock OIDC provider** | Local mock |
| MCP adapter | stdio JSON-RPC, tool/resource surface, bearer token on REST + WebSocket, persisted edits | `scripts/mcp-e2e.mjs` + `mcp/dist` | No (dev auth) |
| Container smoke | The built image starts, serves the client, stores and returns a board, exposes the MCP tarball | `make image-smoke` (planned) | No (dev auth) |
| Accessibility | axe on chrome/dialogs, keyboard-only paths, contrast in both themes | `make a11y` (planned), Playwright + axe | No |
| Usability journey | The owner's acceptance path, scripted | Playwright | No |
| Load / capacity (planned) | Single-pod capacity, p95 edit latency | dedicated harness | No |

### Identity in tests (why this stays easy)

- Server runs `MORI_AUTH_MODE=dev`; the default dev user is fixed.
- A test can select a user via `?as=<name>` (the client forwards it to **both**
  API calls and the WebSocket URL) or the `X-Mori-Test-User` header. This lets a
  single test drive **multiple simulated users** on one board.
- Test users map to deterministic ids and are created lazily.
- Production runs `oidc`; dev auth refuses to start with `MORI_ENV=production`.
  `?as=` / the test header are ignored in `oidc` mode.
- `acc` runs `oidc`, so CI's mock-IdP test covers the flow and the owner covers
  the real provider interaction.

## Plain-language change summary

Every promotion includes a generated summary for the product owner: what changed
(user-visible first), whether data is at risk, numbered acceptance steps, and a
"if something is wrong, don't merge" escape hatch. The template and a
technical-to-plain translation table live in
[`security-and-dependencies.md`](security-and-dependencies.md#communicating-to-the-product-owner).

### Optional: LLM-assisted drafting (e.g. GitLab with an on-prem model)

If the runner is GitLab and a self-hosted model is available, it can **draft**
the owner summary. Use it as a writing assistant, not an authority:

- **Facts come from the pipeline.** The digest, pass/fail results, scan
  severities and the "no known exploitable vulnerabilities" sentence are
  computed by the pipeline and passed to the model as fixed inputs. The model
  rewrites them; it does not decide them.
- **Acceptance steps come from real tests.** Feed it the Conventional Commit
  log, the `CHANGELOG` entry, and the Playwright test titles (which name real
  menu items and journeys) so it does not invent UI. Diff stat and the
  classified findings fill in "what changed".
- **Schema-constrained, temperature 0, pinned model.** Generate the summary
  template (or JSON rendered into it), pin the model/version in config, and keep
  a deterministic template as the fallback. The release must not block if the
  model is unavailable.
- **Treat all inputs as untrusted.** Commit messages, PR bodies and advisory
  text can contain prompt injection. Delimit them, never interpolate secrets or
  environment variables, and redact internal hostnames before sending.
- **Non-blocking and human-editable.** A maintainer can edit the generated text;
  the owner still decides. Never let the model produce the security verdict.
- **On-prem is the point.** Keeping diffs, commit text and vulnerability data
  inside the organisation is why this is acceptable; still log what is sent and
  keep the endpoint least-privilege.

The plain template and translation table remain the contract; the model is an
optional accelerator, and the pipeline works without it.

## Command reference

| Command | Purpose |
|---|---|
| `cd server && cargo fmt --check` | Rust formatting gate |
| `cd server && cargo clippy --all-targets -- -D warnings` | Rust lints |
| `cd server && cargo test` | Server unit/integration tests |
| `MORI_TEST_POSTGRES_URL=postgres://mori:mori@localhost:5432/mori cargo test postgres_round_trip_when_configured` | Postgres adapter test |
| `cd server && cargo build` | Build the `mori-server` binary (needed by e2e/Playwright) |
| `cd client && npm ci` | Install client deps (lockfile-exact) |
| `cd client && npm run typecheck` | TS type-check |
| `cd client && npm run build` | Build `client/dist` |
| `node scripts/e2e.mjs` | End-to-end smoke test (dev auth) |
| `node scripts/oidc-e2e.mjs` | OIDC login/logout flow against a local mock IdP |
| `cd mcp && npm ci && npm run build` | Install and build the MCP adapter |
| `node scripts/mcp-e2e.mjs` | MCP adapter end-to-end |
| `cd mcp && npm pack` | Produce `mori-mcp-<version>.tgz` |
| `cd client && npx playwright install chromium` | Install the browser (cache this) |
| `cd client && npm run e2e` | Playwright UI tests |
| `make image VERSION=…` | Build the single image |
| `make scan` / `make sbom` | Trivy scan / CycloneDX SBOM |

## Caching and artifacts

- **Cache:** Cargo `~/.cargo` + `server/target`; npm cache; Playwright browser
  cache (`~/.cache/ms-playwright` or platform equivalent); Docker layer cache /
  BuildKit cache mounts.
- **Cancel superseded runs** on the same ref; never cancel a deploy job mid-flight.
- **Artifacts on failure:** `client/test-results/`, `client/playwright-report/`,
  Playwright traces, and spawned-server logs (via `scripts/serve-test.mjs` /
  `scripts/e2e.mjs`).
- **Release artifacts:** image digest, SBOM, provenance, scan report, test
  reports, MCP tarball.

## Gates summary

| Trigger | Must pass |
|---|---|
| **PR / commit** | fmt, lint, typecheck, unit/integration, secrets, SAST, dependency advisories, license, build, all e2e suites, Playwright, accessibility, image build + scan + smoke |
| **Merge to main** | Everything above, then: publish signed digest, update `overlays/acc`, post-sync check |
| **Owner acceptance** | Owner tests acc; CI opens the prod PR with the summary |
| **Prod merge** | Signature verified, post-sync check, git-revert rollback available |
| **Scheduled (daily)** | Re-scan the deployed digest + lockfiles; open/refresh remediation PRs and notify the owner |

## Example workflow (GitHub Actions)

Adapt to GitLab CI or OpenShift Pipelines as needed; the stages above are the
contract. This is illustrative, not committed (the host is still open).

```yaml
name: ci
on:
  push: { branches: [main] }
  pull_request:
  schedule: [{ cron: '0 5 * * *' }]   # daily dependency/CVE rescan

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }       # secret scanning needs history
      - uses: dtolnay/rust-toolchain@stable
      - uses: Swatinem/rust-cache@v2
        with: { workspaces: server }
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
          cache-dependency-path: |
            client/package-lock.json
            mcp/package-lock.json
      - run: make install
      - run: make fmt-check
      - run: make lint
      - run: make test
      - run: make browsers
      - run: make verify
      # security (blocking)
      - run: make audit                  # planned
      - run: make image VERSION=ci-${{ github.sha }}
      - run: make scan
      - run: make sbom
      - run: make image-smoke            # planned
      - run: make a11y                   # planned
      - uses: actions/upload-artifact@v4
        if: failure()
        with:
          name: playwright
          path: |
            client/test-results
            client/playwright-report

  deploy-acc:
    needs: verify
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    environment: acc
    permissions:
      contents: write        # update the deploy overlay
      id-token: write        # registry OIDC + signing
    steps:
      - uses: actions/checkout@v4
      - run: ./ci/publish-and-update-acc.sh   # push digest, edit overlay, commit
      # ArgoCD reconciles acc; post-sync check alerts on failure

  open-prod-pr:
    needs: deploy-acc
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    permissions: { contents: read, pull-requests: write }
    steps:
      - run: ./ci/open-prod-pr.sh             # same digest + plain-language summary
```

> **Never** use `pull_request_target` to build or test untrusted PR code, and
> never expose deploy credentials to fork PRs. Deploy jobs run only after merge.

## OpenShift / Tekton note

- Use OpenShift Pipelines (Tekton) / Pipelines as Code if CI lives in-cluster;
  mirror the same stages as tasks and cache Cargo/npm/Playwright downloads on a
  PVC.
- Keep secrets (registry push, OIDC client secret for runtime, session secret) in
  Sealed/OpenShift Secrets — never in the image or pipeline logs.
- The deploy half stays GitOps: even an in-cluster pipeline writes a digest to
  git and lets ArgoCD apply it.

## Open decisions and gaps

These are the parts that still need a decision or implementation. They are listed
so the pipeline can be built incrementally without losing them.

1. **Runner host** — public GitHub vs private vs in-cluster Tekton. The design is
   host-neutral; this only changes the adapter.
2. **Deploy repo vs in-repo `deploy/`** — see [`environments.md`](environments.md).
3. **Migration tool** — startup schema creation must become explicit,
   expand/contract migrations before the first rolling prod update.
4. **Signing backend** — cosign keyless vs a managed key; wire signature
   verification into ArgoCD.
5. **Backup check** — a prod promotion that includes a migration should confirm a
   recent backup exists (see [`backup.md`](backup.md)).
6. **Load/performance gate** — a single-pod capacity check near the ~20-session
   target; not a PR gate yet.
7. **DAST** — an authenticated scan against acc before prod promotion.
8. **Flaky-test policy** — quarantine with an owner and an expiry; never silently
   retry security gates.
9. **Notification channel** — where the owner gets "acc is ready to test" and
   "prod rollback happened" (chat/email/dashboard).
10. **LLM-assisted owner summary** — whether and when to add a self-hosted model
    (for example on GitLab runners) to draft the summary. The guardrails above
    are the condition for adopting it; the deterministic template stays the
    fallback.
11. **Preview environments** — optional per-PR environments; deferred.

## Extending this document

Add sections here as the pipeline grows, e.g. coverage thresholds, the load
harness, DAST, and canary/blue-green rollout via Argo Rollouts. Keep the
[`Makefile`](../../Makefile) the single source of truth for commands.
