# System Architecture Overview

This document describes the high-level architecture of **Mori**, a variant of the Miro collaborative drawing board.

## Goals and non-goals

**Goals**

- A real-time, web-based whiteboard where users draw shapes (rectangle, ellipse, connector), add text, and place other objects.
- Drawings are **personal by default**: only the owner sees and edits a board until they explicitly invite others.
- Owners can share a board with a small set of collaborators via an invitation link.
- Collaborators on a shared board see each other's **live cursors/presence** (Miro-style).
- Operate on a modest deployment footprint (a single container image on Kubernetes/OpenShift).
- Initial capacity target of ~20 simultaneous sessions, with no hard limit baked into the code.

**Non-goals (for now)**

- Arbitrarily large organizations or enterprise-grade fleet management.
- Offline/CRDT-based multi-version merging of divergent histories **before 1.0** — the post-1.0 case is examined in `../../BACKLOG.md`.
- A plugin/extension marketplace.
- Mobile native clients (web is the primary surface).

## Component overview

```mermaid
flowchart LR
    Browser["Browser client"] -->|"HTTPS"| Gateway["Ingress / Route"]
    Gateway -->|"OIDC redirect"| IdP["OIDC Provider (Entra ID)"]
    Gateway --> Server["Mori server"]
    Server -->|"WebSocket"| Conn["Connection handler"]
    Conn --> Auth["Auth / session layer"]
    Auth --> Boards["Board / session registry"]
    Boards --> Storage["Storage adapter"]
    Storage --> DB[("Persistence")]
```

### Client

A single web application (see `client-technology.md`) that:

- Authenticates the user (via OIDC redirect flow).
- Renders the drawing canvas and local editing UI.
- Maintains a bidirectional **WebSocket** connection to the server.
- Sends local edits as incremental, compact messages; applies remote edits as they arrive.

### Server

A Rust service built on **axum** + **tokio** that:

- Serves the client's static assets.
- Exposes the OIDC authentication endpoints (login, callback, logout).
- Accepts WebSocket connections and speaks the custom wire protocol (`protocol.md`).
- Maintains in-memory state for active boards/sessions and fans out edits to connected peers.
- Persists board content to a durable store.
- Enforces all access control (personal vs. shared) server-side.

### Identity provider (OIDC)

Mori does not store passwords. It delegates authentication to an OpenID Connect provider — Microsoft **Entra ID** in the target deployment, though the integration is written against standard OIDC and can point at any compliant provider. See `../auth/oidc.md`.

### Agent integration (MCP)

A user can attach their own **AI agent** to help draw. This is done via a separate **MCP server adapter** (`mcp/`) that speaks MCP to the agent host and Mori's native WebSocket protocol to the server, authenticating with a user-scoped API token. The agent then contributes through the same authoritative edit path as a human collaborator. See `agent-integration.md`.

### Persistence

Two kinds of state with different requirements:

- **Ephemeral / hot state** — active sessions, connected peers, **cursors/presence**, in-flight edits — lives in memory and is never persisted.
- **Durable state** — board contents, memberships/invitations, API tokens — is written through a swappable **storage adapter**: SQLite (local/dev) or **PostgreSQL** (production/Compose), both implemented. Boards use a clean native vector JSON format (draw.io export, native JSON and PNG are implemented; Excalidraw export is deferred post-1.0 — see `../../BACKLOG.md`). See `data-layer.md`, `board-format.md`, and `../deployment/openshift.md`.

## Core flows

### Authentication

1. Unauthenticated browser requests any protected resource.
2. Server redirects to the OIDC provider's authorization endpoint.
3. User authenticates at the provider; provider redirects back with an authorization code.
4. Server exchanges the code for tokens and establishes a server-side session (cryptographically-signed cookie or equivalent).
5. Client opens a WebSocket; the server validates the session on upgrade.

### Opening a board

1. Client requests its boards; the server returns only boards the user owns or was invited to.
2. Opening a board establishes (or joins) a **session** keyed by board id.

### Real-time editing

1. A client applies a local edit immediately (optimistic) and sends a compact edit message over the WebSocket.
2. The server validates the message, applies authority/ordering rules, persists, and rebroadcasts to other connected collaborators on that board. In distributed mode, PostgreSQL row-locks the board for ordering and Redis/Valkey carries the committed APPLY/presence/cursor fanout across replicas.
3. Clients reconcile against the server's authoritative echo; distributed pods also reconcile active boards against PostgreSQL revision and fail closed if broker health is lost. See [`redis-fanout.md`](redis-fanout.md) for the full component map, sequence diagrams, ordering, presence, and failure/recovery flows.

### Collaboration / invitation

1. Board owner generates an invitation link: a signed, expiring token encoding the board id, role, and invitation epoch (see ADR-0009).
2. Recipient opens `/invite/<token>`; if not signed in, the OIDC flow returns them to the link afterwards.
3. The client accepts the token, the server adds the recipient as a collaborator, and the board opens.
4. The owner can revoke all outstanding links by bumping the board's invitation epoch.

### Agent contribution

1. The user generates a scoped API token and configures their AI agent to use the Mori MCP adapter (see `agent-integration.md`).
2. The agent calls MCP tools (e.g. "add rectangle", "add text"); the adapter translates each into an ordinary `EDIT` over WebSocket, authenticated as the user.
3. The edit flows through the same authoritative path as a human's — persisted and fanned out via `APPLY` — so humans on the board see the agent's changes live.

### Live presence (cursors)

1. While connected to a shared board, a client throttles and sends its cursor position (and optionally its current selection) as **ephemeral `CURSOR`** messages (~20 Hz, board coordinates).
2. The server enriches them with the authenticated connection's identity and fans them out to the board's members — **no persistence, no sequence number, no access to the edit path**. Clients ignore their own connection id.
3. Peers render remote cursors (colored pointer + display name) in a DOM overlay; stale cursors fade out after ~8 s or on disconnect. The separate `PRESENCE` roster drives the connected-people badges.

> Implemented alongside identity and invitation-based collaboration. See `protocol.md` and ADR-0007.

## Key design principles

- **Server-side authority.** The server is the single point of truth for ordering and access control. A malicious client must not be able to see or mutate a board it is not authorized for.
- **Tight wire protocol.** Messages are small, versioned, and binary-friendly where it matters. Bandwidth and latency are product constraints.
- **Single deployable image.** Simplify the initial phase by bundling client and server in one container (`../deployment/image.md`).
- **No artificial concurrency limits.** Code should scale by available resources; the ~20-session target is a sizing assumption, not an enforced ceiling.
- **Presence is ephemeral.** Cursors/selection are fan-out-only, lossy-tolerant, and never persisted to storage or the board document.

## Resolved decisions

- **Message ordering:** per-board single-writer serialization — one authoritative ordered edit stream per board. Local single-instance mode serializes in-memory (`rooms.rs`); distributed mode (`MORI_REDIS_URL`, ADR-0014) serializes via PostgreSQL row locks and fans committed edits through Redis/Valkey pub/sub plus periodic revision reconciliation.
- **Undo/redo scope:** client-side and per user, replayed through the authoritative edit path (ADR-0010).
