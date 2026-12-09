# Single-Container Image Strategy

Status: **Current decision** for the initial phase.

## Decision

Ship Mori as a **single container image** that contains both the server (Rust/axum) and the client (static web assets).

```
┌─────────────────────────────────────────┐
│               Container image           │
│                                         │
│   /app/mori        ← Rust server binary │
│   /app/static      ← built client assets│
│                                         │
│   The server serves BOTH:               │
│   - API / WebSocket endpoints           │
│   - static client files                 │
└─────────────────────────────────────────┘
```

**Not in the image:** the **MCP adapter** (`mcp/`) is a separate local Node/TypeScript package launched by the agent host (stdio). It is not deployed with the server image; it authenticates to the server with a user-scoped API token. See `../architecture/agent-integration.md`.

## Rationale

- **Simplicity.** One process, one port, one deployment unit. No separate frontend service or cross-origin configuration in the initial phase.
- **Atomicity.** Client and server are versioned together; a deployed image is a coherent, tested pair.
- **Matching scale.** At ~20 concurrent sessions, there is no reason to run the client-serving and API concerns on separate fleets.

## Build process

1. **Build the client** (e.g. `pnpm build` / `vite build`) → produces a static bundle at `client/dist`.
2. **Build the server** (`cargo build --release`), embedding or referencing `client/dist`.
3. Assemble the final image. Recommended approach:

```dockerfile
# --- build stages ---
FROM node:20-alpine AS client-build
WORKDIR /app
COPY client/ .
RUN pnpm install --frozen-lockfile && pnpm build

FROM rust:1.75 AS server-build
WORKDIR /app
COPY server/ .
# optionally copy client dist for `include_bytes!`/`include_dir!` embedding
COPY --from=client-build /app/dist ./client-dist
RUN cargo build --release

# --- runtime stage ---
FROM gcr.io/distroless/cc-debian12  # or a minimal UBI image for OpenShift
COPY --from=server-build /app/target/release/mori /app/mori
COPY --from=server-build /app/client-dist /app/static
USER 65532:65532
ENTRYPOINT ["/app/mori"]
```

> The exact snippets are illustrative; finalize in the implementation phase. The key invariant is a **single runtime stage** with both the server binary and client assets.

## Serving client assets

Two viable approaches:

1. **Embed** the static assets into the Rust binary at compile time (via `include_dir!`/`rust-embed`). Single binary, nothing to mount, simplest runtime image.
2. **Sideload** the assets into the image filesystem and serve them from disk (`/app/static`). Slightly smaller binary, easier to patch assets without recompiling Rust.

Prefer **embedding** for the initial phase (fewest moving parts), and keep serving-addressable via axum's static-file handlers.

## OpenShift / security notes

- Use a **non-root** runtime user (OpenShift enforces arbitrary UIDs by default; the image must not assume UID 0).
- Prefer a **UBI**-based or **distroless** minimal base to reduce attack surface.
- Bake **no secrets** into the image; runtime config comes from environment variables/Secrets (see `openshift.md`).

## When to revisit

Revert to a multi-image (separate client/CDN) deployment only when one of these becomes true:

- Client and server release cadences diverge materially.
- Static-asset traffic (scale) warrants a separate CDN/cache tier.
- The web client and the API need independent horizontal scaling characteristics.

Any such change must update this document and be captured as an ADR in `../decisions/`.
