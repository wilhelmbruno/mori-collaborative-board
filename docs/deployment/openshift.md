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
| Replicas | 1 for local/single-instance; 2+ with Postgres + `MORI_REDIS_URL` | Distributed mode (ADR-0014) serializes edits in Postgres and shares fanout/presence over Redis/Valkey. SQLite remains single-replica only. |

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

**To raise the ceiling:** debounce/batch persistence or an append-only edit log with periodic checkpoints (`data-layer.md`); run Postgres in production (implemented via `PostgresStorage`); enable distributed mode with Redis/Valkey for multiple replicas (`MORI_REDIS_URL`, ADR-0014). Presence/cursors add throttled fan-out but are cheap.

## TLS and WebSockets

- Terminate TLS at the Route/Ingress; the upstream connection to the pod can stay cleartext (HTTP).
- Ensure the Route/Ingress **allows WebSocket upgrades** and sets sufficient idle/proxy timeouts — otherwise long-lived connections will be dropped.
- OpenShift Routes pass WebSockets through by default, but confirm the annotation/timeout settings on the Ingress controller.

## OIDC / Entra ID wiring

- Configure the OIDC callback URL (`https://<host>/auth/callback`) in both the Entra ID app registration and the server's runtime configuration.
- Provide the OIDC client id/secret as **Secrets**, not baked into the image or Deployment spec.
- Redirect/hostname (`server_url`-equivalent) must match the public Route hostname.

## Horizontal scaling

- **Single-instance (default, no broker):** leave `MORI_REDIS_URL` unset. In-memory
  rooms, presence, and fanout run in one process; SQLite or Postgres both work.
  Run one replica.
- **Multi-replica (distributed mode):** set `MORI_REDIS_URL` to Redis or Valkey
  (`redis://` or `rediss://`; private network/TLS/auth recommended) and use
  PostgreSQL. Any pod can serve any board; **sticky sessions are not required**.
  See [`../architecture/redis-fanout.md`](../architecture/redis-fanout.md) for
  the component map and message flows.
  - PostgreSQL serializes edits per board (`SELECT ... FOR UPDATE`) and writes
    snapshot + revision + audit atomically.
  - Redis/Valkey fans out `APPLY`, `PRESENCE`, `CURSOR`, and `board_deleted`
    events and stores presence entries with TTLs.
  - Each active board periodically reconciles against `boards.revision`; gaps or
    lost events close local sockets for snapshot resync.
  - Redis/Valkey command or subscriber loss is **fail-closed**: `/readyz` returns
    503, new `/ws` upgrades are rejected, and local sockets close for reconnect;
    the server never falls back to local-only fanout. Recovery is automatic.
- Startup rejects `MORI_REDIS_URL` with SQLite. If you run SQLite on a PVC, use
  `ReadWriteOncePod` (or `strategy: Recreate`) to prevent two pods opening the
  same database file.
- **Rolling updates:** run at least two replicas with RollingUpdate
  `maxUnavailable: 0`, `maxSurge: 1`, and a PodDisruptionBudget (e.g.
  `minAvailable: 1`). On SIGTERM the pod sets `draining` (readiness 503 and new
  `/ws` rejections), waits `MORI_DRAIN_DELAY_SECS` (default 5) for endpoint
  removal, then closes existing sockets (normal reconnectable close) and exits
  with `MORI_SHUTDOWN_GRACE_SECS` (default 5) as an upper bound. Set
  `terminationGracePeriodSeconds` comfortably above
  `drain delay + shutdown grace + Slack` (e.g. 30s). Clients reconnect with
  backoff to healthy pods, receive a fresh `WELCOME` snapshot, and replay outbox
  edits; committed edits are never lost by the drain.
- **Readiness/liveness:** `/healthz` is process liveness; `/readyz` requires
  storage health, healthy hub (Redis command + subscriber in distributed mode),
  and not draining. `MORI_RECONCILE_SECS` (default 30) bounds reconciliation;
  `MORI_REDIS_PRESENCE_TTL_SECS` (75), `MORI_REDIS_GAP_TIMEOUT_MS` (2000), and
  `MORI_REDIS_COMMAND_TIMEOUT_MS` (2000) are optional tuning values.
- **Database migrations:** still run `/app/mori migrate` as a pre-deploy Job
  before rolling pods; use expand→migrate→contract so old/new pods coexist.

## Configuration

Runtime configuration should come from environment variables (natural fit for Kubernetes/OpenShift), consumed by the server. Key variables:

| Variable | Purpose |
|---|---|
| `MORI_OIDC_CLIENT_ID` / `MORI_OIDC_CLIENT_SECRET` | OIDC client credentials |
| `MORI_OIDC_ISSUER_URL` | OIDC provider issuer (discovery) |
| `MORI_PUBLIC_URL` | Public base URL (for redirects/cookies) |
| `MORI_DATABASE_URL` | Durable store connection string (`postgres://…` or `sqlite://…`; distributed mode requires PostgreSQL) |
| `MORI_REDIS_URL` | Optional Redis/Valkey URL enabling multi-replica fanout (`redis://` or `rediss://`) |
| `MORI_LOG_FORMAT` | `text` (default) or `json` for structured stdout logs |
| `MORI_DRAIN_DELAY_SECS` / `MORI_RECONCILE_SECS` / `MORI_SHUTDOWN_GRACE_SECS` | Drain wait before closing sockets (`5`), board reconciliation interval (`30`), graceful-shutdown upper bound (`5`) |
| `MORI_REDIS_PRESENCE_TTL_SECS` / `MORI_REDIS_GAP_TIMEOUT_MS` / `MORI_REDIS_COMMAND_TIMEOUT_MS` | Presence TTL (`75`), unresolved seq gap timeout (`2000`), Redis command timeout (`2000`) |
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

- Emit structured logs (JSON) to stdout so OpenShift logging can capture them: set `MORI_LOG_FORMAT=json` (default is human-readable `text`).
- Prometheus-style metrics (HTTP/WS connection counts, active sessions, message throughput) are deferred and tracked in [`BACKLOG.md`](../../BACKLOG.md).
