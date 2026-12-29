# Deployment on Kubernetes / OpenShift

This document describes how Mori is deployed on Kubernetes, targeting OpenShift.

## Deployment shape

Mori is intentionally small-footprint and stateless in the "hot" path:

- A single **Deployment** running one container (the combined server + client image — see `image.md`).
- A **Service** exposing the server's HTTP/WebSocket port.
- An **Ingress** (or OpenShift **Route**) for TLS termination and the public hostname.
- A **PostgreSQL** service/instance for durable board state (SQLite is only for local/dev).

> For a local deployment of exactly this shape (single image + Postgres), see `docker-compose.md`. For the acceptance/production promotion model (digest-based GitOps with ArgoCD), see `environments.md`.

```mermaid
flowchart LR
    Route["OpenShift Route (TLS)"] --> Svc["Service"]
    Svc --> Pod["Mori pod (server + client)"]
    Pod --> PVC["PVC / DB (durable state)"]
```

## Resource sizing (initial target: ~20 sessions)

These are **starting values**, not limits — the code does not cap concurrency. Tune based on observed usage.

| Resource | Starting value | Rationale |
|---|---|---|
| CPU request | 250m | Idle server + fanout at low session count is light |
| CPU limit | 1 | Headroom for bursts; fanout is I/O-bound, not CPU-bound |
| Memory request | 256Mi | In-memory board/session state at ~20 sessions |
| Memory limit | 1Gi | Leave room before OOM; adjust after profiling |
| Replicas | 1 | SQLite is single-writer; per-board rooms/presence are in memory. Multiple replicas require Postgres + shared fanout/sticky sessions. |

> These are deliberately conservative. Measure WebSocket fanout cost and per-session memory, then right-size. See "Horizontal scaling" below.

### Expected capacity (estimate, unmeasured)

Engineering estimates for a **single server pod** — not benchmark results; validate with a load test before relying on them.

| Scenario | Comfortable range |
|---|---|
| Idle / lightly-active WebSocket sessions | ~1,000–3,000 connections |
| Active sessions, **Postgres**, small–medium boards | ~100–300 |
| Active sessions, **SQLite** (dev only), small boards | ~20–50 |
| Heavy simultaneous editing of a few **large** boards | substantially fewer (per-board single writer) |

**Why the spread:** holding WebSocket connections and fanning out small JSON frames is cheap for tokio/axum. The dominant cost is **persistence**: each `EDIT` currently serializes the *whole* board and writes it while holding the per-board lock (`server/src/ws.rs`). That makes write cost O(board size) per edit, serialized per board; SQLite additionally serializes all writes globally (dev only), whereas Postgres parallelizes across boards.

**To raise the ceiling:** debounce/batch persistence or an append-only edit log with periodic checkpoints (`data-layer.md`); move the DB write off the room lock; run Postgres in production (implemented via `PostgresStorage`); then scale horizontally (sticky sessions or shared per-board state). Presence/cursors add throttled fan-out but are cheap.

## TLS and WebSockets

- Terminate TLS at the Route/Ingress; the upstream connection to the pod can stay cleartext (HTTP).
- Ensure the Route/Ingress **allows WebSocket upgrades** and sets sufficient idle/proxy timeouts — otherwise long-lived connections will be dropped.
- OpenShift Routes pass WebSockets through by default, but confirm the annotation/timeout settings on the Ingress controller.

## OIDC / Entra ID wiring

- Configure the OIDC callback URL (`https://<host>/auth/callback`) in both the Entra ID app registration and the server's runtime configuration.
- Provide the OIDC client id/secret as **Secrets**, not baked into the image or Deployment spec.
- Redirect/hostname (`server_url`-equivalent) must match the public Route hostname.

## Horizontal scaling

- The server maintains per-board in-memory state (active peers, ordering, presence), so the initial deployment is a **single replica** regardless of the database.
- Postgres removes the SQLite single-writer constraint, but cross-pod fanout is still missing. To scale horizontally later:
  - use **sticky sessions** so collaborators on the same board land on the same pod, **or**
  - move per-board ordering/state into a shared store (Redis or the database) so any pod can serve any board.
- This is an explicit future decision; do not assume it is solved until documented in an ADR.
- If you run SQLite on a PVC, use `ReadWriteOncePod` (or `strategy: Recreate`) to prevent two pods opening the same database file.

## Configuration

Runtime configuration should come from environment variables (natural fit for Kubernetes/OpenShift), consumed by the server. Key variables:

| Variable | Purpose |
|---|---|
| `MORI_OIDC_CLIENT_ID` / `MORI_OIDC_CLIENT_SECRET` | OIDC client credentials |
| `MORI_OIDC_ISSUER_URL` | OIDC provider issuer (discovery) |
| `MORI_PUBLIC_URL` | Public base URL (for redirects/cookies) |
| `MORI_DATABASE_URL` | Durable store connection string (`postgres://…` or `sqlite://…`) |
| `MORI_SESSION_SECRET` | Secret for signing session cookies and invite tokens |
| `MORI_AUTH_MODE` | `oidc` in production (`dev` is refused when `MORI_ENV=production`) |
| `MORI_ENV` | Set to `production` to guard against dev auth |
| `MORI_AGENT_EDITS_PER_SEC` / `MORI_AGENT_EDIT_BURST` | Per-token agent edit throttle (default `20`/`40`; `0` disables) |
| `MORI_AUDIT_RETENTION_DAYS` | Audit-log retention in days (default `90`; `0` keeps forever) |

## Database migrations

Run `/app/mori migrate` in a pre-deploy Job (or an init step) before rolling a new
Deployment; application pods only verify that migrations are applied and refuse
to start otherwise. Use expand → migrate → contract migrations so old and new
pods can coexist during a rollout, and confirm a fresh backup before a
schema-changing release (see [`backup.md`](backup.md)).

## Health and readiness

- **Liveness:** `/healthz` confirms the process is up.
- **Readiness:** `/readyz` checks the storage adapter (`SELECT 1`).
- WebSocket endpoints are not required for readiness; use the HTTP health paths.
- Use HTTP probes only — the distroless runtime has no shell for exec probes.

## WebSocket health

- The server sends keepalive PINGs every 30 s and closes connections idle for 75 s.
- Ensure the Route/Ingress idle timeout is comfortably above that window.
- Clients reconnect with exponential backoff and resync via `WELCOME`.

## Before production

- Consider retrying OIDC discovery at startup; a transient IdP outage currently
  crashloops the pod.
- Confirm the Route/Ingress timeout accommodates the WebSocket keepalive.
- Configure backups and retention using [`backup.md`](backup.md).

Implemented already: client reconnect/backoff, queued offline edits, graceful
shutdown, dependency-aware `/readyz`, security headers, static cache policy,
API 404s, explicit migrations, audit logging and API-token rate limiting.

## Observability

- Emit structured logs (JSON) to stdout so OpenShift logging can capture them.
- Expose Prometheus-style metrics (HTTP/WS connection counts, active sessions, message throughput) for the ~20-session baseline.
