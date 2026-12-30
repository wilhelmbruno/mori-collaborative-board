# Optional Redis/Valkey Multi-Replica Fanout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add optional distributed mode (`MORI_REDIS_URL`) where Postgres serializes board edits across replicas and Redis/Valkey carries fanout, presence, cursors, control events, reconciliation, and rolling-drain readiness, while keeping the current no-Redis single-instance mode unchanged.

**Architecture:** A `BoardHub` abstraction replaces direct `Rooms`/edit handling inside WebSocket processing. `LocalBoardHub` preserves today's in-memory rooms; `RedisBoardHub` commits edits via row-locked Postgres transactions, publishes/consumes `FanoutEvent`s over Redis/Valkey, tracks per-board seq delivery with gap/resync and periodic Postgres revision reconciliation, keeps presence with TTLs in Redis, and fails closed on command/subscriber loss. Startup/readiness/drain are configured in `main.rs`/`app.rs`; no client wire or board-format changes.

**Tech Stack:** Rust/tokio/axum/sqlx Postgres, `redis` crate 1.x with tokio/connection-manager/rustls support (Redis/Valkey protocol), existing Playwright/MCP/native e2e harnesses.

**Spec:** `docs/superpowers/specs/2026-12-30-redis-fanout-design.md` and `docs/decisions/adr-0014-redis-fanout.md`

## Global Constraints

- `MORI_REDIS_URL` unset = current local mode (in-memory rooms, SQLite or PostgreSQL, no broker) unchanged.
- `MORI_REDIS_URL` set = distributed mode: requires PostgreSQL; startup fails fast on SQLite or unreachable Redis/Valkey; supports `redis://` and `rediss://`; credentials redacted in logs.
- Distributed edit ordering: PostgreSQL board row lock (`SELECT ... FOR UPDATE`) + snapshot/revision/audit commit; APPLYs delivered to clients in strictly increasing per-board seq order; duplicates ignored; out-of-order buffered; unresolved gaps close local sockets for resync.
- Periodic reconciliation of every active distributed board against `boards.revision`/existence (default `MORI_RECONCILE_SECS=30`): revision ahead closes reconnectable sockets; missing board closes as `board deleted`; storage errors do not mean deletion.
- Presence is global across pods with TTL/heartbeat (default TTL 75s, heartbeat 30s), roster sorted case-insensitively by display name then connection id; cursors/ephemeral events fan out across pods; clients still ignore own `connectionId`.
- Board delete and edit serialize through the same board row lock; `board_deleted` event closes sockets on all pods; lost event caught by reconciliation.
- Fail closed: command connection OR pub/sub subscriber loss/timeout makes pod not-ready (503 `/readyz`), rejects new `/ws`, stops edits/publishing, and closes local sockets with a normal reconnectable close (never local-only fallback). Post-commit publish failure closes editing connection; no invented APPLY.
- Startup requires command PING and working subscriber; readiness checks storage health + hub health + not draining.
- Rolling drain: SIGTERM -> `/readyz` 503 + reject new `/ws`, wait `MORI_DRAIN_DELAY_SECS` default 5, then close existing sockets and graceful shutdown; present removal on leave; no sticky sessions required.
- No wire protocol, board format, SQLite schema, or client changes.

## Review Focus

- Cross-pod concurrent edits to the same board: no lost updates, monotonic revisions, identical APPLY order on every pod, agent audit/user/token attribution intact.
- Redis command vs subscriber failure and post-commit publish failure: fail-closed transitions, readiness 503, socket close/reconnect, recovery/resubscribe, no stale cached WELCOME.
- Presence expiry/leaves after crash, normal disconnect, board delete, drain; duplicate tab/user behavior; cursor fanout/echo filtering across pods.
- Lost/unpublished APPLY or board delete with no subsequent edit: reconciliation detects within bound, closes/resyncs, delete concurrent with edit has defined outcome.
- Local-mode regression: no Redis/SQLite/Postgres single-instance path, existing tests/`make verify` unchanged; rolling drain doesn’t lose committed edits or leave unready pods accepting sockets.

---

### Task 1: Domain edit helper and transactional storage APIs

**Files:**
- Create: `server/src/edits.rs`
- Modify: `server/src/lib.rs`
- Modify: `server/src/storage.rs`
- Modify: `server/src/pg_storage.rs`
- Modify: `server/src/ws.rs` (import/use shared `apply_edit`; local path unchanged)
- Test: unit tests in `server/src/edits.rs`, `server/src/pg_storage.rs` (env-gated Postgres), `server/src/storage.rs`

**Interfaces:**
- Produces in `edits.rs`:
  - `pub fn apply_edit(board: &mut Board, edit: &Edit)` (moved verbatim from `ws.rs`, plus private `prune_groups`)
  - `pub struct EditActor { pub user_id: Uuid, pub token_id: Option<Uuid>, pub origin: String }`
  - `pub struct CommittedEdit { pub board: Board, pub revision: i64 }`
- Produces on `Storage` trait (`storage.rs`):
  - `pub enum StorageError { ..., Unsupported(String) }` (display text)
  - `async fn commit_edit(&self, board_id: Uuid, edit: &Edit, actor: &EditActor) -> Result<Option<CommittedEdit>, StorageError>;`
  - `async fn board_revision(&self, board_id: Uuid) -> Result<Option<i64>, StorageError>;`
- Semantics:
  - Postgres `commit_edit`: single transaction; `SELECT snapshot, revision, title, created_at, updated_at FROM boards WHERE id=$1 FOR UPDATE`; decode board; apply edit; `updated_at=Utc::now()`; seq=revision+1; update boards snapshot/revision/updated_at; insert `board_edits` audit with seq/actor/op/payload/created_at; commit; return `Some(CommittedEdit { board, revision: seq })`. Missing row -> `Ok(None)` with no audit write. Use shared `apply_edit`.
  - Postgres `board_revision`: `SELECT revision FROM boards WHERE id=$1` — `None` if absent.
  - SQLite: `commit_edit` returns `Err(StorageError::Unsupported("distributed edits require PostgreSQL".into()))`; `board_revision` queries SQLite revision (works for tests). Local edit path (`save_board_with_audit` in `LocalBoardHub`) unchanged.
  - `delete_board` Postgres remains `DELETE ... WHERE id=$1 AND owner_id=$2` (DELETE takes same row lock; no separate edit lock required). Add/verify transactional serialization test when Postgres test env configured.
- Tests:
  - `edits.rs` unit tests moved/adapted from existing `ws.rs` `apply_edit` tests (upsert/delete/reorder/group/set_order/batch).
  - Postgres env-gated test: two concurrent `commit_edit` calls on one board produce revisions 1 and 2 and both elements present; `board_revision` reflects 2; `commit_edit` missing board returns None; delete while edit lock held waits/completes in defined order (or verify delete then edit returns None).
  - SQLite unit test: `commit_edit` returns Unsupported; `board_revision` returns current revision/None.

- [ ] **Step 1: Write failing storage/edit tests** in the files above (Postgres tests follow existing `MORI_TEST_POSTGRES_URL` pattern; missing URL returns early). Run `cd server && cargo test` — expected FAIL for new APIs.
- [ ] **Step 2: Implement `edits.rs`, move `apply_edit` from `ws.rs`, extend `StorageError`/`Storage`/Postgres/SQLite.** Run `cd server && cargo test` — expected PASS (env-gated Postgres tests skip unless URL set; run them with `MORI_TEST_POSTGRES_URL` when available).
- [ ] **Step 3: Commit**: `git add server/src/edits.rs server/src/lib.rs server/src/storage.rs server/src/pg_storage.rs server/src/ws.rs && git commit -m "feat(server): add transactional distributed edit storage"`

---

### Task 2: `BoardHub` abstraction and `LocalBoardHub`

**Files:**
- Create: `server/src/hub.rs`
- Modify: `server/src/lib.rs`, `server/src/rooms.rs`, `server/src/ws.rs`, `server/src/app.rs`, `server/src/main.rs`
- Test: `server/src/hub.rs` unit tests + existing `cargo test`/e2e suites

**Interfaces:**
- Produces in `hub.rs`:
  - `pub enum CloseReason { BoardDeleted, Reconnect }`
  - `pub struct JoinedBoard { pub board: Board, pub frames: tokio::sync::broadcast::Receiver<Vec<u8>>, pub close: tokio::sync::watch::Receiver<Option<CloseReason>> }`
  - `#[async_trait] pub trait BoardHub: Send + Sync {`
    - `async fn join(&self, board_id: Uuid, user_id: Uuid, participant: Participant) -> Result<Option<JoinedBoard>, HubError>;`
    - `async fn edit(&self, board_id: Uuid, edit: Edit, actor: EditActor) -> Result<(), HubError>;`
    - `async fn cursor(&self, board_id: Uuid, cursor: CursorPresence) -> Result<(), HubError>;`
    - `async fn heartbeat(&self, board_id: Uuid, connection_id: Uuid) -> Result<(), HubError>;`
    - `async fn leave(&self, board_id: Uuid, connection_id: Uuid);`
    - `async fn delete_board(&self, board_id: Uuid, owner_id: Uuid) -> Result<bool, HubError>;`
    - `async fn health(&self) -> Result<(), HubError>;`
  - `pub struct HubError` wrapping storage/unavailable/protocol errors with Display; helper constructors.
- `LocalBoardHub { storage: Arc<dyn Storage>, rooms: Rooms }`:
  - `join`: `storage.get_board(board_id,user_id)` -> None; `rooms.get_or_create(stored)`; subscribe `frames` + `close`; add participant (roster broadcast); return snapshot + receivers. (WELCOME uses returned board; presence queued on frames after WELCOME.)
  - `edit`: same local room mutex path as current `ws.rs` edit handling (`apply_edit`, audit, `save_board_with_audit`, revision++, broadcast APPLY).
  - `cursor`: local room tx send; `heartbeat`: Ok; `leave`: room.remove_participant; `delete_board`: lock room state, `storage.delete_board`, drop lock, close room `BoardDeleted`; return bool. `health`: Ok.
- `Rooms`/`BoardRoom.closed` becomes `watch::Sender<Option<CloseReason>>`; `Rooms::close(board_id, reason)`; existing tests updated.
- `ws.rs`: replace direct `Rooms`/`storage` edit/delete/presence with `state.hub` calls; `handle_socket` uses `hub.join` and sends WELCOME from `joined.board`; close watch maps `BoardDeleted` -> close frame reason `board deleted`, `Reconnect` -> normal Close(None); heartbeat tick calls `hub.heartbeat`; on exit `hub.leave`. `AppState` holds `pub hub: Arc<dyn BoardHub>`; `main.rs` builds `LocalBoardHub`. `app::delete_board` calls `state.hub.delete_board(...)` instead of local lock+storage+close.
- Tests: existing local behavior unchanged; add hub unit test that close reason is carried; run `cd server && cargo test`, then root `make verify` once before commit.

- [ ] **Step 1: Add hub module + local adapter refactor tests/compile changes; run `cargo test` (existing tests should fail only where Rooms API changed until updated).**
- [ ] **Step 2: Implement LocalBoardHub/Rooms close reason/ws/app/main rewiring; run `make verify` — expected PASS (no behavior change).**
- [ ] **Step 3: Commit**: `git add server/src/hub.rs server/src/lib.rs server/src/rooms.rs server/src/ws.rs server/src/app.rs server/src/main.rs && git commit -m "refactor(server): route board sessions through BoardHub"`

---

### Task 3: Fanout event envelope, sequence tracking, and presence helpers

**Files:**
- Create: `server/src/fanout.rs`
- Modify: `server/src/lib.rs` (and `server/src/rooms.rs` roster helper reuse if desired)
- Test: `server/src/fanout.rs` unit tests

**Interfaces:**
- Produces:
  - `pub fn board_channel(board_id: Uuid) -> String` → `mori:board:{uuid}`
  - `pub fn presence_key(board_id: Uuid) -> String` → `mori:presence:{uuid}`
  - `#[derive(Debug, Clone, Serialize, Deserialize)] #[serde(tag = "type", rename_all = "snake_case")] pub enum FanoutEvent { Apply { apply: Apply }, Presence { presence: Presence }, Cursor { cursor: CursorPresence }, BoardDeleted }`
  - `pub struct SequenceTracker { ... }` with:
    - `pub fn new(last_seq: i64) -> Self`
    - `pub fn last_seq(&self) -> i64`
    - `pub fn accept(&mut self, seq: i64, frame: Vec<u8>) -> Vec<Vec<u8>>` (duplicates `<= last` dropped; contiguous delivers and drains; ahead buffers; cap buffer e.g. 256 entries)
    - `pub fn has_gap(&self) -> bool`, `pub fn gap_since(&self) -> Option<std::time::Instant>`, `pub fn gap_expired(&self, now: std::time::Instant, timeout: std::time::Duration) -> bool` (also true when buffer cap exceeded)
    - `pub fn rebase(&mut self, seq: i64)` (clear pending, set last)
  - `pub struct PresenceEntry { pub participant: Participant, pub expires_at_ms: i64 }` with serde encode/decode helpers, and `pub fn sorted_roster(entries: impl Iterator<Item = Participant>) -> Presence` reusing exact sort (display_name lowercase then connection_id); participant JSON stored in Redis hash fields keyed connection id.
- Tests: serde roundtrip of all FanoutEvent variants; SequenceTracker duplicate/out-of-order/contiguous/gap timeout/cap/rebase; roster sorting matches existing behavior; channel/key formatting.

- [ ] **Step 1: Write failing unit tests for envelope/sequence/presence helpers; run `cargo test fanout` — expected FAIL (module missing).**
- [ ] **Step 2: Implement `fanout.rs`; move/adapt roster sorting helper if needed; run `cargo test fanout` — expected PASS.**
- [ ] **Step 3: Commit**: `git add server/src/fanout.rs server/src/lib.rs [rooms.rs if changed] && git commit -m "feat(server): add fanout event and sequence helpers"`

---

### Task 4: Redis/Valkey hub implementation (fanout, ordering, presence, fail-closed, reconciliation)

**Files:**
- Create: `server/src/redis_hub.rs`
- Modify: `server/Cargo.toml` (add `redis = { version = "1", features = ["tokio-comp", "connection-manager", "tokio-rustls-comp"] }`; verify build resolves)
- Modify: `server/src/lib.rs`
- Test: `server/src/redis_hub.rs` unit tests + env-gated Redis integration tests (e.g. `MORI_TEST_REDIS_URL` optional) + `cargo test`

**Interfaces:**
- Config:
  - `pub struct RedisHubConfig { pub url: String, pub presence_ttl: Duration, pub reconcile_interval: Duration, pub gap_timeout: Duration, pub command_timeout: Duration, pub presence_tick: Duration }` with defaults: TTL 75s, reconcile 30s, gap timeout 2s, command timeout 2s, presence tick 15s.
  - `RedisBoardHub::connect(storage: Arc<dyn Storage>, config: RedisHubConfig) -> Result<Arc<Self>, HubError>`: connect command `ConnectionManager` + dedicated pub/sub connection, verify PING and subscription setup; error if unavailable.
  - `impl BoardHub for RedisBoardHub` per Task 2 trait.
- Behaviour:
  - **Join:** verify access via storage `get_board(board_id,user_id)` (None -> None); ensure per-board local room exists: subscribe to `board_channel` on the pub/sub connection first, load snapshot from storage after subscribe, set tracker `last_seq = revision`, buffer during load and discard `<= revision`; return WELCOME snapshot + local `frames` receiver + `close` receiver. If room already exists, load fresh storage snapshot for WELCOME; if its revision > room's `last_seq`, close existing local room sockets (`Reconnect`) and rebase tracker to the snapshot revision so clients resync instead of skipping. Record local participant in Redis presence hash (entry with `expires_at_ms = now+ttl`) atomically (Lua script or MULTI/EXEC command sequence) and publish `FanoutEvent::Presence { presence: sorted_roster(non-expired) }`; increment local room connection count. Hub must reject join while unhealthy (`HubError::Unavailable`).
  - **Edit:** if unhealthy -> error; call `storage.commit_edit(board_id, &edit, &actor)`; None -> error (board gone/not found); construct `Apply { seq: revision as u64, edit, origin }`, encode `FanoutEvent::Apply`, publish to board channel; if publish fails mark unhealthy/fail-closed and return error (do not broadcast locally). Never apply/edit local authoritative state. (Local delivery comes from the subscribed Redis event.)
  - **Redis event loop:** dedicated task reads pub/sub messages, parses `FanoutEvent`; for `Apply`: frame `Frame::json(msg::APPLY, &apply).encode()`, feed room's `SequenceTracker.accept(seq, frame)`; deliver returned frames to room local broadcast; if `gap_expired` -> close local room sockets `Reconnect`, clean room/presence; `Presence`/`Cursor` -> encode protocol frames (`PRESENCE`, `CURSOR`) and broadcast to local room subscribers; `BoardDeleted` -> close local room `BoardDeleted`, remove Redis presence key, drop room. Periodic room tick (presence_tick): refresh local participants' expiry, prune expired entries, recompute/publish roster if changed; reconciliation tick (reconcile_interval): for each active room call `storage.board_revision`: `None` -> close `BoardDeleted`/cleanup; `Some(rev) > last_seq` -> close `Reconnect`/cleanup; storage errors log/retry; `rev < last_seq` log/error/resync close.
  - **Cursor:** encode `FanoutEvent::Cursor` and publish; publish failure fail-closed; no local mutation.
  - **Heartbeat:** refresh local participant presence expiry in Redis (if missing/rejoined re-add) and publish roster if changed; failure fail-closed. `leave`: remove participant from Redis, update/recompute roster + publish if changed, decrement room connection count; when count zero unsubscribe/drop room (best-effort errors logged; TTL cleans up). `delete_board`: call storage.delete_board (row lock serializes with edits); if deleted publish `BoardDeleted` (best effort; local close immediately) and close/cleanup local room; if publish fails fail-closed.
  - **Health/fail-closed:** shared health state/notify. Any command error/timeout, PING failure, subscriber read/connection error, or post-commit publish failure triggers `fail_closed`: mark unhealthy, close every local room with `Reconnect`, clear rooms; publish/subscriber tasks reconnect in background. `health()` checks unhealthy flag false and successful Redis PING + subscriber connected (timeout-bounded); `/readyz` uses it. Do not fall back to local rooms. On recovery, health true; new joins resubscribe/load snapshot.
  - **Presence storage:** Redis hash `presence_key(board_id)` field connection_id -> JSON `PresenceEntry`; atomic script prunes expired fields, updates/removes one entry, and returns live roster list (or equivalent commands with retry/transaction); always publish resulting roster on change. Leave/delete clean entries; expiry covers pod crash.
  - Logging with structured fields (board_id, connection_id, seq, error), redact Redis URL passwords.
- Tests: pure unit tests for helpers/health state; Redis integration tests when `MORI_TEST_REDIS_URL` set (e.g. publish/sequence via fake/real; presence add/expire/remove roster; fail-closed state) or exercise via Task 6 script; `cargo test` default must remain dependency-free. Add `redis` feature compile/clippy clean.

- [ ] **Step 1: Add dependency and write unit tests for config defaults/health/sequence integration seams; run `cargo test` — expected FAIL until module exists.**
- [ ] **Step 2: Implement `RedisBoardHub` + pub/sub loop + presence + reconciliation/fail-closed; run `cargo test`, `cargo clippy --all-targets -- -D warnings`; run env-gated Redis checks if URL provided.**
- [ ] **Step 3: Commit**: `git add server/Cargo.toml server/Cargo.lock server/src/redis_hub.rs server/src/lib.rs && git commit -m "feat(server): add Redis/Valkey distributed board hub"`

---

### Task 5: Mode selection, readiness/drain, and distributed WS/delete wiring

**Files:**
- Modify: `server/src/main.rs`, `server/src/app.rs`, `server/src/ws.rs`, `server/src/hub.rs` (config/description)
- Test: unit tests for config/readiness/drain helpers + existing `cargo test`/e2e

**Interfaces:**
- `AppState` adds `pub draining: Arc<AtomicBool>` (or equivalent) and uses `hub: Arc<dyn BoardHub>`.
- Config in `main.rs`:
  - `MORI_REDIS_URL` optional: unset -> `LocalBoardHub::new(storage.clone())`; set -> require Postgres URL (`is_postgres`) else startup error; parse `MORI_RECONCILE_SECS` default 30, `MORI_DRAIN_DELAY_SECS` default 5, `MORI_REDIS_PRESENCE_TTL_SECS` default 75, `MORI_REDIS_GAP_TIMEOUT_MS` default 2000, `MORI_REDIS_COMMAND_TIMEOUT_MS` default 2000; connect `RedisBoardHub` (timeout) and fail startup if connection/PING/subscriber fails; log mode with redacted Redis URL.
  - `MORI_DRAIN_DELAY_SECS` parse for local mode too.
- Readiness `/readyz`: 503 if draining; else `storage.health().await` and `state.hub.health().await` both OK; log failure. `/healthz` unchanged.
- `ws_handler`: return 503 if draining or `hub.health()` fails; otherwise upgrade. `handle_socket` joins via hub and handles hub unavailable/None; WELCOME uses joined board; heartbeat calls hub.heartbeat; exit calls hub.leave; close reason maps as Task 2.
- `delete_board` REST uses `state.hub.delete_board`; local behavior preserved.
- Drain flow: `shutdown_signal` receives SIGINT/SIGTERM -> set `state.draining=true` immediately (readiness 503, new WS rejected), wait `MORI_DRAIN_DELAY_SECS` (while server still serves existing connections/health), then send `shutdown` watch and return so axum stops accepting and closes existing sockets gracefully; ensure connections call hub.leave/presence cleanup before exit. Existing local mode also benefits; no behavior change when delay default? default 5s changes shutdown timing; document; allow `0` for tests.
- Tests: config parsing/validation unit tests (Redis+SQLite error, defaults, redaction), readiness state failure tests (fake hub/health), drain helper test; run `make verify` (must pass with no Redis, all existing tests).

- [ ] **Step 1: Add failing config/readiness/drain unit tests in `main.rs`/`app.rs` helpers; run `cargo test` — expected FAIL.**
- [ ] **Step 2: Implement mode selection, readiness/drain, hub wiring, ws rejection/health; run `make verify` — expected PASS (local mode, no Redis).**
- [ ] **Step 3: Commit**: `git add server/src/main.rs server/src/app.rs server/src/ws.rs server/src/hub.rs && git commit -m "feat(server): add optional distributed mode, readiness, and drain"`

---

### Task 6: Multi-replica integration script, CI/Make, Compose example

**Files:**
- Create: `scripts/fanout-e2e.mjs` (or Rust integration harness under `server/tests/` if cleaner; document env requirements)
- Modify: `Makefile`, `scripts/*` tests if needed, `docker-compose.yml` and/or new `docker-compose.fanout.yml`, `.github/workflows/ci.yml`, `docs/deployment/ci-cd.md`
- Test: the script itself + `make verify`

**Interfaces/behaviour:**
- `make fanout-e2e` runs the script against `MORI_TEST_POSTGRES_URL` and `MORI_TEST_REDIS_URL` (or documented env names). Script:
  - migrates/runs two `mori-server` processes on distinct local ports sharing the same Postgres DB and Redis/Valkey, dev auth, built client/static dir;
  - drives raw WebSocket clients (like `scripts/mcp-e2e.mjs`) connected to two different pods for the same board: verifies edits propagate both ways in revision order, concurrent edits from both pods serialize without loss, presence roster sees participants across pods, cursor reaches other pod, board-scoped/agent edits still attributed/limited, board delete closes sockets on both pods (reason `board deleted`);
  - simulates Redis command/subscriber outage (e.g. stop/restart test Redis container if script controls it, or use invalid/reconnect test) and checks `/readyz` 503, socket close/reconnect/fail-closed and recovery; verifies reconciliation catches a committed edit with lost publish if feasible via direct DB/Redis fault injection;
  - verifies SIGTERM drain: pod becomes unready/rejects new WS during `MORI_DRAIN_DELAY_SECS`, existing sockets close/reconnect to other pod, edits remain intact.
  - cleans up processes/temp DB data; exits nonzero on failures with clear output.
- Compose: keep default single-instance no Redis; add optional Valkey/Redis service (profile or override file) plus documented two-replica example or env vars for local fanout testing. Update `docs/deployment/docker-compose.md`.
- CI: add Postgres + Redis/Valkey service containers (or a job with them) and a step running `make fanout-e2e`; keep `make verify` dependency-free. Document target/env in `docs/deployment/ci-cd.md`/`README`.
- Run script locally when services available (report exact env/output), and `make verify` expected PASS.

- [ ] **Step 1: Write the integration script assertions and wire Makefile/Compose/CI (red before server distributed mode if run early; after Task 5 expect green).**
- [ ] **Step 2: Run `make fanout-e2e` with Postgres+Redis/Valkey and `make verify`; fix harness/server issues if found; commit.**
- [ ] **Step 3: Commit**: `git add scripts/fanout-e2e.mjs Makefile docker-compose*.yml .github/workflows/ci.yml docs/deployment/ci-cd.md && git commit -m "test: add multi-replica Redis fanout e2e"`

---

### Task 7: Documentation, ADR acceptance, and backlog update

**Files:**
- Modify: `docs/decisions/adr-0014-redis-fanout.md` (Status: Accepted; implementation notes if needed)
- Modify: `docs/deployment/openshift.md`, `docs/deployment/environments.md`, `docs/deployment/docker-compose.md`, `docs/deployment/ci-cd.md`
- Modify: `docs/architecture/overview.md`, `docs/architecture/protocol.md`, `docs/architecture/data-layer.md` (single-writer/fanout statements)
- Modify: `README.md`, `CHANGELOG.md`, `BACKLOG.md` (remove Redis fanout entry; keep other backlog items)
- Test: `make verify` + documentation consistency grep/checks

**Content:**
- Operations: `MORI_REDIS_URL`/Valkey + TLS/auth, optional single-instance no-Redis mode, fail-closed + reconciliation semantics, readiness/drain env vars (`MORI_DRAIN_DELAY_SECS`, `MORI_RECONCILE_SECS`, etc.), replicas/RollingUpdate `maxUnavailable:0`/`maxSurge:1`, PodDisruptionBudget, probes/timeouts, no sticky requirement, migration/rollout notes.
- Architecture: optional fanout mode, Postgres ordering/row lock, Redis ephemeral presence/cursors/control, periodic reconciliation, board delete serialization; keep protocol/board format unchanged.
- README config table/highlights; CHANGELOG `[Unreleased]` Added/Changed; BACKLOG removes Redis item and notes ADR-0014; ADR status Accepted.
- Sweep docs for now-stale claims (`single replica`, `sticky sessions`, `per-board in-memory only`) in modified docs. Run `grep`/review and `make verify`; commit docs.

- [ ] **Step 1: Update all listed docs/backlog/ADR status.**
- [ ] **Step 2: Run `make verify` (and `make fanout-e2e` if services available); commit**: `git add docs README.md CHANGELOG.md BACKLOG.md && git commit -m "docs: document optional Redis fanout for multi-replica deployments"`
