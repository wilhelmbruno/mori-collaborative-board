# Distributed Mode: Redis/Valkey Fanout

This document explains how Mori's optional multi-replica mode works end to end:
PostgreSQL ordering, Redis/Valkey fanout, the Rust hub, and the WebSocket
clients. It describes the implemented behavior; for deployment guidance see
[`../deployment/openshift.md`](../deployment/openshift.md), and for the decision
record see [`../decisions/adr-0014-redis-fanout.md`](../decisions/adr-0014-redis-fanout.md).

## Two modes

| Mode | Configuration | Hub | Requirements |
|---|---|---|---|
| Local (default) | `MORI_REDIS_URL` unset | `LocalBoardHub` (in-process rooms) | SQLite or PostgreSQL; single replica |
| Distributed | `MORI_REDIS_URL` set (`redis://` or `rediss://`) | `RedisBoardHub` | PostgreSQL plus reachable Redis/Valkey |

Both modes implement the same [`BoardHub`](../../server/src/hub.rs) trait and
serve the same WebSocket wire protocol and board format. Distributed mode does
not add a client-visible message type or a database migration; it changes how
the server orders, persists, and propagates events between pods.

Distributed mode is fail-closed. If either the Redis command connection or a
board's pub/sub subscriber is lost, the pod reports not-ready, rejects new
WebSocket upgrades, stops serving edits/cursors, and closes existing local
sockets for reconnect/resync. It never falls back to local-only fanout.

## Component map

```mermaid
flowchart TB
    subgraph Clients["Clients (browser tabs or MCP adapter)"]
        C1["Client A"]
        C2["Client B"]
    end

    subgraph PodA["Rust pod A — mori-server"]
        WSA["ws::handle_socket<br/>connection loop"]
        HA["RedisBoardHub"]
        RA["DistributedRoom A<br/>mirror Board + SequenceTracker<br/>local broadcast + close watch"]
        SA["PostgresStorage"]
        WSA -->|"join / edit / cursor / heartbeat"| HA
        HA --> RA
        RA -->|"APPLY / PRESENCE / CURSOR frames"| WSA
        HA --> SA
    end

    subgraph PodB["Rust pod B — mori-server"]
        WSB["ws::handle_socket<br/>connection loop"]
        HB["RedisBoardHub"]
        RB["DistributedRoom B<br/>mirror Board + SequenceTracker<br/>local broadcast + close watch"]
        SB["PostgresStorage"]
        WSB -->|"join / edit / cursor / heartbeat"| HB
        HB --> RB
        RB -->|"APPLY / PRESENCE / CURSOR frames"| WSB
        HB --> SB
    end

    PG[("PostgreSQL<br/>boards.snapshot / revision<br/>board_edits audit")]
    RD[("Redis / Valkey<br/>channel: mori:board:{board_id}<br/>hash: mori:presence:{board_id}")]

    C1 <-->|"WebSocket frames"| WSA
    C2 <-->|"WebSocket frames"| WSB
    SA -->|"commit_edit (row lock)<br/>get_board / board_revision"| PG
    SB --> PG
    HA <-->|"PUBLISH / SUBSCRIBE<br/>EVAL presence"| RD
    HB <--> RD
```

## PostgreSQL is the ordering authority

PostgreSQL owns the durable board snapshot, its monotonically increasing
revision, and the attributed edit audit. Every distributed edit runs in one
`PostgresStorage::commit_edit` transaction:

1. `BEGIN`.
2. `SELECT id, title, snapshot, revision, created_at, updated_at FROM boards
   WHERE id = $1 FOR UPDATE` — the row lock serializes concurrent edits to the
   same board across all pods, while edits to different boards proceed in
   parallel.
3. Decode the snapshot, apply the domain `apply_edit` logic, and compute
   `revision + 1`.
4. `UPDATE boards` with the new snapshot, revision, and `updated_at`.
5. Insert the `board_edits` audit row with the same `seq = revision`, the acting
   user, optional API token, origin (`user`/`agent`), operation, and payload.
6. `COMMIT` and return the committed revision (and board).

Because the snapshot update and audit row are in the same transaction as the
row lock, a committed edit always has a complete snapshot and audit record, and
its revision is the sequence number published to Redis.

Board deletion uses the same serialization point: `DELETE FROM boards` acquires
the board row lock. If an edit holds the lock first, the edit commits and the
delete then runs (and cascades the audit rows); if the delete wins, the edit's
`SELECT ... FOR UPDATE` finds no row and returns `None` without writing.

`board_revision(board_id)` reads just the current revision (or `None` if the row
is gone) for the periodic reconciliation loop. `get_board` still performs the
owner/collaborator access check and loads the authoritative snapshot for every
`WELCOME`; a pod's in-memory mirror is never used as the join snapshot.

## Redis/Valkey data model

Redis/Valkey carries only ephemeral, server-generated data:

| Key/channel | Type | Contents | Lifecycle |
|---|---|---|---|
| `mori:board:{board_id}` | pub/sub channel | JSON `FanoutEvent` envelopes: `apply`, `presence`, `cursor`, `board_deleted` | Fire-and-forget; not persisted |
| `mori:presence:{board_id}` | hash | Field `connection_id` → JSON `PresenceEntry { participant, expires_at_ms }` | Expiry timestamp is enforced by the Lua script and periodic prune; fields are removed on disconnect/delete |

The internal envelope is JSON tagged by `type`:

```json
{"type":"apply","apply":{"seq":42,"edit":{"op":"upsert_element","element":{}},"origin":"user"}}
{"type":"presence","presence":{"participants":[{"connectionId":"…","userId":"…","displayName":"Ada","kind":"user"}]}}
{"type":"cursor","cursor":{"connectionId":"…","userId":"…","displayName":"Ada","x":120.0,"y":80.0,"selection":[]}}
{"type":"board_deleted"}
```

`APPLY` carries the existing client wire-protocol `Apply` payload; `PRESENCE`
and `CURSOR` carry the existing protocol payloads. Redis never decides
authorization. A pod subscribes only to boards for which it has local
connections, and only the Rust server publishes events.

Redis/Valkey pub/sub is lossy: it does not replay missed messages. The
per-board `SequenceTracker` and PostgreSQL reconciliation described below are
the safety net for lost, duplicated, or reordered events.

## Rust components

- **`ws::handle_socket`** (`server/src/ws.rs`) owns one WebSocket connection.
  It calls `hub.join` to get a `JoinedBoard`, sends `WELCOME` with the board and
  connection id, then selects over incoming frames, outgoing broadcast frames,
  the close watch, the 30-second server heartbeat (75-second idle timeout), and
  shutdown. On `EDIT` it calls `hub.edit`; on `CURSOR` it enriches the cursor
  with authenticated identity and calls `hub.cursor`; on `PONG` or the
  heartbeat tick it calls `hub.heartbeat`. On exit it calls `hub.leave`.
- **`BoardHub`** (`server/src/hub.rs`) is the handler-facing abstraction.
  `LocalBoardHub` keeps the original in-process rooms; `RedisBoardHub` is the
  distributed implementation. `CloseReason::BoardDeleted` tells the socket to
  send a close reason and stop; `CloseReason::Reconnect` makes it close so the
  client reconnects and resyncs.
- **`RedisBoardHub`** (`server/src/redis_hub.rs`) owns the Redis connection
  manager for commands, the map of active `DistributedRoom`s, a health flag,
  and background tasks: presence tick (15 s), reconciliation, and fail-closed
  recovery probing (every 2 s). Each active board has a dedicated pub/sub
  connection and subscriber task.
- **`DistributedRoom`** holds the local board mirror (`Board`), the
  `SequenceTracker`, a broadcast channel for outgoing frames, a close watch,
  the local participant map, and the last presence snapshot it published.
- **`fanout.rs`** defines the channel/key names, `FanoutEvent`, `PresenceEntry`,
  sorted roster formatting, and `SequenceTracker`.
- **`PostgresStorage`** implements `commit_edit`, `board_revision`, and the
  row-locked delete used by `RedisBoardHub`.
- **`AppState` / `main.rs`** wire the mode, `/healthz`, `/readyz`, WebSocket
  health rejection, and rolling drain.

## Message flow: joining a board

The critical ordering rule is **subscribe before snapshot**. A pod must already
be listening to the board channel before it fixes the snapshot revision that
the room will build on; otherwise an edit committed during the load could be
missed.

```mermaid
sequenceDiagram
    participant C as Client
    participant W as ws::handle_socket
    participant H as RedisBoardHub
    participant P as PostgreSQL
    participant R as Redis/Valkey

    C->>W: WebSocket upgrade (authenticated board)
    W->>H: join(board_id, user_id, participant)

    alt No local room for this board
        H->>P: get_board (access check + initial snapshot)
        H->>R: SUBSCRIBE mori:board:{board_id}
        Note over H,R: subscriber task is subscribed but held on a gate
        H->>P: get_board again (fresh snapshot after subscribe)
        H->>H: create DistributedRoom, rebase tracker to revision
        H->>R: release subscriber gate
        H->>R: EVAL presence upsert(connection_id, expires_at)
        R-->>H: live roster entries
        H->>R: PUBLISH PRESENCE (if changed)
    else Room already exists on this pod
        H->>P: get_board (access check + fresh WELCOME snapshot)
        alt stored revision != tracker.last_seq
            H->>H: signal existing local sockets Reconnect; rebase tracker
        end
        H->>R: EVAL presence upsert + PUBLISH PRESENCE (if changed)
    end

    H-->>W: JoinedBoard { fresh snapshot, frames, close }
    W-->>C: WELCOME { board, connection_id }
    Note over W,C: queued broadcast frames (e.g. PRESENCE) follow WELCOME
```

Key details:

- `get_board` is both the authorization check and the source of the snapshot
  sent in `WELCOME`. A pod never trusts its mirror for the initial board state.
- The subscriber task is started for the channel first, then the room is
  inserted into `rooms` and the tracker is rebased to the fresh snapshot
  revision. Any Redis messages queued during the load are then processed
  through the tracker; messages at or below the snapshot revision are dropped
  as already included.
- If an existing room's tracker is behind the fresh snapshot revision, the pod
  closes existing local sockets on that board with `Reconnect` and rebases the
  room to the snapshot so nobody silently skips an edit. The joining
  connection gets the fresh snapshot.
- Presence is written to Redis for every connection (including duplicate tabs
  of the same user, because fields are keyed by `connection_id`). The roster is
  recomputed from live entries and published if it changed.
- `WELCOME` is sent by `ws::handle_socket` before it drains the broadcast
  channel, so queued `PRESENCE`/`APPLY` frames arrive after `WELCOME`.

## Message flow: an edit across two pods

```mermaid
sequenceDiagram
    participant CA as Client A (pod A)
    participant WA as Pod A ws / RedisBoardHub
    participant DA as Pod A DistributedRoom
    participant DB as PostgreSQL
    participant R as Redis/Valkey
    participant DB2 as Pod B DistributedRoom
    participant WB as Pod B ws
    participant CB as Client B (pod B)

    CA->>CA: optimistic local edit
    CA->>WA: EDIT edit payload
    WA->>DB: BEGIN; SELECT board FOR UPDATE
    DB-->>WA: snapshot + revision
    WA->>WA: apply_edit, revision := revision + 1
    WA->>DB: UPDATE boards + INSERT board_edits; COMMIT
    DB-->>WA: committed revision N
    WA->>R: PUBLISH apply event (seq N) to mori:board:{id}

    R-->>WA: APPLY seq N (own pod subscribes too)
    WA->>DA: SequenceTracker.accept(N)
    DA->>DA: apply to mirror, mark contiguous
    DA-->>CA: APPLY seq N (broadcast frame)

    R-->>DB2: APPLY seq N
    DB2->>DB2: SequenceTracker.accept(N), update mirror
    DB2-->>WB: broadcast frame
    WB-->>CB: APPLY seq N
```

Step by step:

1. The client sends `EDIT` and waits for the authoritative `APPLY`; it does not
   broadcast to other clients itself.
2. `RedisBoardHub::edit` checks hub health, calls
   `storage.commit_edit(board_id, edit, actor)`, and receives the committed
   revision. The row lock makes concurrent edits from any pods strictly
   sequential per board.
3. The pod builds the existing wire-protocol `APPLY { seq, edit, origin }`
   frame and publishes a `FanoutEvent::Apply` to `mori:board:{board_id}`.
   The originating pod does **not** short-circuit its own sockets; it receives
   its own Redis publication through its board subscriber too.
4. Every subscribed pod feeds the event into its per-room `SequenceTracker`.
   When the sequence is contiguous, the pod applies the edit to its in-memory
   mirror (`apply_edit` + `updated_at`) and broadcasts the encoded `APPLY`
   frame to its local sockets. This preserves one identical APPLY order on
   every pod.
5. Clients apply `APPLY` frames in sequence order. The optimistic sender
   reconciles its local state with the authoritative echo; remote clients apply
   the change as usual.

**Failure while publishing:** if the PostgreSQL commit succeeds but the Redis
`PUBLISH` fails, the edit is durable but the pod returns an error and enters
fail-closed: it becomes unready, closes local sockets, and does not invent a
local-only echo. On reconnect, the fresh `WELCOME` snapshot includes the
committed edit; other pods detect the gap or mismatch through sequence tracking
and reconciliation.

### Sequence tracker and gaps

Each `DistributedRoom` tracks the last delivered `seq` and a small map of
out-of-order frames:

- `seq <= last_seq`: ignored (duplicate or already included in a snapshot).
- `seq == last_seq + 1`: delivered immediately, then any contiguous buffered
  frames are drained in order.
- `seq > last_seq + 1`: buffered (up to 256 pending frames) and the gap timer
  starts. If the gap remains unresolved past `MORI_REDIS_GAP_TIMEOUT_MS`
  (default 2000 ms), or the buffer cap is reached, the pod closes local sockets
  on that board with `Reconnect`; clients reconnect and receive a fresh
  `WELCOME`. The pod does not skip the missing event or drop the frame
  silently.
- On a fresh snapshot join/rejoin, `rebase(revision)` discards buffered frames
  and resets the tracker to the snapshot revision.

A pod-local resync closes only local sockets and lets each connection's
`leave` remove its own Redis presence entry. It never deletes the shared
`mori:presence:{board_id}` hash for other pods.

## Message flow: presence and cursors

```mermaid
sequenceDiagram
    participant C as Client on pod A
    participant WA as Pod A ws / hub
    participant R as Redis/Valkey
    participant PB as Pod B subscriber
    participant CB as Client on pod B

    Note over C,WA: join, PONG/heartbeat, or 15s presence tick
    WA->>R: EVAL prune + upsert connection_id (expires_at_ms)
    R-->>WA: live PresenceEntry JSON values
    WA->>WA: sorted_roster + compare last published
    WA->>R: PUBLISH presence event (if changed)
    R-->>PB: PRESENCE event
    PB-->>CB: PRESENCE roster frame

    C->>WA: CURSOR { x, y, selection }
    WA->>WA: enrich with connectionId/userId/displayName
    WA->>R: PUBLISH cursor event
    R-->>PB: CURSOR event
    PB-->>CB: CURSOR frame
    Note over CB: client ignores its own connectionId
```

Presence details:

- Each presence entry carries `expires_at_ms = now + MORI_REDIS_PRESENCE_TTL_SECS`
  (default 75 s, aligned with the 75-second WebSocket idle timeout). The Lua
  script runs atomically in Redis: it prunes expired fields, applies the
  requested `upsert`/`remove`/`prune`, and returns the remaining live entries.
- The roster is sorted case-insensitively by display name, then connection id,
  matching local mode. It is broadcast only when it differs from the last
  snapshot this room published. Duplicate/occasional repeated roster frames are
  harmless; clients replace their roster with the authoritative snapshot.
- Connections refresh their own entry on join, on the 30-second server
  heartbeat/PONG, and in the 15-second presence tick. Leaving removes the entry
  immediately. A crashed pod's entries disappear when their TTL expires and
  the next Lua operation/tick prunes them.
- Presence and cursors are ephemeral, never persisted, and never enter the
  board snapshot or `board_edits` audit. Cursor events are not sequenced.
- A Redis failure during presence upsert/removal or cursor publish follows the
  same fail-closed path as edits; presence removal on a disconnect is
  best-effort while the pod is already unhealthy.

## Message flow: board deletion

```mermaid
sequenceDiagram
    participant O as Owner client
    participant A as HTTP app / RedisBoardHub (pod A)
    participant DB as PostgreSQL
    participant R as Redis/Valkey
    participant PB as Pod B subscriber
    participant CB as Clients on pod B

    O->>A: DELETE /api/boards/{board_id}
    A->>DB: DELETE FROM boards WHERE id AND owner_id
    Note over A,DB: row lock serializes with edit commit_edit
    DB-->>A: deleted true/false
    alt deleted
        A->>A: close local room BoardDeleted; abort subscriber
        A->>R: DEL mori:presence:{board_id}
        A->>R: PUBLISH board_deleted event
    end
    R-->>PB: board_deleted
    PB->>PB: close local room BoardDeleted
    PB->>R: DEL mori:presence:{board_id}
    PB-->>CB: WebSocket close 1000 "board deleted"
```

- Delete and edit share the board row lock, so the outcome is well defined: an
  edit either commits before the delete or sees no board and fails.
- The deleting pod closes its local room and sends the existing
  `board deleted` close reason immediately. Remote pods receive the control
  event, close their local board sessions with `BoardDeleted`, abort the board
  subscriber, and remove the presence key.
- If the Redis `board_deleted` publish fails, the pod fails closed and logs it;
  the deletion is still durable. Periodic reconciliation catches a missed
  event by observing that `board_revision` returns `None` (see below).
- On a local close, `ws::handle_socket` sends a WebSocket close frame with code
  1000 and reason `board deleted`; clients do not reconnect for that board.

## Reconciliation and recovery

### Periodic reconciliation

Each pod runs `reconcile()` every `MORI_RECONCILE_SECS` (default 30 s, minimum
1 s) for every local `DistributedRoom`:

1. Call `storage.board_revision(board_id)`.
2. `None` (board row gone): close the local room with `BoardDeleted`, abort its
   subscriber, remove the Redis presence key.
3. `Some(rev)` where `rev != tracker.last_seq()`: close the local room with
   `Reconnect`, abort its subscriber, and let per-connection `leave` clean up
   local presence entries. Clients reconnect and resync from PostgreSQL.
4. Storage error: log and retry on the next tick; storage `health()` also feeds
   `/readyz` independently.

This closes the two holes pub/sub cannot cover by itself: a committed edit
whose publish was lost and that has no later edit to reveal a gap, and a lost
`board_deleted` event. The bound is one reconciliation interval plus tick
scheduling.

### Fail-closed on Redis/Valkey loss

Any of these triggers `fail_closed` on the pod:

- a board subscriber's Redis stream errors or ends;
- a Redis command (publish, `PING`, presence `EVAL`, etc.) fails or times out
  after `MORI_REDIS_COMMAND_TIMEOUT_MS` (default 2000 ms);
- readiness `PING` fails or does not return `PONG`;
- a join presence update, cursor publish, or board-delete publish fails.

```mermaid
sequenceDiagram
    participant R as Redis/Valkey
    participant H as RedisBoardHub
    participant W as Local ws sockets
    participant C as Clients
    participant K as Kubernetes probes

    R-->>H: subscriber ends / command or publish failure
    H->>H: healthy = false; drain rooms; abort subscribers
    H->>W: close watch Some(Reconnect)
    W-->>C: WebSocket close (normal reconnectable)
    W->>H: leave (best-effort presence removal)
    K->>H: GET /readyz
    H-->>K: 503 (storage + hub + draining)
    K->>H: GET /ws upgrade
    H-->>K: 503
    loop every 2s while unhealthy
        H->>R: PING PONG + probe SUBSCRIBE mori:__health
    end
    R-->>H: probe succeeds
    H->>H: healthy = true
    Note over C,H: clients reconnect; join subscribes and reloads PostgreSQL snapshot
```

While unhealthy, `/readyz` returns 503, WebSocket upgrades return 503, edits and
cursor/presence operations return `HubError::Unavailable`, and local sockets
have been closed for reconnect. There is no local in-memory fallback in
distributed mode. The background recovery probe requires a healthy command
connection **and** a working pub/sub subscription; once both pass, new joins
resubscribe and resync via fresh snapshots.

### Rolling drain

On SIGTERM/SIGINT, the server sets `draining`:

1. `/readyz` immediately returns 503 and new `/ws` upgrades return 503; existing
   sockets remain open.
2. Wait `MORI_DRAIN_DELAY_SECS` (default 5 s) for endpoint removal to converge.
3. Signal the shutdown watch: open WebSocket handlers finish their current frame
   and close, calling `hub.leave` to remove local presence.
4. Shut down the HTTP server; `MORI_SHUTDOWN_GRACE_SECS` (default 5 s) bounds
   the wait against idle keep-alive connections before the process exits.

Clients reconnect with backoff to another pod, receive a fresh `WELCOME`
snapshot from PostgreSQL, and replay queued outbox edits. Committed edits are
never lost by a drain.

## Configuration and limits

| Setting | Default | Effect |
|---|---|---|
| `MORI_REDIS_URL` | unset | Enables distributed mode; requires PostgreSQL and a reachable Redis/Valkey; credentials are redacted in logs |
| `MORI_RECONCILE_SECS` | 30 | Board revision/existence reconciliation interval (minimum 1 s) |
| `MORI_REDIS_PRESENCE_TTL_SECS` | 75 | Presence entry expiry and heartbeat refresh window (minimum 1 s) |
| `MORI_REDIS_GAP_TIMEOUT_MS` | 2000 | Unresolved APPLY sequence gap timeout before resync (minimum 1 ms) |
| `MORI_REDIS_COMMAND_TIMEOUT_MS` | 2000 | Redis command timeout (minimum 1 ms) |
| `MORI_DRAIN_DELAY_SECS` | 5 | SIGTERM wait before closing sockets |
| `MORI_SHUTDOWN_GRACE_SECS` | 5 | Upper bound on graceful shutdown after drain |

Internal constants: presence tick 15 s, recovery probe 2 s, pending APPLY frame
cap 256, WebSocket server PING/idle window 30 s/75 s. Each active board on a pod
uses one dedicated Redis pub/sub connection; pods with many active boards need
correspondingly many pub/sub connections. Redis/Valkey is an availability
dependency in distributed mode, not a persistence store: previously committed
state remains in PostgreSQL, and the Redis pub/sub channels and presence hashes
are ephemeral.
