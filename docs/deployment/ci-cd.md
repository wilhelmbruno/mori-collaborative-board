# CI/CD and Testing

Status: **living document** — start here, extend as the pipeline grows.

This describes how changes are validated automatically and shipped as the single Mori image. It covers the pipeline stages, the testing strategy (including why tests don't need an external identity provider), the exact commands, and an example workflow you can adapt.

## Goals

- Every change is validated automatically: compile, unit/integration, protocol, end-to-end, and UI tests.
- Tests are **deterministic and IdP-free** (see `../auth/oidc.md` → Testing & CI, ADR-0008).
- Fast feedback via dependency/build caching; keep failure artifacts.
- Produce one deployable image (server + client) for OpenShift (see `image.md`, `openshift.md`).

## Local contract (host-neutral)

The [`Makefile`](../../Makefile) is the executable contract; a CI workflow is a
thin adapter around it. CI installs the pinned toolchains
(`rust-toolchain.toml`, `.nvmrc`), runs `make install` and `make browsers` once
per cache, then runs `make verify`. Release jobs call `make image`, `make scan`,
and `make sbom`.

| Target | What it does |
|---|---|
| `make install` | `npm ci` for client + MCP (lockfile-exact) |
| `make browsers` | Install Playwright Chromium (cache this) |
| `make fmt-check` / `make lint` | `cargo fmt --check`; `cargo clippy -D warnings` + TS typecheck |
| `make test` | `cargo test` + MCP tests |
| `make build` | Server, `client/dist`, `mcp/dist` |
| `make e2e` | Build, then `e2e.mjs`, `oidc-e2e.mjs`, `mcp-e2e.mjs`, Playwright |
| `make verify` | All PR gates in one command |
| `make image VERSION=…` | Build the single image |
| `make scan` / `make sbom` | Trivy / CycloneDX SBOM (tool-dependent) |

## Dependency policy

- **Lockfiles are committed.** CI uses `npm ci` and `cargo build --locked`; a
  build must never rewrite a lockfile.
- **Within-semver updates are routine.** `cargo update` / `npm update` are
  reviewed as a normal change and validated with `make verify`.
- **Majors are deliberate.** They get their own change with a changelog review
  and the full suite; never bundled into a release cut.
- **Toolchains are pinned:** Rust `1.100.0` (`rust-toolchain.toml`), Node 22
  (`.nvmrc`, matching the Docker build stage), and the Docker base images.
- **Current majors:** React 19, Tailwind CSS 4, TypeScript 7, Vite 8,
  `@vitejs/plugin-react` 6, `lucide-react` 1, and `tailwind-merge` 3 on the
  client; axum 0.8, tower-http 0.7, sqlx 0.9, reqwest 0.13, jsonwebtoken 12
  (`rust_crypto`), hmac 0.13, sha2 0.11, base64 0.23, and thiserror 2 on the
  server. `npm audit` is clean.
- **Pinned by upstream:** `matchit` stays at 0.8.4 (axum pins it) and
  `crypto-common` at 0.1.6 (jsonwebtoken/rsa's dependency graph); both are
  transitive and update with those crates.
- **Future majors** repeat the same process: a dedicated, tested change, never
  bundled into a release cut.
- **Automate later:** add Renovate when the CI host is chosen — grouped
  patch/minor updates, majors separate, auto-merge only after `make verify`.

## Pipeline stages (recommended order)

1. **Format & lint**
   - Rust: `cargo fmt --check`; `cargo clippy --all-targets -- -D warnings` (optional gate).
   - Client: `npm run typecheck`.
2. **Build**
   - Server: `cargo build` (tests and Playwright use the resulting `mori-server` binary).
   - Client: `npm ci && npm run build` → `client/dist`.
   - MCP adapter: `cd mcp && npm ci && npm run build` → `mcp/dist`.
3. **Unit / integration tests**
   - `cd server && cargo test` (model round-trips, protocol framing/serde, storage adapter on in-memory SQLite, `apply_edit` group/reorder, auth query parsing).
4. **End-to-end smoke test**
   - `node scripts/e2e.mjs` — spawns the server on loopback with a temp SQLite DB and drives REST + WebSocket (create → connect → EDIT → MOVE → text → arrow → delete → group → reorder → persist, invite mint/accept/revoke, shared presence, plus dev-identity isolation).
5. **OIDC flow test (mock IdP)**
   - `node scripts/oidc-e2e.mjs` — starts a local mock identity provider (discovery/authorize/token/JWKS) and the server in `oidc` mode, then drives login → authorize → callback → session → API → logout. No external IdP or network access.
6. **MCP adapter end-to-end**
   - `node scripts/mcp-e2e.mjs` — mints a board-scoped API token, spawns the built `mori-mcp`, and drives `initialize → tools/list → tools/call → resources/read` over stdio, then verifies persistence via REST.
7. **UI / usability tests (Playwright)**
   - `cd client && npx playwright install chromium` (once per runner; cache it)
   - `cd client && npm run e2e` — Playwright `webServer` runs `scripts/serve-test.mjs` (dev auth, temp DB).
8. **Security / audit**
   - `cargo deny`, `npm audit`/OSV on both lockfiles, secret scanning, then
     `make scan` and `make sbom` on the built image. Wire these as blocking gates
     when the CI host is chosen (see the dependency policy above).
9. **Container image build**
   - Build the single image (server binary + `client/dist`) per `image.md`; tag by commit SHA. The MCP adapter is a separate local Node package and is **not** part of the server image.
10. **Deploy / promote (GitOps)**
   - Push the image by digest, then update the acceptance kustomization; ArgoCD
     reconciles it. Promote production via a PR/release tag. CI never applies
     manifests directly, so rollback is a git revert. (This shape is provisional
     until the CI host and deploy-repo layout are chosen; record the decision in
     an ADR.)

> **Build order matters:** steps 4–7 require the **server binary** and the **client bundle** to exist first (`cargo build` and `npm run build`); the MCP test also needs `mcp/dist`. Playwright does not build for you — its `webServer` just runs the prebuilt server against `client/dist`.

## Testing strategy

| Layer | What it covers | Where | Needs IdP? |
|---|---|---|---|
| Unit / integration (Rust) | Domain/model, protocol framing + serde, storage adapter, `apply_edit` (group/reorder), auth param parsing | `server/src/**` `#[cfg(test)]` | No |
| Postgres adapter | SQL/JSONB round trips, collaborators, tokens, invite epoch | `server/src/pg_storage.rs` (set `MORI_TEST_POSTGRES_URL`) | No (local Postgres) |
| Identity boundary | `Principal` resolved by `CurrentUser` extractor; domain/storage depend only on user id | `server/src/auth.rs` | No |
| E2E smoke | Full wire flow + persistence + identity isolation + invites + presence/cursors + API tokens + readiness, security headers, and cache policy | `scripts/e2e.mjs` | No (dev auth) |
| UI (Playwright) | Page loads, toolbar/menu, presence badges, invite dialog + cross-user join, remote cursor overlay | `client/e2e/*.spec.ts` + `scripts/serve-test.mjs` | No (dev auth) |
| Auth flow (OIDC) | Real redirect/callback/session + id_token/JWKS verification, `/api/me`, logout | `scripts/oidc-e2e.mjs` vs a **local mock OIDC provider** | Local mock |
| MCP adapter | stdio JSON-RPC, tool/resource surface, bearer token on REST + WebSocket, persisted edits | `scripts/mcp-e2e.mjs` + `mcp/dist` | No (dev auth) |
| Load / capacity (planned) | Single-pod capacity, p95 edit latency | dedicated harness | No |
| Accessibility (planned) | `axe` checks on UI pages | Playwright | No |

### Identity in tests (why this stays easy)

- Server runs `MORI_AUTH_MODE=dev`; the default dev user is fixed.
- A test can select a user via `?as=<name>` (the client forwards it to **both** API calls and the WebSocket URL) or the `X-Mori-Test-User` header. This lets a single test drive **multiple simulated users** on one board (needed for collaboration/presence).
- Test users map to deterministic ids and are created lazily.
- Production runs `oidc`; dev auth refuses to start with `MORI_ENV=production`. `?as=` / the test header are ignored in `oidc` mode.

## Command reference

| Command | Purpose |
|---|---|
| `cd server && cargo fmt --check` | Rust formatting gate |
| `cd server && cargo clippy --all-targets -- -D warnings` | Rust lints (optional) |
| `cd server && cargo test` | Server unit/integration tests |
| `MORI_TEST_POSTGRES_URL=postgres://mori:mori@localhost:5432/mori cargo test postgres_round_trip_when_configured` | Postgres adapter test (requires a running Postgres) |
| `cd server && cargo build` | Build the `mori-server` binary (needed by e2e/Playwright) |
| `cd client && npm ci` | Install client deps (lockfile-exact) |
| `cd client && npm run typecheck` | TS type-check |
| `cd client && npm run build` | Build `client/dist` |
| `node scripts/e2e.mjs` | End-to-end smoke test (dev auth) |
| `node scripts/oidc-e2e.mjs` | OIDC login/logout flow against a local mock IdP |
| `cd mcp && npm ci` | Install MCP adapter deps (lockfile-exact) |
| `cd mcp && npm run build` | Build `mcp/dist` |
| `node scripts/mcp-e2e.mjs` | MCP adapter end-to-end (stdio → tools → edits → resources) |
| `cd mcp && npm pack` | Build and produce `mori-mcp-<version>.tgz` for distribution |
| `cd client && npx playwright install chromium` | Install the browser (cache this) |
| `cd client && npm run e2e` | Playwright UI tests |

## Caching and artifacts

- **Cache:** Cargo `~/.cargo` + `server/target`; `npm ci` with npm cache; Playwright browser cache (`~/.cache/ms-playwright` or platform equivalent).
- **Artifacts on failure:** `client/test-results/`, `client/playwright-report/`, Playwright traces (configured `trace: 'on-first-retry'`).
- Upload logs for the spawned server on failure (it runs via `scripts/serve-test.mjs` / `scripts/e2e.mjs`).

## Gates

- **On every PR:** fmt, typecheck, `cargo test`, client build, `scripts/e2e.mjs`, `scripts/oidc-e2e.mjs`, MCP build, `scripts/mcp-e2e.mjs`, Playwright.
- **On main / release:** additionally build & push the image; deploy to staging.

### Publishing the MCP package (optional)

The adapter is distributed separately from the server image (see `../../mcp/PUBLISHING.md`):

- On every PR/main build, run `cd mcp && npm pack` and keep the `.tgz` as a CI artifact.
- On release tags, publish to your registry (`npm publish --registry <private>`) or upload the tarball to your artifact store.
- Keep registry credentials in CI secrets; never bake them into the package.
- Public npm requires a chosen license and a unique/scoped package name.

## Example workflow (GitHub Actions)

Adapt to GitLab CI or OpenShift Pipelines as needed; the stages above are the contract.

```yaml
name: ci
on:
  push:
    branches: [main]
  pull_request:

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: dtolnay/rust-toolchain@stable
      - uses: Swatinem/rust-cache@v2
        with:
          workspaces: server

      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm
          cache-dependency-path: client/package-lock.json

      - name: Server format & lints
        run: cargo fmt --check
        working-directory: server

      - name: Server tests
        run: cargo test
        working-directory: server

      - name: Client deps + typecheck + build
        run: |
          npm ci
          npm run typecheck
          npm run build
        working-directory: client

      - name: Build server binary (for e2e)
        run: cargo build
        working-directory: server

      - name: End-to-end smoke test
        run: node scripts/e2e.mjs

      - name: OIDC flow test (mock IdP)
        run: node scripts/oidc-e2e.mjs

      - name: MCP adapter deps + build
        run: |
          npm ci
          npm run build
        working-directory: mcp

      - name: MCP adapter end-to-end
        run: node scripts/mcp-e2e.mjs

      - name: Install Playwright browser
        run: npx playwright install --with-deps chromium
        working-directory: client

      - name: Playwright UI tests
        run: npm run e2e
        working-directory: client

      - name: Upload Playwright artifacts
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: playwright
          path: |
            client/test-results
            client/playwright-report

  image:
    needs: test
    if: github.ref == 'refs/heads/main'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      # Build the single image per docs/deployment/image.md and push it here.
```

## OpenShift / Tekton note

- Use OpenShift Pipelines (Tekton) / Pipelines as Code if CI lives in-cluster; mirror the same stages as tasks and cache Cargo/Tailwind/Playwright downloads on a PVC.
- Keep secrets (registry push, OIDC client secret for runtime, session secret) in Sealed/OpenShift Secrets — never in the image or pipeline logs.
- Image signing / SBOM / provenance are planned additions.

## Extending this document

Add sections here as the pipeline grows, e.g.:

- Coverage reporting and thresholds.
- `cargo audit` / `npm audit` gating policy.
- Load/performance harness and capacity targets (see `openshift.md`).
- Accessibility (axe) checks.
- SBOM + image signing (cosign) + provenance.
- Staging/production promotion and rollback.
- Remote (Streamable-HTTP) MCP transport tests.
