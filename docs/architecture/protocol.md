# Wire Protocol

This document describes the network protocol between the Mori client and server. It is a **core product constraint**: the protocol must remain small, fast, and well-versioned.

## Encoding choice

**Decision: JSON over WebSocket for the message payloads, with a thin binary frame wrapper.** Not gRPC, not raw protobuf.

### Why not gRPC

- gRPC (and protocol buffers) targets request/response remote-procedure calls over HTTP/2, whereas Mori needs a **persistent, bidirectional, low-latency push channel** (server fanning out edits to many clients). gRPC **streaming** exists but is a poor fit for the browser: gRPC-Web requires a proxy and doesn't support full bidirectional streaming natively.
- gRPC's value proposition (typed codegen, service contracts, ecosystem of generated clients) is outweighed here by the need for a tiny, transparent, hand-inspectable wire format over WebSocket.

### Why JSON (for now), not a binary schema

| Consideration | JSON | Binary (protobuf/msgpack/CBOR) |
|---|---|---|
| Browser simplicity | Native `JSON.parse`/`stringify`, trivial to debug in DevTools | Needs a schema + codec dependency |
| Our message volume | Edits are small, mostly scalar + short point lists; parse cost is negligible at ~20 sessions | Binary shines at very high throughput, not needed yet |
| Interop / inspectability | Human-readable over the wire during development | Opaque; harder to eyeball |
| Schema evolution | Forgiving (additive fields) | Needs disciplined schema management |

### The chosen shape

1. **WebSocket** carries length-prefixed, versioned **frames** (see below).
2. **Payload = JSON.** (When a compact encoding is eventually warranted — e.g. point-heavy freehand strokes, deferred to a later phase — the `msg_type`/`flags` fields let a message type opt into it without leaving JSON behind.)
3. If profiling later shows we need a **binary** payload, we can introduce it **per message type** behind the existing `msg_type`/`flags` fields without redesigning the protocol or leaving JSON behind.

This gives us: browser-native development speed, a tight and versionable envelope, and a clean path to binary where it actually pays off.

## Transport

- **WebSocket** (`wss://`) is the only transport. It provides a persistent, bidirectional, message-framed channel with browser support out of the box.
- Each WebSocket connection carries a stream of **length-prefixed, versioned frames**.
- A connection is established per browser tab and, initially, bound to a single board *session* (a board may still multiplex over the same connection for its collaborators).

## Framing

Frames are binary for compactness and unambiguous parsing. The outer frame is:

```
+-----------+-----------+----------+---------+-------------+
|  version  |  msg_type |  length  |  flags  |   payload   |
|  u16      |  u8       |  u32     |  u8      |  length bytes|
+-----------+-----------+----------+---------+-------------+
```

- **version** (`u16`): protocol version. The server rejects connections whose version it does not support, returning a `HELLO` with the supported range.
- **msg_type** (`u8`): discriminates the message kind (see below).
- **length** (`u32`): payload length in bytes.
- **flags** (`u8`): reserved; used for e.g. "is-final fragment", "compressed", or message-priority hints.
- **payload**: message-specific encoding. The default is **JSON**; a message type may opt into a compact encoding (e.g. numeric arrays for stroke points) without changing the outer frame.

> All integers are network byte order (big-endian). The version/type/length/flag header is deliberately tiny (8 bytes) to keep per-message overhead low for chatty edit streams.

## Handshake / life cycle

1. Client connects and sends `HELLO { client_version, session_token }`.
2. Server validates the session (OIDC session, board membership) and replies `WELCOME { server_version, capabilities }` or `ERROR`/`CLOSE` on failure.
3. After `WELCOME`, the client may request a **board snapshot** (`SNAPSHOT_REQUEST`) and begin sending edits.
4. The server periodically sends health/ping frames; a missing `PONG` leads to connection teardown and reconnection.

## Message types (initial set)

| Type | Direction | Purpose |
|---|---|---|
| `HELLO` | C→S | Advertise client protocol version + session token |
| `WELCOME` | S→C | Confirm version + capabilities; carries this connection's `connectionId` |
| `SNAPSHOT_REQUEST` / `SNAPSHOT` | C↔S | Full board state on (re)join |
| `EDIT` | C→S | Apply a local edit (create/update/delete object) |
| `APPLY` | S→C | Authoritative echo/fanout of an edit to peers |
| `ACK` / `NACK` | S→C | Per-edit acknowledgement or rejection (ordering/authorization) |
| `PRESENCE` | S→C | Server-authoritative roster snapshot on join/leave |
| `CURSOR` | C→S / S→C | Ephemeral cursor/selection updates, enriched with identity and relayed to peers |
| `PING` / `PONG` | S↔C | Liveness |
| `ERROR` | S→C | Protocol/application error details |
| `CLOSE` | S→C | Orderly shutdown reason |

## Edits and ordering

- **Server-authoritative ordering.** The server assigns a monotonically increasing sequence number per board to each accepted `EDIT` and broadcasts the resulting `APPLY`.
- Clients apply `APPLY` frames in sequence-number order.
- An `EDIT` that fails policy (e.g. unauthorized, malformed) is answered with a `NACK` carrying the sequence context, so the client can revert its optimistic change.

Edit operations (JSON payloads, discriminated by `op`):

| `op` | Payload | Effect |
|---|---|---|
| `upsert_element` | `element` | Insert, or replace by element id (idempotent). |
| `delete_element` | `id` | Remove by id (idempotent). |
| `batch` | `edits` | Apply several edits as one atomic operation: one revision, one `APPLY`, one undo step for a human. Edits apply in array order; an empty batch is a no-op. Used by the MCP adapter so a tool call that creates many elements is one frame. |
| `reorder` | `ids`, `position` (`front`/`back`) | Move the ids to the end or start of the z-order. |
| `set_order` | `ids` | Order the ids as given, each keeping a slot the listed ids already occupy. Unlisted ids (e.g. added by a peer) keep their position and relative order. Used by undo to restore stacking without a full document replace. |
| `set_group` | `ids`, `groupId` (`null` clears) | Set or clear the group of the ids. |

Every operation is idempotent so an echoed edit can be re-applied safely, and each is small enough to batch (§ Compactness notes).

A `batch` is applied under the board lock, persisted **once**, and broadcast as a
single `APPLY` whose `seq` advances by exactly one; peers never observe a
half-applied batch. The server applies batches only after a successful write, so
a failed persist leaves both memory and storage at the previous revision. A
batch may not exceed 512 primitive edits (nested batches are counted
recursively); larger batches are rejected. Batches are an additive `op` variant,
so the protocol version does not change.

`APPLY` carries `{ seq, edit, origin }`, where `origin` is `user` (a browser
session) or `agent` (a connection authenticated with an API token — an agent,
script, or the MCP adapter). Clients use it to treat agent edits as a distinct
actor: a human's undo walks back agent edits that landed after their own last
action before touching their own history. `origin` defaults to `user`, so older
servers are compatible.

Agent edits are throttled per API token. A rejected edit is answered with
`ERROR { message }` on that connection and no revision advances; the MCP adapter
fails the in-flight tool call with the message rather than waiting for `APPLY`.
Every accepted edit is also written to the server-side audit log (see
`data-layer.md`), attributed to the user and, for agents, the token id.

A client **must apply `APPLY` frames in sequence order**, so if one arrives while
a local gesture or inline edit is in flight it is queued and applied when that
gesture settles (pointer up, editor close), not dropped. Deferring keeps the
optimistic local state, the server's order and the local undo patches consistent;
the client's own echo then re-applies its final geometry as usual.

## Presence (cursors)

Live cursors/presence are **ephemeral and fan-out-only**, deliberately separate from the authoritative edit path:

- **Roster (implemented).** The server broadcasts a `PRESENCE` snapshot to every connection on a board whenever someone joins or leaves: `{ participants: [{ connectionId, userId, displayName, kind }] }`, where `kind` is `user` or `agent` (the connection authenticated with an API token). Entries are **per connection** (a user may have several tabs); the UI collapses them to one badge per user. The roster is server-authoritative, so clients never infer departures from timeouts. It is never persisted.
- **Cursors (implemented).** The client sends `CURSOR { x, y, selection }` in **board coordinates**, throttled and coalesced to ~20 Hz (with a trailing update). The server ignores any identity in the payload, enriches the update with the authenticated connection's `{ connectionId, userId, displayName }`, and fans it out as `CURSOR` to every connection on the board. Clients ignore frames carrying their own `connectionId` (from `WELCOME`).
- Cursor updates are **never persisted, sequenced, or fed into the edit path**. They are lossy-tolerant; stale cursors fade out after ~8 s without an update and are removed immediately when the connection leaves the roster.
- Clients render remote cursors in a DOM overlay (colored pointer + display name); the canvas is not re-rendered for cursor traffic.
- With pan/zoom, board coordinates are transformed client-side for rendering; the wire format always carries board-space coordinates (initially 1:1 with the viewport).
- Single-instance fanout reuses the per-board broadcast channel. In optional distributed mode (`MORI_REDIS_URL`, ADR-0014), Redis/Valkey pub/sub carries presence and cursor events across replicas; each pod stores per-connection presence entries with TTLs, publishes roster snapshots, and forwards frames to its local sockets. Presence stays ephemeral and never persisted. See [`redis-fanout.md`](redis-fanout.md) for the message flow.

> Presence requires identity (who the peer is) and board membership (who may see the board); it reuses the same authorization check as edits.

## Compactness notes

- Point-heavy objects (freehand strokes) use a **compact numeric-pair encoding** (flat `[x0,y0,x1,y1,...]`) rather than verbose `{x,y}` JSON objects. (Freehand is deferred — see `board-format.md` — but the compact encoding is reserved for when it arrives.)
- Batched `EDIT` frames are expressed as a single `batch` edit (multiple edits per WebSocket message) to cut per-message overhead. The MCP adapter sends one batch per tool call, including any attached connectors it reflows.
- Compression is opt-in via the `flags` byte; not enabled for the smallest messages where compression overhead dominates.

## Versioning policy

- The `version` field is the compatibility gate. Breaking changes bump the major component; additive message types bump a minor capability advertised in `WELCOME.capabilities`.
- Servers may support a small window of versions to allow rolling upgrades behind a load balancer.
