# Mori

**Mori** is a real-time collaborative whiteboard — a lean, self-hostable Miro variant built around a fast canvas and a tight wire protocol.

Boards are **personal by default**: only the owner sees a drawing until they explicitly share it with an invitation link. Collaboration is live (edits, presence, and cursors), and owners can attach an **AI agent** to a board through an MCP adapter.

> **Status:** 1.3.5 — the 1.x surface (editing, collaboration, OIDC, storage and migrations, GHCR image publishing, and the MCP adapter) is implemented and covered by tests. See the docs for current decisions and [`CHANGELOG.md`](CHANGELOG.md) for release history.

## Highlights

- **Manage your drawings** — the **Drawings** menu lists every board you can open, marks the current one, and lets you delete old ones (owner only). Deleting the board you are viewing closes it for everyone and moves you to another drawing.
- **Attached connectors** — draw an arrow from or onto a shape, or drag an existing line/arrow endpoint onto one, and it stays attached; moving or resizing the shape drags the endpoint along. While attaching, the target is highlighted and four anchor handles appear — release on one to pin that edge midpoint, between handles to pin that exact spot, or inside for auto. Drag the endpoint away to detach, and attached connectors stay connected when exported to draw.io.
- **Undo/redo** — **Cmd/Ctrl+Z** reverts your own last change (draw, move, resize, text, color, group, z-order, delete, attach, paste), and **Cmd/Ctrl+Shift+Z** re-applies it. The history has no length cap and is per user: it never touches a collaborator's work.
- **Dark mode** — separate app-theme and canvas-appearance settings (each System / Light / Dark), persisted between sessions and defaulting to the OS preference.
- **Export** — native JSON, a PNG image (up to 2×), or editable draw.io (`.drawio`) XML from one dialog.

- **Canvas-first editor** — select, move, resize, multi-select, group, z-order, copy/cut/paste, eraser, and inline text/labels.
- **Drag modifiers** — all three are live while a drag is in progress. Hold **Shift** to constrain the move to 45° steps (axis or diagonal); release it to move freely again. Hold **Alt/Option** to drag a copy while the original stays at its start position, including when pressed mid-drag; releasing Option cancels the copy and resumes moving the original. The cursor shows the copy icon while Option is held.
- **Rotation** — hold **Q** and drag to rotate the selection about the centre of its bounds; pressing **Q** mid-drag switches the move into a rotation from the original position, and releasing **Q** returns to moving from that original position (pressing it again resumes rotation). Holding **Q** over a rotatable element shows a rotation cursor (Q wins over Option, and resize handles keep their own cursor). A multi-selection rotates as a rigid group, keeping relative positions and angles (free connectors rotate with it; bound connectors reflow and stay attached); **Shift** snaps the clicked element's own rotation to 15° steps (including 0°, so rotated elements can be straightened; connectors use 0°), and **Alt/Option** duplicates while rotating. Rectangles, ellipses and text rotate (their selection frame rotates too, and resize handles are hidden until rotation is cleared); rotated labels and text are edited in place with a matching rotated editor. Draw.io exports keep rotation. They combine with the drag modifiers.
- **Tools with hotkeys** — `v` Select, `h` Hand (pan), `r` Rectangle, `o` Ellipse, `l` Line, `a` Arrow, `t` Text, `e` Eraser. The full keymap (including group/ungroup and z-order) is under **Menu → Shortcuts**, or press **`?`**.
- **Zoom and pan** — the Hand tool (`h`) or two-finger trackpad scrolling pans; **Ctrl/Cmd+wheel** (trackpad pinch) and tablet two-finger pinch zoom around the pointer (25%–100%), with a toolbar zoom group (−, percentage, +) that zooms around the viewport centre. **Fit drawing** (toolbar button, `0`, or `Cmd/Ctrl+0`) fits the drawing with padding, capped at 100%. Coordinates are unbounded and content can live outside the initial viewport.
- **Magnetic grid** — **Menu → Show/hide grid** draws a subtle grid behind the board and gently snaps move/draw/resize gestures to the nearest 20-unit line within 8 screen pixels (Shift constraints win, and the radius scales with zoom). The grid is per user, remembered between sessions, and never exported.
- **Wrapped, auto-fitting labels** — text inside shapes wraps and shrinks to fit; **Shift+Enter** inserts a line break in text and labels, and labels stay readable on the light fill palette. **Cmd/Ctrl+Shift+.** and **,** step the selected text or label up and down a font-size ladder.
- **Live collaboration** — server-authoritative edits over WebSocket, presence roster, and remote cursors.
- **Optional multi-replica fanout** — setting `MORI_REDIS_URL` (Redis or Valkey; PostgreSQL required) shares edits, presence, cursors, and board-close events across replicas, with rolling-drain readiness; unset keeps the zero-broker single-instance mode.
- **Invitation links** — signed, expiring links grant collaborator access; the owner can reset them.
- **OIDC authentication** — target Entra ID, works with any compliant provider. No passwords stored.
- **Agent integration (MCP)** — a stdio adapter lets an AI agent read and edit boards as the user, through the same authoritative edit path; multi-element tool calls are sent as one atomic batch. Draw mode (`MORI_MCP_MODE=draw`) adds generic workshop helpers — `create_regions` for visual section/bucket boxes and `arrange_elements` for batch grid packing — used suggest-first: the agent proposes categories and only mutates after explicit confirmation.
- **Swappable storage** — SQLite for local development, PostgreSQL in production/Compose.
- **Single container image** — static musl server + client bundle on `distroless/static`, targeting Kubernetes/OpenShift.

## Architecture

```mermaid
flowchart TB
    Browser["Browser client<br/>TypeScript SPA"] -->|"HTTPS + WebSocket"| Server["Mori server<br/>Rust · axum · tokio"]
    Agent["AI agent / MCP host"] -->|"MCP over stdio"| Adapter["mori-mcp adapter<br/>Node · TypeScript"]
    Adapter -->|"REST + WebSocket"| Server
    Server -->|"storage adapter"| DB[("SQLite (dev)<br/>PostgreSQL (prod)")]
    IdP["OIDC provider<br/>e.g. Entra ID"] -.->|"login"| Browser
```

- The **client** is vanilla TypeScript Canvas 2D for the board and React + Tailwind + shadcn/ui for the chrome (toolbar, menus, dialogs).
- The **server** serves the client, owns the WebSocket protocol, enforces access control, keeps active boards in memory, and persists through the storage adapter.
- **Distributed mode** (`MORI_REDIS_URL`) serializes edits per board through PostgreSQL row locks and fans out APPLY/PRESENCE/CURSOR/delete events plus presence TTLs through Redis/Valkey; see [ADR-0014](docs/decisions/adr-0014-redis-fanout.md). Without that variable the single-process in-memory hub runs unchanged.

## Quick start (Docker Compose)

Requires Docker with Compose.

```sh
docker compose up --build
```

Open <http://localhost:3000>. This starts:

- `postgres` — PostgreSQL 16 with a persistent volume;
- `migrate` — a one-shot job (same image) that applies the database migrations and exits;
- `mori` — the single image (server + client), on port `3000`, started after `migrate` succeeds.

Compose defaults to **dev auth** (no identity provider). Use `?as=<name>` to simulate multiple identities while testing collaboration.

```sh
docker compose down       # stop
docker compose down -v    # stop and wipe the database
```

To use OIDC instead, see [`docs/deployment/docker-compose.md`](docs/deployment/docker-compose.md) and [`docs/auth/oidc.md`](docs/auth/oidc.md). You will need an OIDC client (e.g. an Entra ID app registration) and a stable `MORI_SESSION_SECRET`.

## Local development

**Server** (SQLite at `server/mori.db`, listens on `:3000`; apply migrations first):

```sh
cd server
cargo run -- migrate
cargo run
```

**Client** (Vite dev server with hot reload, proxying `/api`, `/auth`, `/ws` to `:3000`):

```sh
cd client
npm install
npm run dev
```

Build the client bundle that the server serves:

```sh
cd client
npm run build      # emits client/dist
```

## Configuration

Key environment variables (see the docs for the full set):

| Variable | Purpose |
|---|---|
| `MORI_AUTH_MODE` | `dev` (fixed test users) or `oidc`. Dev auth refuses to start with `MORI_ENV=production`. |
| `MORI_ENV` | Set to `production` to guard against dev auth. |
| `MORI_DATABASE_URL` | `sqlite://…` or `postgres://…`. Distributed mode requires PostgreSQL. |
| `MORI_REDIS_URL` | Optional Redis/Valkey URL (`redis://` or `rediss://`) enabling multi-replica fanout; unset keeps single-instance in-memory mode. Distributed mode fails closed if broker health is lost. |
| `MORI_RECONCILE_SECS` / `MORI_DRAIN_DELAY_SECS` | Distributed reconciliation interval (default `30`) and SIGTERM drain delay before closing sockets (default `5`). |
| `MORI_REDIS_PRESENCE_TTL_SECS` / `MORI_REDIS_GAP_TIMEOUT_MS` / `MORI_REDIS_COMMAND_TIMEOUT_MS` / `MORI_SHUTDOWN_GRACE_SECS` | Optional tuning defaults: presence TTL `75`, gap timeout `2000`, command timeout `2000`, shutdown grace `5`. |
| `MORI_BIND` | Listen address, e.g. `0.0.0.0:3000`. |
| `MORI_STATIC_DIR` | Directory with the built client (`client/dist`). |
| `MORI_PUBLIC_URL` | External base URL used for OIDC redirects, invite links, and downloads. |
| `MORI_SESSION_SECRET` | Signs sessions and invitation links. Set a stable random value in production. |
| `MORI_OIDC_ISSUER_URL` / `MORI_OIDC_CLIENT_ID` / `MORI_OIDC_CLIENT_SECRET` | OIDC provider settings. |
| `MORI_OIDC_WELL_KNOWN_URL` / `MORI_OIDC_SCOPES` | Optional discovery URL and scopes. |
| `MORI_DEV_USER_ID` / `MORI_DEV_USER_NAME` | Fixed identity for dev auth. |
| `MORI_AGENT_EDITS_PER_SEC` / `MORI_AGENT_EDIT_BURST` | Per-token edit throttle for agents (default `20`/`40`; `0` disables). |
| `MORI_AUDIT_RETENTION_DAYS` | How long to keep the per-edit audit log (default `90`; `0` keeps forever). |
| `MORI_LOG_FORMAT` | Log output format: `text` (default) or `json` (one JSON object per line to stdout). Invalid values fail startup. |
| `RUST_LOG` | Tracing filter, e.g. `info,mori_server=debug`. |

Copy [`.env-example`](.env-example) to `.env` for the Compose deployment and fill in the values you need.

## Agent integration (MCP)

Mori exposes a separate **MCP adapter** in [`mcp/`](mcp/) that lets an agent discover and call board operations. It authenticates with a user-scoped API token and maps each tool call onto the same server edit path humans use.

```sh
cd mcp
npm ci
npm run build     # emits mcp/dist/index.js
```

Create a token in the app (**menu → Agent token**), then configure your agent host with:

| Variable | Meaning |
|---|---|
| `MORI_URL` | Server base URL, e.g. `http://localhost:3000` |
| `MORI_API_TOKEN` | `mori_pat_…` token (required) |
| `MORI_BOARD_ID` | Default board id (optional) |
| `MORI_MCP_MODE` | `diagram` (default) or `draw` (adds element primitives and the workshop helpers `create_regions` / `arrange_elements`) |
| `MORI_MCP_DEBUG` | `1` for transport diagnostics |

See [`mcp/README.md`](mcp/README.md) for Zed/Claude Desktop configuration and the tool list, and [`docs/architecture/agent-integration.md`](docs/architecture/agent-integration.md) for the design.

## Extending Mori (customer branches)

Customer-specific menu items, tools, palette overrides, and stylesheets live in
one directory and are auto-discovered at build time:

```
client/src/extensions/plugins/
```

A plugin is a `.ts`/`.tsx` file default-exporting `defineExtension(...)`; plain
`.css` files in the same folder are loaded globally. Copy
[`example.tsx.example`](client/src/extensions/plugins/example.tsx.example) to
`customer.tsx` to start. Upstream core files stay untouched, so a customer branch
can rebase onto `main` with minimal conflicts.

See [`docs/extensions.md`](docs/extensions.md) for the API, rules, and branch
workflow.

## Testing

```sh
make verify                             # validation gates: fmt, lint, tests, e2e + a11y
make audit                              # dependency advisories + license allowlist
make image VERSION=smoke && make image-smoke VERSION=smoke   # container smoke test
make a11y                               # accessibility suite (axe + keyboard/contrast)
```

The individual commands, if you need them:

```sh
cd server && cargo test                 # Rust unit/integration tests
cd client && npm run typecheck          # TypeScript type-check
cd client && npm run build              # production bundle
cd client && npx playwright install chromium   # once
cd client && npm run e2e                # Playwright UI tests (includes a11y)

node scripts/e2e.mjs                    # protocol/persistence smoke test
node scripts/mcp-e2e.mjs                # MCP adapter end-to-end
```

The Playwright harness runs the real server in dev auth against a throwaway SQLite database (`scripts/serve-test.mjs`), so OIDC is not needed for UI tests. `make` targets are the CI contract and `.github/workflows/ci.yml` runs them on PRs, `main`, `v*` tags, and a daily schedule; see [`docs/deployment/ci-cd.md`](docs/deployment/ci-cd.md).

## Project layout

```
mori/
├── client/     TypeScript SPA (Canvas 2D board + React/shadcn UI chrome)
│               Extensions: client/src/extensions/plugins/ (auto-discovered)
├── server/     Rust/axum/tokio server, protocol, auth, storage adapters
├── mcp/        MCP (stdio) adapter for AI agents
├── docs/       Architecture, auth, deployment, and ADRs
├── scripts/    End-to-end and MCP smoke tests
├── Dockerfile          Single image: static musl server + client
└── docker-compose.yml  Local deployment with PostgreSQL
```

## Documentation

Start with [`docs/architecture/overview.md`](docs/architecture/overview.md), then:

- [Client technology](docs/architecture/client-technology.md)
- [Wire protocol](docs/architecture/protocol.md)
- [Distributed mode: Redis/Valkey fanout](docs/architecture/redis-fanout.md)
- [Data layer](docs/architecture/data-layer.md)
- [Board JSON format](docs/architecture/board-format.md)
- [Agent integration](docs/architecture/agent-integration.md)
- [Extensions](docs/extensions.md)
- [Authentication (OIDC)](docs/auth/oidc.md)
- [Deployment on OpenShift](docs/deployment/openshift.md)
- [Environments and GitOps promotion](docs/deployment/environments.md)
- [Security and dependencies](docs/deployment/security-and-dependencies.md)
- [Single-container image](docs/deployment/image.md)
- [Backup and restore](docs/deployment/backup.md)
- [CI/CD and testing](docs/deployment/ci-cd.md)
- [Architecture decision records](docs/decisions/)

## Versioning

Releases follow [semantic versioning](https://semver.org/spec/v2.0.0.html) for the **product** — the git tag (`v1.3.5`), the container image, and the MCP package, which move together. See [`CHANGELOG.md`](CHANGELOG.md); the current release is **1.3.5**.

From `1.0.0` onward, breaking changes need a major bump, new features a minor bump, and fixes a patch release.

These carry their own versions and do **not** track the product version:

| Axis | Version | Bumped when |
|---|---|---|
| Board document format | `1` (`$schema` `board-v1`) | a stored document would no longer load |
| Wire protocol | `1` (`PROTOCOL_VERSION`) | an old client cannot ignore the change |
| Extension API | `1` (`EXTENSION_API_VERSION`) | `defineExtension` changes incompatibly |

Upgrade order within a release is **server first, then clients** — see the compatibility notes in the changelog.

## Deployment

Mori targets Kubernetes/OpenShift with one container image containing both server and client, a PostgreSQL database, and TLS at the ingress/route. The image runs as non-root on a read-only filesystem and serves:

- `/healthz` — liveness
- `/readyz` — storage readiness

CI publishes the tested image to GitHub Container Registry (`ghcr.io/wilhelmbruno/mori-collaborative-board`) on pushes to `main` and `v*` tags — see [`docs/deployment/image.md`](docs/deployment/image.md#registry).

See [`docs/deployment/openshift.md`](docs/deployment/openshift.md) and [`docs/deployment/image.md`](docs/deployment/image.md).

## Security notes

- Authorization is enforced server-side; the client is never trusted for access decisions.
- In production use `MORI_AUTH_MODE=oidc`, a real `MORI_SESSION_SECRET`, TLS, and a real PostgreSQL deployment.
- API tokens act as the user. Prefer **board-scoped, expiring** tokens for agents and revoke them when done.
- Dev auth is for local testing only and is rejected when `MORI_ENV=production`.

## License

Mori is licensed under the [Apache License 2.0](LICENSE).

## Contributing

The project is documentation-first: design decisions live in `docs/` (including ADRs) and should be updated alongside changes. See [`AGENTS.md`](AGENTS.md) for repository conventions and the development command reference. Issues and pull requests are welcome.
