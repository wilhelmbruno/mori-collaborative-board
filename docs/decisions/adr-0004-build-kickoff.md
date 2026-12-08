# ADR-0004: Build Kickoff — Vertical Slice First

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

We have completed the design phase (client tech, data layer, board format, wire protocol). The next step is to start building. Because we have been working documentation-first, the natural trap is over-designing and building broad layers horizontally before anything works end to end.

## Decision

Build a **vertical slice** before widening scope:

> A stubbed user opens the app, the client connects over WebSocket, draws a rectangle, the server persists it to SQLite, echoes it back, and reloading the page shows the rectangle again.

This single path exercises the three hard parts at once — **transport** (WebSocket + framing), **persistence** (SQLite storage adapter), and **client/server agreement** (the `EDIT`/`APPLY` contract).

### Build order

1. Server dependencies (`axum`, `tokio`, `tower-http`, `sqlx` with `sqlite`, `uuid`, `chrono`, `serde`, `async-trait`, `thiserror`).
2. Storage adapter trait + SQLite implementation (snapshot model, per `data-layer.md`), tested against an in-memory database.
3. Dev auth: inject a fixed `Principal` from environment (same boundary OIDC will later use).
4. HTTP + WebSocket: serve the client build, upgrade `/ws`, implement the documented 8-byte binary frame + JSON payload.
5. Protocol skeleton: `HELLO` → `WELCOME` → `EDIT` → `APPLY` for a single board.
6. Client: connect, apply `WELCOME` snapshot, render elements, send `EDIT` on draw, apply `APPLY`.

### Authentication is deferred

Full OIDC is **out of scope** for this slice. Reasons:

- It is the least-certain, most bureaucratic part (Entra app registration, redirect URIs, session cookies).
- It would block the core loop.

Structure so it is additive: identity is resolved at one boundary, storage access checks are keyed on a stable **user id** (`(issuer, subject)` concept from `auth/oidc.md`), and a **dev auth mode** supplies a fixed identity. Swapping the dev stub for OIDC later is "resolve identity → same user id", not a rewrite.

## Consequences

- The three hard parts are de-risked in one path before any breadth.
- OIDC, invitation links, collaboration, export adapters (Excalidraw/draw.io), freehand, and presence are clean follow-ups that do not block the slice.
- Decisions locked during the slice: introduce `uuid` + `chrono` into the model (replacing `String` ids/timestamps); use `sqlx` so the same adapter code targets SQLite now and Postgres later.
- Per-board concurrent edits are serialized by an in-memory authoritative copy during the slice; multi-instance fanout remains a documented future ADR.

## Out of scope (explicit follow-ups)

- OIDC / Entra ID sign-in and session cookies.
- Invitation links and collaborator management UI.
- Excalidraw / draw.io export adapters.
- Freehand strokes.
- Presence / cursors.
- Move up/down and grouping UI (the format supports them; the slice ignores them).
