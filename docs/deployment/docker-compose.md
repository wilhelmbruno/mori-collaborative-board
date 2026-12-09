# Docker Compose (local deployment)

A one-image Mori (server + client) plus **PostgreSQL**, for trying the deployment
locally. The image is built from the repo-root `Dockerfile`:

- client bundle built with Node/Vite;
- server built as a **static musl** binary;
- runtime on `gcr.io/distroless/static-debian12:nonroot`;
- client assets served by the Rust server from `/app/static`;
- PostgreSQL storage (`PostgresStorage`).

## Run

```sh
docker compose up --build
# or, after the first build:
docker compose up -d
```

Open <http://localhost:3000>. Check health and logs:

```sh
curl -i http://localhost:3000/healthz   # liveness
curl -i http://localhost:3000/readyz    # storage readiness
docker compose logs -f mori
```

Stop / wipe data:

```sh
docker compose down
docker compose down -v   # also removes the postgres volume
```

The first `build` compiles the Rust server (SQLite + Postgres + rustls). BuildKit
cache mounts keep subsequent rebuilds fast.

## Services

| Service | Notes |
|---|---|
| `mori` | The single image. `read_only` root FS, `tmpfs` at `/tmp`, non-root distroless, all capabilities dropped. |
| `postgres` | `postgres:16-alpine`, healthchecked, data in the `postgres-data` volume. |

`MORI_DATABASE_URL` is set to `postgres://mori:mori@postgres:5432/mori` inside the
Compose network. The Postgres port is published as `${POSTGRES_PORT:-5432}` for
local inspection; change it if you already run Postgres.

## Auth

Compose defaults to **dev auth** when `MORI_AUTH_MODE` is unset. Compose also
reads variables from your shell or a `.env` file next to `docker-compose.yml`, so
your existing environment applies.

### Dev auth (no IdP)

With `MORI_AUTH_MODE=dev` (or unset), the server uses a fixed user. Use
`?as=<name>` for multiple simulated identities (dev only). This is the quickest
way to exercise boards, invites, presence, cursors, and agent tokens.

### OIDC (Entra ID)

```sh
export MORI_AUTH_MODE=oidc
export MORI_OIDC_ISSUER_URL='https://login.microsoftonline.com/<tenant-id>/v2.0'
export MORI_OIDC_CLIENT_ID='<client-id>'
export MORI_OIDC_CLIENT_SECRET='<client-secret>'
export MORI_PUBLIC_URL='http://localhost:3000'
export MORI_SESSION_SECRET='<stable-random-secret>'
docker compose up -d --build
```

Register `http://localhost:3000/auth/callback` in the app registration (Web
platform). `MORI_OIDC_WELL_KNOWN_URL` is optional; if set, it must be non-empty
(empty values are ignored).

> The Compose defaults for `MORI_SESSION_SECRET` and `POSTGRES_PASSWORD` are for
> local use only. Set real values (and TLS) before exposing anything.

## MCP package

The image includes the `mori-mcp` npm tarball and serves it at:

```
http://localhost:3000/downloads/mori-mcp.tgz
```

The **Agent token** dialog (menu → Agent token) has a copy button for this URL.
Install it on the agent host with:

```sh
npm install -g http://localhost:3000/downloads/mori-mcp.tgz
mori-mcp   # configured via MORI_URL / MORI_API_TOKEN / MORI_BOARD_ID
```

See `../../mcp/README.md` and `../../mcp/PUBLISHING.md` for agent-host config and
private-registry alternatives.

## Production hardening

- Client WebSocket reconnect with exponential backoff; edits made while offline
  are queued and replayed after resync. A **Connecting…/Reconnecting…** badge is
  shown while the socket is down.
- Server sends keepalive PINGs every 30 s and closes idle connections after 75 s.
- Graceful shutdown on SIGTERM/SIGINT (Compose `stop`/`down`).
- `/healthz` for liveness, `/readyz` for storage readiness.
- Security headers and static cache policy (immutable hashed assets, no-cache
  HTML/downloads, no-store API/auth).
- Responses are gzip/brotli-compressed when requested.

## Inspecting PostgreSQL

Use the server's inspector from the host:

```sh
cd server
MORI_DATABASE_URL=postgres://mori:mori@localhost:5432/mori cargo run --bin mori-db
MORI_DATABASE_URL=postgres://mori:mori@localhost:5432/mori cargo run --bin mori-db -- <board-id>
```

Or use `psql` in the container:

```sh
docker compose exec postgres psql -U mori -d mori
```

The server creates the schema idempotently on startup. For production, move
schema changes to explicit migrations (a later step).

## Useful overrides

| Variable | Default | Purpose |
|---|---|---|
| `MORI_PORT` | `3000` | Host port for the app |
| `POSTGRES_PORT` | `5432` | Host port for Postgres |
| `POSTGRES_PASSWORD` | `mori` | Dev-only Postgres password |
| `MORI_AUTH_MODE` | `dev` | `dev` or `oidc` |
| `MORI_PUBLIC_URL` | `http://localhost:${MORI_PORT}` | Public origin for OIDC/invite links |
| `MORI_SESSION_SECRET` | dev placeholder | Session/invite signing key |
| `RUST_LOG` | `info,mori_server=debug` | Logging |

## Notes

- The runtime image has **no shell**; use `docker compose logs`, host `curl`, and
  `docker compose exec postgres psql` rather than `docker compose exec mori`.
- The server is a single writer for now. Run **one** `mori` replica; use Postgres
  for durability. Horizontal scale-out needs a shared fanout/sticky sessions
  (see `openshift.md`).
- `docker compose down -v` wipes Postgres. Valid browser session cookies then
  have no user row; current sessions are rejected and you must log in again
  (new sessions can lazily recreate the user row).
- The client is served from the same origin as the API/WebSocket, so no CORS
  configuration is needed.
