# Optional Redis/Valkey Fanout for Multi-Replica Deployments — Design

- **Date:** 2026-12-30
- **Status:** Proposed (awaiting approval)

## Intent

Make Mori safe to run as multiple Kubernetes replicas with rolling updates while
keeping the current zero-broker single-instance mode available. The motivating
upgrade is operational: more availability, no single pod failure taking every
session down, and updates that interrupt only the connections on the draining
pod (which reconnect to healthy replicas) rather than all sessions at once.

## Goals

- Optional distributed mode via `MORI_REDIS_URL` (Redis or Valkey; `redis://`
  and `rediss://` supported).
- Any pod can serve any board; no sticky sessions required.
- Per-board edits are serialized across pods with monotonic revisions and
  delivered to local WebSocket clients in sequence order.
- Global per-board presence roster and live cursors across pods, with expiry
  and pruning for crashed pods.
- Board deletion closes sockets on every pod.
- Fail-closed Redis/Valkey outage behaviour: readiness fails, no silent
  divergence or accidental local fallback when distributed mode is configured.
- Graceful drain path suitable for Kubernetes rolling updates.
- Single-instance mode without `MORI_REDIS_URL` remains unchanged (SQLite or
  PostgreSQL, in-memory rooms, no broker).
- No wire-protocol or board-format change.

## Non-goals

- CRDT/offline convergence or changing last-writer-wins per element.
- Redis-backed persistence or replacing PostgreSQL snapshots/audit.
- Per-board owner leases or forwarding client edits through a leader pod.
- Sticky-session ingress tricks as the multi-replica solution.
- Multi-region active/active or cross-cluster replication.
- Prometheus metrics/dashboard work beyond structured logs and health checks.
- Making SQLite multi-replica capable.

## Approaches

1. **PostgreSQL-serialized edits + Redis/Valkey pub/sub (chosen).** Replicas
   accept any board; Postgres row locking orders edits, snapshot and audit are
   written in the same transaction, and Redis/Valkey fans out committed APPLY,
   presence, cursor, and control events. Ephemeral Redis data with TTLs.
2. **Redis board-owner leases** — one pod owns a board in memory and others
   proxy edits/cursors to it. Preserves fast memory state but adds forwarding
   protocols, lease renewal/fencing, failover replay, and split-brain risk.
3. **Sticky sessions only** — cookie affinity does not ensure all clients of
   one board share a pod, so multi-user boards still split; not sufficient.

## Design details

### Configuration and modes

- `MORI_REDIS_URL` unset: **local mode**. Current `Rooms`, in-process broadcast,
  in-memory presence, and existing `Storage` edit path stay behaviorally
  unchanged. SQLite and PostgreSQL both work.
- `MORI_REDIS_URL` set: **distributed mode**. Startup requires a valid Redis
  connection (`PING`) and PostgreSQL; refuse to start if the database URL is
  SQLite or Redis cannot be reached after a short timeout (configuration error,
  like OIDC discovery/DB startup). Log the URL with credentials redacted.
- Support `redis://` and `rediss://` (TLS); Redis and Valkey are compatible via
  the Redis protocol. Use an async Redis client with connection management and
  a small connect/command timeout so health checks do not hang.
- Describe the mode in startup logs and docs; no per-request mode switch.

### Distributed edit ordering and publication

- Add a storage operation for distributed mode that performs one board edit
  under a PostgreSQL row lock (`SELECT ... FOR UPDATE` on the board row), loads
  the authoritative snapshot and revision, applies the edit (reuse the domain
  `apply_edit` logic), updates `boards` snapshot/revision/updated_at, inserts
  the `board_edits` audit row with the new seq, and commits atomically. It
  returns the committed board, seq, and APPLY payload metadata (edit + origin).
- The server builds the `APPLY { seq, edit, origin }` frame from the committed
  result and publishes it to the per-board Redis/Valkey channel
  `mori:board:{board_id}`. Only server-generated events are published.
- **Ordering:** clients must see APPLY frames in seq order. Each pod keeps a
  per-board local delivery state (last delivered seq + small out-of-order
  buffer). A Redis event with `seq <= last` is ignored; `seq == last + 1` is
  delivered and drains contiguous buffered events; `seq > last + 1` is buffered
  briefly. If a gap does not resolve (e.g. a publisher crashed after commit
  before publishing), the pod resolves it by closing local board connections so
  clients reconnect and receive a fresh `WELCOME` snapshot (safe resync); it
  never invents or drops a frame silently. Duplicate delivery from Redis or
  reconnects is therefore safe.
- An editing pod uses the same Redis event path to deliver APPLY frames to its
  own local sockets; its optimistic sender client ignores its own echo as today.
- **Subscribing to a board:** for the first local connection to a board on a
  pod, subscribe to `mori:board:{id}` first, then load the board snapshot from
  Postgres; buffer events arriving during the load, set `last_seq` to the
  loaded revision, drop queued events `<= last_seq`, and require contiguous
  delivery from `last_seq + 1`. WELCOME for every new connection is loaded from
  Postgres (the existing handle-socket read), not trusted from a possibly stale
  mirror; if the snapshot revision exceeds the room's `last_seq`, the room
  closes/rebases existing local connections so stale clients resync rather than
  skipping an edit.
- **Periodic reconciliation (lost events):** a per-active-board timer
  (configurable, default ~30s) compares the room's `last_seq` with the
  authoritative Postgres revision for that board. This catches a committed edit
  whose publisher crashed/lost Redis before publishing and no later edit
  revealed a seq gap, plus a missed subscription event with no command error. If
  the DB revision is greater than `last_seq`, close local sockets for that board
  (reconnectable normal close) so clients resync via WELCOME. If the board row
  is gone, close with `board deleted` and drop the room. Storage errors during
  reconciliation are logged/retried (and fail readiness through the storage
  health path), never treated as deletion.
- Cursors are ephemeral: enrich with identity as today and publish
  `CURSOR` events on the board channel; every pod forwards them to local sockets
  (clients ignore their own `connectionId`). No persistence/sequence.
- Board deletion: after the REST delete succeeds, publish a `board_deleted`
  control event for the board; every pod closes local sockets on that board
  with the existing `board deleted` close reason and removes its local board
  room/subscription. Local delete also triggers this immediately. In
  distributed mode, delete and edit transactions both serialize through the
  same board row lock: if an edit commits first the delete runs after it; if
  the delete wins, the edit finds no board row and fails without writing. A
  lost `board_deleted` publish is caught by periodic reconciliation (missing
  board row closes sockets with the deletion reason), so deletion is not
  assumed to be delivered exactly once.
- Internal Redis envelope is JSON with a type (`apply`, `presence`, `cursor`,
  `board_deleted`) and the payload; it carries the existing protocol frame
  payloads rather than introducing a new client wire format.

### Presence across pods

- Presence is per connection and shared in Redis/Valkey. Store each participant
  with an expiry (e.g. 75s, aligned with the WebSocket idle timeout) and refresh
  it on connect and heartbeat/PONG (heartbeat 30s). Remove on graceful
  disconnect. A pod crash leaves entries only until expiry/pruning.
- Build the roster from live entries (atomically prune expired entries where
  practical; a periodic tick also reaps/refreshes local entries and broadcasts a
  roster if it changed). Sort/format the roster exactly as today
  (case-insensitive display name, then connection id).
- On join, leave, or expiry-change, publish `PRESENCE` to the board channel;
  each pod forwards it to its local sockets so every client sees the same
  roster regardless of pod. Local connection closure and board deletion clean up
  entries.
- Authorization: a pod only subscribes to board channels for boards where it
  has authenticated local connections, and only relays server-generated
  events. Board membership/scope checks at upgrade/HTTP remain the authority.

### Failure handling and health

- Readiness `/readyz`: existing storage `health()` plus `PING` to Redis/Valkey
  when configured; 503 if either fails. `/healthz` stays process liveness.
- Startup in distributed mode fails fast if Redis/Valkey cannot be reached or
  the database is SQLite.
- Runtime Redis/Valkey failure: fail closed. **Unhealthy means either the
  command connection fails/times out or the pub/sub subscriber connection is
  lost/errors** — a healthy PING alone is not enough. On any such loss: mark
  not-ready, reject new `/ws` upgrades, stop applying edits/publishing (never
  fall back to local-only), and close local WebSockets with a normal
  reconnectable close so clients reconnect to healthy pods/resync. A transient
  blip may close this pod's sockets (clients reconnect); other pods are
  unaffected by this pod's connection loss. Background reconnect restores the
  command/subscriber health; new subscriptions/reconnects resync via snapshot
  and a fresh WELCOME.
- If a Postgres edit commit succeeds but the subsequent Redis publish fails,
  the pod is unhealthy/fail-closed as above and closes the editing connection
  (no APPLY echo is invented); the committed edit is recovered on reconnect via
  WELCOME snapshot and, on other pods, via seq gaps/reconciliation. Do not
  silently continue serving local clients without fanout.
- Do not allow an automatic fallback to local in-process fanout in distributed
  mode: that would silently split a board across pods.

### Rolling updates and drain

- On SIGTERM, mark the process draining so `/readyz` returns 503 and reject new
  `/ws` upgrades; wait a configurable short drain period (e.g.
  `MORI_DRAIN_DELAY_SECS`, default ~5s) for Kubernetes endpoint removal, then
  signal existing sockets to close, remove local presence, release resources,
  and complete graceful shutdown. In-flight frame handling completes before its
  connection closes; clients reconnect with exponential backoff to another pod,
  get `WELCOME` snapshot, and replay outbox edits.
- Document Kubernetes Deployment settings: multiple replicas, RollingUpdate
  `maxUnavailable: 0`/`maxSurge: 1`, readiness `/readyz`, liveness `/healthz`,
  termination grace period above the drain delay, PodDisruptionBudget, and the
  existing WebSocket/Ingress timeouts. No sticky-session requirement.
- Compose: keep default single-instance no-Redis. Add an optional
  Redis/Valkey service/profile (or documented override) for local two-replica
  testing; document `MORI_REDIS_URL`.

### Code boundaries

- Introduce an explicit fanout/backend abstraction so `ws.rs`/handlers choose
  local vs distributed behavior cleanly without `if redis` scattered through
  every branch. Suggested pieces:
  - config/mode in `main.rs`/`AppState` (optional Redis client/coordinator);
  - storage method(s) for row-locked distributed edit commit (SQLite remains
    local-only; Postgres implements the transactional edit);
  - distributed coordinator module (e.g. `server/src/fanout.rs` or
    `redis_fanout.rs`) owning Redis connect/publish/subscribe, per-board
    delivery/seq tracking, presence, and control events;
  - presence/roster helper reusable by local and distributed modes;
  - readiness/drain state in `AppState`/shutdown handling.
- Keep `apply_edit` domain logic shared; do not fork edit semantics between
  modes. Existing local `Rooms` path remains for local mode/tests.

### Tests and verification

- Existing Rust/MCP/Playwright suites must pass unchanged in local mode (no
  Redis required).
- Unit tests for event envelope/seq buffer ordering (duplicate, out-of-order,
  gap), presence TTL/roster formatting, config validation/redaction.
- Distributed integration test script (e.g. `scripts/fanout-e2e.mjs` or Rust
  integration test gated on env/Compose) that starts PostgreSQL + Redis/Valkey
  and two server pods, then verifies:
  - clients on different pods share edits in revision order and both receive
    APPLY frames; concurrent edits serialize without lost updates;
  - presence roster/cursors are visible across pods and disappear on
    disconnect/expiry;
  - board delete closes sockets on both pods;
  - Redis outage (command or subscriber loss) flips readiness to 503/closed
    behavior and recovers cleanly;
  - a committed edit whose publish is lost is detected by periodic
    reconciliation and clients resync; a concurrent delete/edit order is safe;
  - one pod's drain/reconnect leaves sessions on another pod working and
    clients resync cleanly.
- Provide a way to run the distributed check locally (Compose profile/script);
  note in CI docs how it runs without slowing the core `make verify` contract
  if external services are unavailable.

### Documentation

- Implement ADR-0014 (mark Accepted) and update:
  - `docs/deployment/openshift.md`: replicas/rolling update/PodDisruptionBudget,
    Redis/Valkey config, readiness/drain, no sticky requirement;
  - `docs/deployment/docker-compose.md` and Compose profile for optional Redis;
  - `docs/deployment/environments.md` config table;
  - `docs/architecture/overview.md`, `protocol.md`/`data-layer.md` where
    single-writer/fanout statements change;
  - `README.md` env var/configuration and `CHANGELOG.md` `[Unreleased]`;
  - remove Redis fanout from `BACKLOG.md` when shipped (and note the ADR).

## Calls made during builder review

- Committed-but-unpublished edits (and deleted boards) are bounded by a
  periodic per-active-board Postgres revision/existence reconciliation default
  ~30s; mismatches close local sockets for reconnect/resync rather than
  skipping or reconstructing missing edits.
- Both edit and delete transactions serialize on the board row; deletion is
  not assumed to be delivered exactly once.
- Distributed health requires both the Redis command connection and pub/sub
  subscriber to be healthy; either loss or a post-commit publish failure is
  fail-closed (pod unready, local sockets closed, no local fallback). A
  transient pod-local outage may reconnect this pod's clients; other pods keep
  serving.

## What is left to the builder

Exact module/function boundaries, Redis crate/features, Lua vs command
sequences for presence, per-board room cache details, test harness mechanics,
and Kubernetes manifest examples are pinned in the implementation plan.
