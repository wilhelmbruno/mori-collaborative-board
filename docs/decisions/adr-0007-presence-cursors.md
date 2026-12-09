# ADR-0007: Live Cursors via Ephemeral PRESENCE Fanout

- **Status:** Accepted (roster implemented; cursors pending)
- **Date:** 2026-12-08

## Context

Like Miro, collaborators on a shared board should be able to see each other's cursors (and, optionally, their selection) live while editing. This is high-frequency, lossy-tolerant, ephemeral state — unlike the board content, which is authoritative and persisted.

## Decision

- **Reuse the existing WebSocket protocol** with a dedicated `PRESENCE` message type. Presence does **not** go through the `EDIT`/`APPLY` path: no persistence, no sequence number, no optimistic reconciliation.
- **Roster snapshot first:** the server tracks connections per board and broadcasts a full `PRESENCE` roster (`connectionId`, `userId`, `displayName`) to all members whenever one joins or leaves. Clients show the connected people (including themselves) and need not infer departures from timeouts. The UI collapses multiple tabs of one user into a single entry.
- The server **fans out** each cursor `PRESENCE` frame to the *other* connected members of the same board only (same board-membership authorization as edits), without echoing it back to the sender.
- Clients **throttle and coalesce** cursor sends (coarse ordering not required), and render remote cursors in a client-side overlay (colored pointer + display name). Stale peers fade out on timeout or disconnect.
- Presence payload carries identity derived from the authenticated session (`userId`, display name), a `connectionId` to distinguish multiple tabs, a **deterministic color** derived from the user id (or a chosen color), cursor position in **board coordinates**, and optional selection ids.
- Presence is **never persisted** and is never part of the board document or export.

## Consequences

- Presence stays off the authoritative/persistence path, so it can't corrupt board state or add storage churn.
- Bandwidth is bounded by throttling; worst case (many cursors) is still small JSON frames, and it degrades gracefully (dropped updates are fine).
- Requires identity (OIDC) and collaboration/membership to exist first — hence this is implemented alongside the auth + invite work, not before.
- Multi-instance deployments would need a shared fanout (e.g. Redis pub/sub) for cross-pod presence; single-instance reuses the existing per-board broadcast channel.
- Presence reveals activity to board collaborators only; server-side membership checks keep it scoped.

## Out of scope (for now)

- Persisting presence or replaying it on reconnect.
- Remote selection highlighting beyond an optional element-id list.
- Cursor rendering (the roster is the current increment).

See `../architecture/protocol.md` (Presence section) and `../architecture/overview.md` (Live presence flow).
