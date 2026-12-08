# ADR-0002: Data Layer — PostgreSQL via a Storage Adapter

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

Mori needs durable storage for drawings that satisfies:

- Strict per-user isolation (each user sees only their own drawings).
- An unbounded number of boards per user.
- A simple starting point that can evolve without rewriting the domain layer.
- Server-side-only access (clients never touch the database).
- A tight, single-container image for the initial phase.

## Decision

- Introduce a narrow **storage adapter trait** in the server so the backing store is swappable.
- Use **PostgreSQL in production** and **SQLite for local development**, both behind the same adapter so switching is configuration-only.
- Store boards as JSONB (SQLite `TEXT`) documents keyed by an incrementing `version` (optimistic concurrency).
- Use a **clean, native vector format** as the stored board document, with **export adapters** to Excalidraw (and, as a later optional target, draw.io).
- Key users by their stable OIDC `(issuer, subject)` pair; anchor boards to an `owner`, and model collaborators in a `board_collaborators` join table.

## Consequences

- Simple, correct access control via relational `owner`/`collaborator` relationships plus server-side enforcement.
- SQLite keeps local dev and the initial container image self-contained (no external DB service); Postgres provides production-grade guarantees on OpenShift.
- A clean native vector format keeps storage lossless and versionable, while export adapters give interop with Excalidraw (and eventually draw.io) without polluting the stored representation.
- JSONB/`TEXT` keeps board shape flexible with minimal migrations.
- The adapter boundary lets us move from a snapshot model to an append-only edit log, or to object storage for large snapshots, without changing domain code.

See `../architecture/data-layer.md` for the schema, the snapshot vs. edit-log discussion, and the evolution path, and `../architecture/board-format.md` for the native JSON format.
