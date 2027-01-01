# Single-Container Image Strategy

Status: **Current decision** for the initial phase.

## Decision

Ship Mori as a **single container image** that contains both the server (Rust/axum) and the client (static web assets).

```
┌─────────────────────────────────────────┐
│               Container image           │
│                                         │
│   /app/mori        ← static Rust binary │
│   /app/static      ← built client assets│
│                                         │
│   The server serves BOTH:               │
│   - API / WebSocket endpoints           │
│   - static client files                 │
└─────────────────────────────────────────┘
```

**MCP adapter:** the adapter itself runs on the agent host (stdio), but the image **includes its npm tarball** and serves it at `/downloads/mori-mcp.tgz` (plus a versioned copy). The Agent token dialog exposes a copy button for that URL. No public npm publish is required.

**Local deployment:** `docker-compose.yml` runs this image with PostgreSQL. See `docker-compose.md`.

## Rationale

- **Simplicity.** One process, one port, one deployment unit. No separate frontend service or cross-origin configuration.
- **Atomicity.** Client and server are versioned together; a deployed image is a coherent, tested pair.
- **Same-origin auth and transport.** OIDC cookies, invite deep links, `/api`, `/auth`, and `/ws` all share an origin — no CORS or WebSocket origin allowlists.
- **Matching scale.** At ~20 concurrent sessions, static asset traffic is negligible; a separate static tier is unnecessary.

## Runtime base

The runtime stage is `gcr.io/distroless/static-debian12:nonroot`:

- no shell/package manager, non-root user, minimal CVE surface;
- suitable for a **statically linked musl** binary;
- reads client assets and the server binary from `/app`.

We deliberately chose distroless/static over `scratch`: it is only a few MB
larger, but includes CA certificates, `/etc/passwd`, and the standard non-root
layout. `scratch` is possible (see the checklist in ADR/discussions), but the
operational edges are not worth the ~2 MB.

## Build process

The repo-root `Dockerfile` builds the client and server and assembles the runtime:

1. **Client:** `node:22-bookworm-slim` → `npm ci && npm run build` → `client/dist`.
2. **MCP package:** `node:22-bookworm-slim` → `npm ci && npm pack` → `mori-mcp.tgz` (included as a download artifact).
3. **Server:** `rust:1.100-alpine` → build for the target musl triple →
   `mori-server` (statically linked; SQLite is bundled, TLS uses rustls/webpki).
4. **Runtime:** copy the binary, client bundle, and MCP tarball into distroless/static.

Key details:

- `ARG TARGETARCH` selects `x86_64-unknown-linux-musl` or
  `aarch64-unknown-linux-musl`, so the image builds natively on amd64 and arm64.
- Alpine's `gcc` already targets musl; `CC_*`/`CARGO_TARGET_*_LINKER` are set so
  `ring`/cc-rs find the target compiler.
- BuildKit cache mounts for npm and the Cargo registry/target keep rebuilds fast.
- The image runs as `nonroot`, with `read_only` root FS and a `tmpfs` at `/tmp`
  in Compose.

## Registry

CI publishes the image to GitHub Container Registry from release tags after
the image is built and verified (`make scan`, `make sbom`, `make image-smoke`):

- **Image:** `ghcr.io/wilhelmbruno/mori-collaborative-board`
- **Tags:**
  - stable `vX.Y.Z` tags: `vX.Y.Z`, `X.Y.Z`, and `latest`;
  - pre-release tags such as `v1.4.0-rc.1`: `vX.Y.Z-<pre>` and
    `X.Y.Z-<pre>` only — `latest` is unchanged.

  Images are built and published only from release tags; no `main` or `sha-*`
  tags are published. The tag workflow builds, scans, smoke-tests, and signs
  the image it publishes, and rejects tags whose commit is not an ancestor of
  `main`. `latest` tracks the newest **stable** release, never `main` or a
  pre-release.
- **Platform:** `linux/amd64` only for now (multi-arch is deferred).
- **Auth:** the workflow's built-in `GITHUB_TOKEN` with `packages: write` scoped
  to the `image` job, via SHA-pinned `docker/login-action`.
- The first push creates the GHCR package linked to the repository; its
  visibility (public/private) is a one-time setting in GitHub package settings.
- **Cleanup:** the weekly scheduled `cleanup-ghcr` workflow
  (`.github/workflows/cleanup-ghcr.yml`, also manually dispatchable) deletes
  untagged package versions, keeping the 10 most recent untagged versions;
  tagged versions (`latest`, `v*`, `x.y.z`, plus any legacy `main`/`sha-*`
  tags) are never touched.
- **Signing and attestations:** published images are signed by digest with
  keyless cosign via GitHub Actions OIDC; the CycloneDX SBOM is attached as a
  cosign attestation, and SLSA build provenance is attached with
  `actions/attest-build-provenance` and pushed to the registry. Verify with:

  ```sh
  cosign verify \
    --certificate-identity-regexp '^https://github\.com/wilhelmbruno/mori-collaborative-board/\.github/workflows/ci\.yml@refs/tags/v.*$' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    ghcr.io/wilhelmbruno/mori-collaborative-board@sha256:…

  cosign verify-attestation --type cyclonedx \
    --certificate-identity-regexp '^https://github\.com/wilhelmbruno/mori-collaborative-board/\.github/workflows/ci\.yml@refs/tags/v.*$' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    ghcr.io/wilhelmbruno/mori-collaborative-board@sha256:…

  gh attestation verify \
    oci://ghcr.io/wilhelmbruno/mori-collaborative-board@sha256:… \
    --repo wilhelmbruno/mori-collaborative-board
  ```

  Deploy-time verification is still pending the GitOps promotion work
  ([`ci-cd.md`](ci-cd.md) open decisions).

## Serving client assets

Two viable approaches:

1. **Sideload (current):** assets live at `/app/static`; the server serves them
   via `ServeDir` (`MORI_STATIC_DIR=/app/static`), with an SPA fallback to
   `index.html` for deep links.
2. **Embed** the assets into the Rust binary at compile time
   (`include_dir!`/`rust-embed`). Single file, nothing to copy; but every client
   change rebuilds the Rust binary.

Sideloading is simpler for now and keeps client builds independent of the Rust
build. Embedding remains an option if we want a true one-file runtime.

Static serving notes:

- Hashed Vite assets under `/assets/` are cached `immutable` for a year;
  `index.html`/SPA routes and `/downloads/` use `no-cache`; API/auth responses
  use `no-store`.
- Unknown `/api/*` and `/auth/*` paths return 404; only real client routes fall
  back to the SPA.
- Responses are compressed (gzip/brotli) when the client accepts it.

## Production hardening

- Client WebSocket **reconnect with exponential backoff**; disconnected edits are
  queued and replayed after the next `WELCOME` (which resyncs the board).
- A visible **Connecting… / Reconnecting…** badge while the socket is down.
- Server **keepalive PING** every 30 s and idle-connection timeout (75 s).
- **Graceful shutdown** on SIGTERM/SIGINT: axum stops accepting and open
  WebSockets receive a close frame.
- `/healthz` (liveness) and `/readyz` (storage reachability).
- Security headers (CSP, `X-Frame-Options`, `X-Content-Type-Options`,
  `Referrer-Policy`) and static cache policy via middleware.

## Database

The image supports both storage adapters, selected by `MORI_DATABASE_URL`:

- `sqlite:///...` — local/dev, zero external dependency (single writer);
- `postgres://...` or `postgresql://...` — Compose/production, schema managed by
  the migrations embedded in the image.

Migrations are never applied automatically on server startup; run the image's
`migrate` subcommand first (`/app/mori migrate`). Compose does this in a
one-shot `migrate` service before starting `mori`. `PostgresStorage` and
`SqliteStorage` implement the same `Storage` trait.

## OpenShift / security notes

- Non-root by default; supports OpenShift's arbitrary-UID model (avoid assuming a
  fixed UID or writable root FS).
- No secrets in the image; configuration comes from environment/Secrets.
- Use HTTP probes; the distroless runtime has no shell for exec probes.
- For SQLite on a PVC, use a single replica and `ReadWriteOncePod` (or
  `Recreate`); use Postgres when you need durability/HA.

## When to revisit

Revert to a multi-image (separate client/CDN) deployment only when one of these becomes true:

- Client and server release cadences diverge materially.
- Static-asset traffic (scale) warrants a separate CDN/cache tier.
- The web client and the API need independent horizontal scaling characteristics.

Any such change must update this document and be captured as an ADR in `../decisions/`.
