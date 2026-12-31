# ADR-0014: Optional Redis/Valkey Fanout for Multi-Replica Deployments

- **Status:** Accepted (implemented; released in 1.3.0; see [`../architecture/redis-fanout.md`](../architecture/redis-fanout.md) and `docs/deployment/openshift.md`)
- **Date:** 2026-12-30

## Context

Mori currently keeps one authoritative `BoardRoom` per active board in each
server process: an in-memory board snapshot and revision behind a mutex, plus
in-process broadcast channels for edits, presence, and cursors. The server is
therefore deliberately single-replica; PostgreSQL is durable storage, but
multiple pods would not see each other's edits or participants, and concurrent
edits could overwrite each other because the snapshot update has no
cross-process ordering.

This blocks two production goals:

- running multiple replicas for availability and capacity;
- rolling updates without dropping every live session at once.

The product still needs a simple single-instance mode for local development,
tests, and small deployments without an extra broker.

## Decision

In distributed mode (`MORI_REDIS_URL` configured), **PostgreSQL is the ordering
authority per board and Redis/Valkey is the ephemeral fanout, presence, and
control bus**:

- Any pod may accept any board. An edit is applied inside a PostgreSQL
  transaction that serializes on the board row, writes the updated snapshot,
  revision, and audit row, and commits. The committed `APPLY` is then published
  to a Redis/Valkey per-board channel; every pod with local subscribers for that
  board forwards frames to them in sequence order.
- Presence is stored in Redis/Valkey with per-connection expiry and heartbeats;
  roster snapshots and cursor updates are fanned out on the same board bus.
- Board deletion publishes a control event so every pod closes local sockets
  for that board.
- If Redis/Valkey is configured but unavailable (command or subscriber
  connection), the pod fails closed: readiness fails, new edits/connections are
  not served, and live sockets are closed so clients reconnect and resync from a
  snapshot. It never silently falls back to local-only fanout.
- Active boards are periodically reconciled against the authoritative Postgres
  revision, so a committed edit whose fanout publish was lost (or a lost
  deletion event) eventually closes affected local sockets to resync rather
  than leaving them stale indefinitely. Board delete and edit transactions
  serialize through the same board row lock.
- **Without `MORI_REDIS_URL`**, the server keeps the current single-process
  in-memory rooms and broadcast path unchanged (SQLite or PostgreSQL). This is
  the default for local development, tests, and single-replica installs.
- Distributed mode requires PostgreSQL (`postgres://`/`postgresql://`); startup
  rejects `MORI_REDIS_URL` with SQLite rather than pretending to support
  multi-replica ordering on a local file.

The wire protocol and board format do not change.

## Consequences

- Any replica can serve any board; sticky sessions are not required. Ingress
  still needs WebSocket support and appropriate timeouts.
- Single-instance deployments keep zero external dependencies beyond their
  database; Valkey and Redis are interchangeable through the Redis protocol.
- Each edit adds a row-locked read-modify-write transaction in distributed mode
  (the snapshot was already written per edit), trading a little write cost for
  correct cross-pod ordering.
- Presence becomes a shared Redis structure with TTLs; crashed pods leave
  entries only until expiry/pruning.
- Rolling updates need Kubernetes readiness/drain handling in addition to the
  client's existing reconnect/outbox behaviour: on SIGTERM a pod should become
  unready, allow its endpoint removal to converge, then close its WebSockets;
  clients reconnect to another ready pod with a fresh `WELCOME` snapshot.
- Redis/Valkey is an operational dependency in distributed mode and must be
  deployed with authentication/TLS or on a private network. Authorization for
  boards stays in Mori; Redis only carries server-generated events for boards
  that a pod has authorized local subscribers for.
- Deployment docs, Compose examples, readiness checks, and the backlog change
  when this is implemented.
