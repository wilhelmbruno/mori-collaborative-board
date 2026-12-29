# v1.0.0 Prep: Migrations, Backlog/Docs Cleanup, Regression Tests — Design

- **Date:** 2026-12-29
- **Status:** Proposed (awaiting plan review)

## Intent

Do the last engineering and documentation cleanup before v1.0.0:

1. Replace startup `CREATE TABLE IF NOT EXISTS` schema setup with explicit,
   versioned database migrations.
2. Move Excalidraw export and the append-only edit log to the post-1.0 backlog
   (the edit log as the preferred path to a future CRDT).
3. Close stale open questions and clean up stale documentation/wording.
4. Fill the regression-test gaps left from the rotation and CI reviews.

## Workstreams (independent, do in this order)

### 1. Database migrations (client/server code + ops wiring)

**Approach:** sqlx's built-in migrator with SQL files embedded at compile time.

- Enable sqlx features `migrate` + `macros`; add
  `server/migrations/sqlite/0001_initial.sql` and
  `server/migrations/postgres/0001_initial.sql`. The baseline migration is the
  current schema verbatim with `IF NOT EXISTS`, so existing databases (which
  have tables but no `_sqlx_migrations`) adopt it with data intact.
- New `server/src/migrations.rs`: static embedded `Migrator`s per dialect,
  `migrate_database(url)`, pending-version checks for SQLite/Postgres.
- `StorageError` gains migration/pending errors. `SqliteStorage::connect` and
  `PostgresStorage::connect` open the pool and **verify** migrations are applied
  (fail fast with a clear “run `mori-server migrate`” error); they never apply
  migrations. `SqliteStorage::in_memory()` still runs the migrator for tests.
- `mori-server migrate` subcommand: connects from `MORI_DATABASE_URL`, applies
  pending migrations, exits 0/1 (usable as the pre-deploy Job or Compose
  one-shot). Unknown arguments exit 2.
- Dev/test wiring: e2e/Playwright/OIDC/MCP scripts run `mori-server migrate`
  before booting the server; `docker-compose.yml` gains a one-shot `migrate`
  service that gates `mori`; image smoke runs `/app/mori migrate` in a separate
  container against a shared writable data dir (and verifies starting the
  server against an unmigrated DB fails); Makefile gains `make migrate`.
- Docs: data-layer migration section (layout, command, expand → migrate →
  contract rules, forward-only), image/docker-compose/openshift/environments/
  ci-cd/README/AGENTS updates; remove migration items from “before production”
  and ci-cd open decisions.
- Tests: SQLite fresh DB (connect fails pending → migrate → connect works →
  migrate idempotent), legacy-schema adoption preserving rows, Postgres gated
  test runs migration; e2e scripts/image smoke cover the real binary/image.

### 2. Backlog & documentation cleanup

- **Excalidraw export → post-1.0 backlog:** add table row + detailed section in
  `BACKLOG.md`; update active docs (`board-format.md`, `data-layer.md`,
  `overview.md`) to say Excalidraw export is deferred (draw.io/native JSON/PNG
  are the shipped exports). Historical ADRs stay as history.
- **Append-only edit log → post-1.0 backlog:** add item as the preferred
  substrate for an op-based CRDT; update the CRDT detailed note to say the edit
  log is the preferred implementation path and tracked in the backlog; update
  `data-layer.md` “Representing a drawing” / migration table accordingly.
- **Close stale open questions** (document implemented answers):
  - overview: per-board single-writer ordering; per-user undo (ADR-0010).
  - board-format: published JSON Schema + contract test; freehand smoothing
    deferred (BACKLOG); nested groups out of scope v1.
  - client-technology: CRDT deferred (BACKLOG); inline editing implemented;
    code-splitting accepted as-is (bundle size documented).
  - agent-integration: remote MCP deferred (BACKLOG); audit retention resolved
    by `MORI_AUDIT_RETENTION_DAYS`.
  - data-layer: edit log moved to BACKLOG; backup/restore + retention shipped;
    schema sync guarded by schema + Playwright contract test.
  - auth/oidc: session cookie TTL 24h (no sliding refresh); scopes configurable
    via `MORI_OIDC_SCOPES`; note collaborator removal is not implemented
    (current behavior: invite reset revokes links, existing collaborators keep
    access) as a documented limitation rather than an open question.
  - environments/security/ci-cd: remove resolved runner-host and migration
    entries; keep genuine operational decisions (deploy repo, signing,
    PostSync, acc digest retention, DAST, LLM summary, fork-PR policy,
    load gate, flaky policy, notifications, preview envs, multi-arch).
- **Stale wording fixes:** `AGENTS.md` runner-host line, `BACKLOG.md` CI note,
  `ci-cd.md` “example workflow you can adapt” → committed workflow,
  `oidc.md` same, `openshift.md` “Before production” migration/audit bullets,
  and any startup-schema wording in image/docker-compose/data-layer docs.

### 3. Regression tests & CI test hardening

- **Rotation (`client/e2e/rotation.spec.ts` + docs wording):**
  - redo restores a multi-selection rotation;
  - Alt+Q with a bound connector remaps clone bindings to cloned shapes;
  - mixed ellipse/text/already-rotated multi-selection keeps relative angles
    under group rotation and Shift snap;
  - draw.io export keeps rotation for rotated text and ellipse;
  - rotated inline editor: assert `transform-origin`/centre matches element,
    standalone rotated text, Esc cancels, typing/resize recentres;
  - fix off-grid snap test to poll persisted rotation;
  - clarify docs: a line has no own rotation field (points move only when
    selected with a rigid group); Shift snap anchors to the clicked element's
    rotation (0° for connectors).
- **CI (`client/e2e/a11y.spec.ts`, `scripts/check-licenses.*`):**
  - visible-focus assertion compares focused vs unfocused computed style
    (instead of always-true `boxShadow !== 'none'`);
  - dark-theme scan asserts `html.dark` and canvas dark appearance;
  - license checker fails closed if `client/node_modules` or
    `mcp/node_modules` is missing or a package manifest cannot be read;
    remove unused `dirname` import; add tests for unparenthesized AND/OR
    precedence, unknown `WITH`, and non-local missing-license rejection.

## Non-goals

Implementing Excalidraw export or the append-only edit log; deploy/signing/
promotion; MCP rotation; group format/server transforms; multi-arch.

## What is left to the builder

Exact task/file/test steps are pinned in the implementation plan.
