# Data Layer

This document describes how Mori stores drawings and how the "personal-by-default, unlimited boards" model maps onto durable storage.

## Requirements

- **Isolation: each user sees only their own drawings.** Access to a board is gated by the authenticated identity (`sub`/`oid`), enforced server-side on every read and write.
- **Unbounded per user.** A user may create arbitrarily many boards; the schema must not impose a per-user board cap.
- **Start simple, build up.** The storage design should be cheap to run locally and on OpenShift, and easy to evolve into a more scalable backend later without rewriting the domain layer.
- **Server authority.** The server is the only writer to durable storage; clients never touch the database directly.

## Principle: a swappable storage adapter

The server depends on a narrow **storage adapter trait**, not on a specific database. This keeps the domain code stable while the backing store can change (local dev → single Postgres instance → managed/shared Postgres, or object storage for snapshots).

```mermaid
flowchart LR
    Domain["Board / auth domain"] --> Adapter["StorageAdapter trait"]
    Adapter --> SQL[(SQL database)]
    Adapter --> Obj["Object storage (future)"]
```

The trait exposes coarse operations such as:

- `create_board(owner_id, title)`, `rename_board(board_id, owner_id, title)`, `get_board(board_id, user_id)` (with an access check), `save_board(board, revision)`, `list_boards(user_id)`
- `board_owner(board_id)`, `add_collaborator(board_id, user_id, role)`
- `invite_epoch(board_id)` / `bump_invite_epoch(board_id)` — board-wide invite revocation
- `create_api_token` / `list_api_tokens` / `revoke_api_token` / `find_api_token` / `touch_api_token`
- `upsert_user` (lazy user creation on login)

### Implemented adapters

- **`SqliteStorage`** — a single file (or `:memory:` in tests); zero external services; suitable for local dev and small deployments. SQLite serializes writers globally.
- **`PostgresStorage`** — UUID/TIMESTAMPTZ types, `JSONB` snapshots, foreign keys and `ON CONFLICT` upserts; suitable for production and the Compose stack. Its schema is managed by explicit migrations (see **Migrations** below).
- The server selects the adapter from `MORI_DATABASE_URL`: `postgres://`/`postgresql://` → Postgres, otherwise SQLite. Both implement the same `Storage` trait; each keeps its own SQL dialect (placeholders/types), and the domain layer is unchanged.

See `../deployment/docker-compose.md` for the local single-image + Postgres stack.

## Recommended starting backend: PostgreSQL

Use **PostgreSQL** as the production durable store, and **SQLite** for local development.

**Rationale**

- Free, ubiquitous, well-supported on OpenShift via operators or managed DBaaS.
- Strong relational guarantees (transactions, foreign keys, row-level constraints) that match the access-control and membership model.
- JSONB columns give us schema flexibility for board/document shapes without migrations for every object type.
- A single Postgres instance comfortably handles far more than the ~20-session initial target, so we don't outgrow it short-term.

**Dev vs. prod**

- **Local development: SQLite** (zero external services) **or Postgres via Docker Compose** (matches production more closely).
- **Production: PostgreSQL.** Full relational guarantees and managed availability on OpenShift.
- Both sit behind the same **storage adapter trait**, so switching between them is configuration-only. Dialect details (placeholders, `UUID`/`TIMESTAMPTZ` vs. SQLite `TEXT`, `JSONB` vs. text JSON) are isolated inside each adapter.

### Schema (initial)

```sql
-- Users are created lazily on first login. The app supplies ids and timestamps.
CREATE TABLE users (
    id            UUID PRIMARY KEY,
    issuer        TEXT NOT NULL,      -- OIDC issuer (e.g. Entra tenant)
    subject       TEXT NOT NULL,      -- stable provider subject (sub / oid)
    display_name  TEXT NOT NULL DEFAULT '',
    created_at    TIMESTAMPTZ NOT NULL,
    UNIQUE (issuer, subject)
);

-- A board is personal by default; owner is the authorization anchor.
CREATE TABLE boards (
    id            UUID PRIMARY KEY,
    owner_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title         TEXT NOT NULL DEFAULT 'Untitled',
    -- The authoritative drawing is stored here (see "Representing a drawing").
    snapshot      JSONB NOT NULL DEFAULT '{}'::jsonb,
    revision      BIGINT NOT NULL DEFAULT 0,  -- monotonically increasing edit counter
    updated_at    TIMESTAMPTZ NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL
);
CREATE INDEX boards_owner_idx ON boards (owner_id);

-- Collaborators granted access via invitation links.
CREATE TABLE board_collaborators (
    board_id      UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role          TEXT NOT NULL, -- 'collaborator' today; future read-only roles
    added_at      TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (board_id, user_id)
);

-- Invitation links are stateless signed tokens; only the revocation epoch is stored.
-- Bumping `epoch` invalidates every link minted with an older value.
CREATE TABLE board_invite_state (
    board_id UUID PRIMARY KEY REFERENCES boards(id) ON DELETE CASCADE,
    epoch    BIGINT NOT NULL DEFAULT 0
);

-- User-scoped API tokens (agents/scripts). Only the hash is stored.
CREATE TABLE api_tokens (
    id           UUID PRIMARY KEY,
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    prefix       TEXT NOT NULL,
    board_id     UUID REFERENCES boards(id) ON DELETE CASCADE, -- optional scope
    created_at   TIMESTAMPTZ NOT NULL,
    last_used_at TIMESTAMPTZ,
    expires_at   TIMESTAMPTZ,
    revoked_at   TIMESTAMPTZ
);
CREATE INDEX api_tokens_user_idx ON api_tokens (user_id);

-- Append-only audit of accepted edits: who (user + API token) changed what.
-- Written in the same transaction as the board snapshot.
CREATE TABLE board_edits (
    board_id   UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
    seq        BIGINT NOT NULL,          -- matches boards.revision
    user_id    UUID NOT NULL,
    token_id   UUID,                     -- set for API-token (agent) edits
    origin     TEXT NOT NULL,            -- 'user' | 'agent'
    op         TEXT NOT NULL,            -- upsert_element | delete_element | batch | ...
    payload    JSONB NOT NULL,           -- the accepted edit
    created_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (board_id, seq)
);
CREATE INDEX board_edits_created_idx ON board_edits (created_at);
```

> `users.issuer` + `users.subject` is the stable external identity that survives email/name changes (see `../auth/oidc.md`).

**Audit log.** `board_edits` is append-only and is written atomically with the snapshot, so every durable edit is attributable. `token_id` is recorded rather than foreign-keyed, so a row survives token revocation (and deleting a token never rewrites history). A batched agent tool call is one row (`op = 'batch'`) with the whole edit as `payload`. Retention is controlled by `MORI_AUDIT_RETENTION_DAYS` (default 90); expired rows are pruned on startup and every six hours. Set it to `0` to keep rows forever.

## Migrations

Schema changes are explicit and versioned. The SQL files live in
`server/migrations/sqlite/` and `server/migrations/postgres/`, embedded into the
server binary with `sqlx::migrate!`, and applied with `mori-server migrate`
(or `make migrate` locally).

- **Baseline adoption:** `0001_initial.sql` is the initial schema written with
  `CREATE ... IF NOT EXISTS`, so databases created by the old startup schema
  setup adopt it without losing data.
- **Explicit only:** the server never applies migrations at startup. It checks
  that every embedded version is applied and refuses to start with a clear
  pending-migrations error otherwise.
- **Expand → migrate → contract:** add new columns/tables in an expand
  migration, deploy code that writes both shapes, and remove the old shape in a
  later contract migration. Migrations are forward-only; roll back with a
  forward fix, restoring from backup only for disaster recovery.
- **Ops:** run `mori-server migrate` as a pre-deploy Job. Compose runs a
  one-shot `migrate` service before `mori`; the deployment docs describe the
  OpenShift Job.
- **Tests:** `server/tests/migrations.rs` covers fresh databases, legacy-schema
  adoption, idempotent re-runs and pending detection; the Postgres checks run
  when `MORI_TEST_POSTGRES_URL` is set.

## JSON data format

Each board document is a JSON object with a stable, versioned envelope and a clean, native vector payload. We **store** a tidy, lossless vector format of our own; interop is handled by **export adapters** (draw.io is implemented; Excalidraw export is deferred post-1.0 — see `../../BACKLOG.md`) rather than by adopting another tool's schema as our storage format.

### Design stance

- **Native format = clean and vector-first.** We own a minimal, lossless shape schema (no hand-drawn `roughness`/`seed` styling noise, no Excalidraw-specific fields) as the single source of truth.
- **Export = adapters.** The shipped adapters produce draw.io `.drawio` (mxGraph) XML, native JSON and PNG; Excalidraw `.excalidraw` JSON export is deferred post-1.0 (`../../BACKLOG.md`), as are imports.
- **Keep the two concerns separate.** Storage stays clean and versionable; exporters can drift and be enhanced without touching the durable format.

### Envelope

```json
{
  "$schema": "/schemas/board-v1.json",
  "type": "mori.board",
  "version": 1,
  "id": "...",
  "title": "Untitled",
  "createdAt": "2026-12-08T09:00:00Z",
  "updatedAt": "2026-12-08T09:30:00Z",
  "elements": []
}
```

- `$schema` points at a published JSON Schema for validation and documentation.
- `version` is the board format version, independent of the wire-protocol version.
- `elements` is the native vector drawing payload (see `board-format.md` for the full schema).

### Native elements (illustrative)

A minimal, vector-clean element set that maps cleanly onto our tool set and both export targets:

```json
{
  "elements": [
    {
      "id": "a1b2c3",
      "type": "rectangle",
      "x": 100,
      "y": 120,
      "width": 240,
      "height": 120,
      "rotation": 0,
      "stroke": { "color": "#000000", "width": 2, "opacity": 1 },
      "fill": { "color": "transparent" },
      "text": null
    }
  ]
}
```

### Export targets

| Target | Format | Status |
|---|---|---|
| draw.io | `.drawio` XML (mxGraph) | Implemented — rectangles/ellipses/connectors/text map to `mxCell` shapes/edges; attached connectors become real source/target connections; groups are flattened and export is editable rather than pixel-identical. |
| Native JSON | `.mori.json` | Implemented — lossless board JSON. |
| PNG | `.png` | Implemented — camera-independent 2× raster snapshot of the canvas appearance. |
| Excalidraw | `.excalidraw` JSON | **Deferred post-1.0** (`../../BACKLOG.md`) — mapping notes are in `board-format.md`. |

> Excalidraw and draw.io import are deferred post-1.0 (see `../../BACKLOG.md`).

### Rules and extensibility

- Store only clean, versioned vector data; do not leak exporter-specific fields into the native format.
- Add Mori-specific fields **only** when they are truly native concepts (e.g. a future per-element access flag); otherwise keep them out of storage.
- New element properties flow from the wire protocol → scene graph → JSON in one direction, keeping the three representations consistent (see `protocol.md` and `client-technology.md`).
- Keep a JSON Schema (published at the `$schema` URL) as the single validation reference — see `board-format.md` for the full schema draft.

## Representing a drawing

Two nested choices, both valid early on:

1. **Snapshot model (start here).** Store the whole board as a single JSONB document (`boards.snapshot`), keyed by an incrementing `version`. Edits read-modify-write the snapshot under a transaction; `version` acts as an optimistic-concurrency check. Simplest to implement and reason about; fine at small board sizes.
2. **Append-only edit log (deferred post-1.0; preferred CRDT path).** Store each accepted edit as an ordered operation row per board (board id, seq, operation, payload). Boards are reconstructed by replaying the log, with periodic snapshots as checkpoints. Enables richer history/undo across collaborators and more efficient partial persistence when boards grow; tracked in `../../BACKLOG.md` as the preferred substrate for an op-based CRDT.

**Recommendation:** the **snapshot model** is the current implementation, behind the storage adapter so we can move to the append-only edit log (or object storage for large snapshots) without touching the domain layer.

## Access enforcement

- Every storage `get` includes the calling user id and returns "not found" or "forbidden" appropriately (avoid leaking existence of boards a user cannot see).
- `list_boards` returns `WHERE owner_id = :user OR board_id IN (SELECT board_id FROM board_collaborators WHERE user_id = :user)` — never a bare table scan of all boards.
- Authorization checks happen in the domain layer; SQL is secondary defense (indexes + `WHERE` clauses), not the only gate.

## Migration / evolution path

| Stage | Backing store | Notes |
|---|---|---|
| 0 (now) | SQLite (local dev) | Single file, runs inside the container image |
| 1 (initial deploy) | Single Postgres instance (operator or managed) | Meets ~20 sessions comfortably |
| 2 (growth) | Postgres + object storage for large snapshots, or an append-only edit log (post-1.0 preferred CRDT path — see `../../BACKLOG.md`) | Preserve the adapter boundary |
| 3 (horizontal) | Shared Postgres + Redis/Valkey fanout (ADR-0014; see `redis-fanout.md` and `../deployment/openshift.md`) | Implemented as optional distributed mode (`MORI_REDIS_URL`); Postgres row-locks board edits, Redis/Valkey carries ephemeral fanout/presence |

## Resolved decisions

- **Append-only edit log:** deferred post-1.0 and recorded in `../../BACKLOG.md` as the preferred substrate for an op-based CRDT.
- **Backup/restore and retention:** shipped via `scripts/backup.sh`, `scripts/restore.sh`, `docs/deployment/backup.md` and `MORI_BACKUP_RETENTION_DAYS`.
- **JSON Schema sync:** the schema is published at `/schemas/board-v1.json`; a Playwright contract test validates a real board against it and guards the element union.
