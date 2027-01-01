# AGENTS.md

Guidance for AI coding agents (and human contributors) working in this repository.

## What this project is

**Mori** is a variant of the Miro collaborative drawing board:

- A real-time whiteboard where drawings are **personal by default**.
- The owner can invite others to **collaborate** on a board via an invitation link.
- Authentication via **OIDC** (targeting Microsoft **Entra ID**, but any OIDC provider should work).

## Technology stack (current decisions)

- **Server:** Rust, [`axum`](https://github.com/tokio-rs/axum) + [`tokio`](https://github.com/tokio-rs/tokio), using a tight, fast, custom network protocol over WebSocket.
- **Client:** TypeScript SPA modeled after Excalidraw. Canvas/board/socket are **vanilla, imperative TypeScript** (Canvas 2D, Vite); UI chrome (toolbar, dialogs, panels) is **React + Tailwind + shadcn/ui** — see `docs/architecture/client-technology.md` and ADR-0006.
- **Deployment:** Kubernetes (targeting OpenShift); single container image containing both server and client code (initial phase).
- **Data layer:** swappable storage adapter; SQLite for local dev, PostgreSQL in production — see `docs/architecture/data-layer.md`.
- **Agent integration:** a separate MCP server adapter lets a user's AI agent contribute to boards — see `docs/architecture/agent-integration.md`.

## Repository structure

```
mori/
├── AGENTS.md                 # This file
├── BACKLOG.md                # Work deliberately deferred past 1.0
├── Dockerfile                # Single image: static musl server + client, distroless/static
├── docker-compose.yml        # Local deployment: Mori + PostgreSQL
├── .dockerignore
├── docs/
│   ├── architecture/
│   │   ├── overview.md           # High-level system architecture
│   │   ├── client-technology.md  # Client-side technology recommendation + rationale
│   │   ├── data-layer.md         # Storage / drawing persistence design
│   │   ├── board-format.md       # Native board JSON format (draft schema)
│   │   ├── agent-integration.md  # AI agent attachment via MCP adapter
│   │   ├── redis-fanout.md       # Distributed mode message flow (Postgres + Redis/Valkey)
│   │   └── protocol.md           # Network/wire protocol design
│   ├── extensions.md             # Customer-branch extension API and workflow
│   ├── deployment/
│   │   ├── openshift.md          # Kubernetes/OpenShift deployment guidance
│   │   ├── image.md              # Single-container image strategy
│   │   ├── backup.md             # Backup, restore and retention
│   │   ├── environments.md       # acc/prod environments, ArgoCD GitOps promotion
│   │   ├── security-and-dependencies.md  # CVE policy, dependency automation, owner comms
│   │   └── ci-cd.md              # CI/CD pipeline + testing strategy (living doc)
│   ├── auth/
│   │   └── oidc.md               # OIDC/Entra ID authentication design
│   └── decisions/                # Architecture Decision Records (ADRs)
│       └── (adr files here)
├── server/                   # Rust/axum/tokio backend
├── client/                   # TypeScript SPA (vanilla Canvas 2D + React/shadcn UI chrome)
├── mcp/                      # Node/TypeScript MCP (stdio) adapter for agents
└── scripts/                  # Dev tooling (e2e smoke tests)
```

## Working conventions

- **Documentation first.** Record design decisions (as ADRs or docs) and keep them consistent with the code as the project evolves.
- **Keep the wire protocol tight.** The protocol is a core product constraint: it must remain small, fast, and well-versioned. See `docs/architecture/protocol.md`.
- **Single image.** For the initial phase, server + client are shipped in one container image. Do not introduce a multi-image deployment without updating `docs/deployment/image.md`.
- **Scale targets.** Code must not hard-limit concurrency, but initial capacity target is ~20 simultaneous sessions. Sizing guidance lives in `docs/deployment/openshift.md`.
- **Security focus.** Auth is a first-class concern; personal-vs-shared access controls must be enforced server-side, never client-side.
- **CI/CD is host-neutral.** The `Makefile` is the executable contract; runners (GitHub Actions, GitLab, OpenShift Pipelines) are thin adapters. GitHub Actions is the first runner adapter (`.github/workflows/ci.yml`); the delivery model is documented in ADR-0013 and `docs/deployment/environments.md`. Do not apply manifests to a cluster from CI — write an image digest to the GitOps overlay and let ArgoCD reconcile.
- **Extensions stay in one directory.** Customer-branch menu items, tools, palette overrides, and styles live in `client/src/extensions/plugins/` and are auto-discovered. Do not add customer-specific code to core files; see `docs/extensions.md`.

## Development commands

- **One-shot verification (host-neutral):** `make verify` — formatting, clippy, typecheck, Rust/MCP tests, and every end-to-end/UI suite (including accessibility). Run `make help` for the full target list; `.github/workflows/ci.yml` is a thin adapter that calls these targets (plus `make audit`, `make image-smoke`, and scan/sbom) rather than re-implementing them. Other targets: `make deny` (cargo-deny policy), `make audit` (advisories + cargo-deny + license allowlist), `make a11y` (focused accessibility spec), `make image-smoke` (built-image smoke test), `make fuzz-smoke` (short `cargo-fuzz` runs; needs `cargo-fuzz` + nightly).
- **Install dependencies:** `make install` (client + MCP, lockfile-exact), then `make browsers` once for Playwright.
- **Local deployment (recommended for trying the image):** `docker compose up --build` (single image + PostgreSQL, serves on `:3000`). Use `docker compose down -v` to wipe the database. See `docs/deployment/docker-compose.md`.
- **Run the server:** `cd server && cargo run -- migrate` first, then `cargo run` (listens on `:3000`, SQLite at `server/mori.db`). The server refuses to start with pending migrations; `make migrate` wraps the migrate step. Env: `MORI_AUTH_MODE` (`dev`/`oidc`), `MORI_ENV` (`production` guards dev auth), `MORI_DATABASE_URL` (`sqlite://…` or `postgres://…`), `MORI_BIND`, `MORI_STATIC_DIR`, `MORI_DEV_USER_ID`, `MORI_DEV_USER_NAME`.
- **Run the client (dev, hot reload):** `cd client && npm run dev` (proxies `/api`, `/auth`, and `/ws` to `:3000`). For OIDC in dev, set `MORI_PUBLIC_URL` to the origin you browse (see `docs/auth/oidc.md`).
- **Build the client:** `cd client && npm run build` (emits `client/dist`, served by the server).
- **Server tests:** `cd server && cargo test`.
- **Client typecheck/build:** `cd client && npm run typecheck`.
- **End-to-end smoke test:** `node scripts/e2e.mjs` (build the server first; needs loopback sockets).
- **Build the MCP adapter:** `cd mcp && npm ci && npm run build` → `mcp/dist`.
- **MCP end-to-end:** `node scripts/mcp-e2e.mjs` (build the server and `mcp/dist` first). Run locally with `MORI_URL`/`MORI_API_TOKEN`/`MORI_BOARD_ID`; see `mcp/README.md`.
- **Playwright UI tests:** `cd client && npx playwright install chromium` (once), then `npm run e2e`. The server runs in dev auth against a temp DB via `scripts/serve-test.mjs`; identities are simulated with `?as=<name>` (dev mode only).
- **Inspect the database:** use SQLite tooling directly, e.g. `sqlite3 server/mori.db '.tables'` or `sqlite3 server/mori.db 'select id, title from boards;'`. For PostgreSQL, use `psql` (or `docker compose exec postgres psql -U mori -d mori`). Set `MORI_DATABASE_URL` when connecting the server to a different database.

## Definition of "done" for this phase

1. All architecture docs exist and are internally consistent.
2. The client technology decision is captured with rationale (accepted).
3. Deployment, auth, data layer, and image strategy are documented with concrete guidance.

## Where to find things

- **High-level architecture:** `docs/architecture/overview.md`
- **Client tech recommendation:** `docs/architecture/client-technology.md`
- **Wire protocol details:** `docs/architecture/protocol.md`
- **Data layer / persistence:** `docs/architecture/data-layer.md`
- **Distributed mode / Redis fanout flow:** `docs/architecture/redis-fanout.md`
- **Board JSON format:** `docs/architecture/board-format.md`
- **Agent integration (MCP):** `docs/architecture/agent-integration.md` (adapter usage: `mcp/README.md`; distribution: `mcp/PUBLISHING.md`)
- **Extensions / customer branches:** `docs/extensions.md` (plugins live in `client/src/extensions/plugins/`)
- **Deployment / OpenShift:** `docs/deployment/openshift.md`
- **Docker Compose (local image + Postgres):** `docs/deployment/docker-compose.md`
- **Container image strategy:** `docs/deployment/image.md`
- **Backup / restore / retention:** `docs/deployment/backup.md`
- **Environments / ArgoCD promotion:** `docs/deployment/environments.md`
- **Security / dependency policy / owner comms:** `docs/deployment/security-and-dependencies.md`
- **CI/CD & testing:** `docs/deployment/ci-cd.md`
- **Authentication design:** `docs/auth/oidc.md`
- **Design decisions log:** `docs/decisions/`
- **Post-1.0 backlog (deferred work):** `BACKLOG.md`
