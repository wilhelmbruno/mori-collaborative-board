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
| `WELCOME` | S→C | Confirm version + capabilities |
| `SNAPSHOT_REQUEST` / `SNAPSHOT` | C↔S | Full board state on (re)join |
| `EDIT` | C→S | Apply a local edit (create/update/delete object) |
| `APPLY` | S→C | Authoritative echo/fanout of an edit to peers |
| `ACK` / `NACK` | S→C | Per-edit acknowledgement or rejection (ordering/authorization) |
| `PRESENCE` | S→C (roster) / C↔S (cursors, future) | Live roster and cursor/selection presence for collaborators |
| `PING` / `PONG` | S↔C | Liveness |
| `ERROR` | S→C | Protocol/application error details |
| `CLOSE` | S→C | Orderly shutdown reason |

## Edits and ordering

- **Server-authoritative ordering.** The server assigns a monotonically increasing sequence number per board to each accepted `EDIT` and broadcasts the resulting `APPLY`.
- Clients apply `APPLY` frames in sequence-number order.
- An `EDIT` that fails policy (e.g. unauthorized, malformed) is answered with a `NACK` carrying the sequence context, so the client can revert its optimistic change.

## Presence (cursors)

Live cursors/presence are **ephemeral and fan-out-only**, deliberately separate from the authoritative edit path:

- **Roster (implemented).** The server broadcasts a `PRESENCE` snapshot to every connection on a board whenever someone joins or leaves: `{ participants: [{ connectionId, userId, displayName }] }`. Entries are **per connection** (a user may have several tabs); the UI collapses them to one badge per user. The roster is server-authoritative, so clients never infer departures from timeouts. It is never persisted.
- **Cursors (future).** A client sends `PRESENCE` frames containing its cursor position in **board coordinates**, plus identity/display info and optionally its selected element ids. Sending is **throttled** (e.g. coalesce to ~10–30 Hz, send a final position on stop) since it is high-frequency and lossy-tolerant.
- The server relays each `PRESENCE` frame to the **other** connected members of the same board only (never persisted, never assigned a sequence number, never echoed back to the sender). Authorization is the same board-membership check used for edits.
- Suggested payload fields: `userId`, `connectionId` (multiple tabs per user), `name`, `color`, `cursor: {x, y}`, optional `selection: [elementId]`, and a `kind` (`cursor` / `join` / `leave`); a timestamp or the connection id suffices to prune stale peers.
- Clients render remote cursors in an overlay (colored pointer + name) and **fade out** peers that stop updating within a timeout or that disconnect. Presence is never part of the persisted board document.
- With pan/zoom, board coordinates are transformed client-side for rendering; the wire format always carries board-space coordinates.
- Single-instance fanout reuses the per-board broadcast channel. Multi-instance presence would require a shared fanout (e.g. Redis pub/sub) — a future scaling step, consistent with the edit-path scaling notes in `../deployment/openshift.md`.

> Presence depends on identity (who the peer is) and collaboration (who may see the board), so it is implemented alongside OIDC and invite-based collaboration.

## Compactness notes

- Point-heavy objects (freehand strokes) use a **compact numeric-pair encoding** (flat `[x0,y0,x1,y1,...]`) rather than verbose `{x,y}` JSON objects. (Freehand is deferred — see `board-format.md` — but the compact encoding is reserved for when it arrives.)
- Batched `EDIT` frames (multiple edits per WebSocket message) are allowed to cut per-message overhead.
- Compression is opt-in via the `flags` byte; not enabled for the smallest messages where compression overhead dominates.

## Versioning policy

- The `version` field is the compatibility gate. Breaking changes bump the major component; additive message types bump a minor capability advertised in `WELCOME.capabilities`.
- Servers may support a small window of versions to allow rolling upgrades behind a load balancer.
