# Backlog — deferred and trigger-gated work

This file records work we have deliberately decided **not** to build yet. Each
entry keeps the same gate: *what* it is, *why* it is deferred, *what would
trigger* us to start it, and *what has to exist first*.

It is not a wish list. New features are added here only when a concrete need or
trigger arises, not speculatively. Items move out of this file only when we
consciously pull them forward: write an ADR (if they change architecture or
security), implement, and note them in `CHANGELOG.md`. Items we are actively
building live in `CHANGELOG.md` and the architecture docs, not here.

## Deferred and trigger-gated items

| Item | Why deferred | Start when |
|---|---|---|
| **Freehand / brush** | Text and vector shapes cover the product; freehand would pull in a compact encoding, renderer, hit-testing and lossy export work | Users ask for sketching, or we have spare protocol/format budget |
| **Remote MCP endpoint** | A network-facing MCP endpoint has a much larger security surface than the local stdio adapter | Hosted agents must attach without a local install |
| **Excalidraw export** | draw.io, native JSON and PNG cover sharing out of Mori; Excalidraw's mapping and fidelity policy need their own work | Users or integrations need `.excalidraw` output (see below) |
| **Excalidraw import** | Sharing out is covered by draw.io/native JSON/PNG; import needs a careful, lossy mapping | Users need to migrate existing `.excalidraw` files in |
| **draw.io import** | Lowest value and highest mapping cost of the import targets | Enterprise migration demand justifies the bridge |
| **Example Kubernetes manifests** | `openshift.md` and ADR-0014 document the multi-replica topology; checked-in manifests add deployment surface and force platform/secret/provisioning choices | Users want a copyable multi-replica deployment reference instead of prose guidance |
| **Prometheus metrics** | Structured logs and `/readyz` cover the ~20-session target; metrics add endpoint/auth, label-cardinality and dashboard maintenance work | Operators need dashboards, SLOs, or alerting for multi-replica deployments |
| **Append-only edit log (CRDT path)** | Current snapshot + `board_edits` audit suffices at the ~20-session target; the substrate choice belongs with the future CRDT ADR | Offline/CRDT convergence or multi-replica ordering becomes a requirement — preferred path to an op-based CRDT (see below) |
| **CRDT / offline support** | Changes the document model, persistence, protocol and undo semantics; the authoritative single-writer model is simpler and sufficient at this scale | Offline editing or multi-replica convergence becomes a product requirement (see the detailed note below) |

## Freehand / brush

**What.** A freehand stroke tool. The board format already reserves a `freehand`
element (`points`), and the wire protocol already reserves a compact
numeric-pair encoding (`[x0,y0,x1,y1,…]`) for point-heavy payloads.

**Why deferred.** The product is a diagramming/whiteboard surface, not a
sketching app; text plus the existing vector shapes cover the use cases we have.
Doing freehand well means smoothing/decimation, pressure or width variation,
hit-testing, undo, and an honest answer for export (draw.io/Excalidraw freehand
is lossy) — a lot of surface for a feature nobody has asked for yet.

**Prerequisites.** A decision on the compact encoding and smoothing model, a
renderer that does not make the canvas path heavy, exporter mapping (or an
explicit “freehand is dropped on export” rule), and format/protocol versioning.

**References.** `docs/architecture/board-format.md` (§ `freehand`),
`docs/architecture/protocol.md` (§ Compactness notes).

## Remote MCP endpoint

**What.** Serve MCP over Streamable HTTP so a hosted agent can attach to a board
without installing `mori-mcp` locally. The current adapter speaks stdio on the
agent host and uses a user-scoped API token.

**Why deferred.** A network-facing MCP endpoint must handle token transport,
per-token board scoping, rate limiting, audit, egress/SSRF controls and
multi-tenant isolation. The stdio adapter already gives users agent access
through the same authoritative edit path; exposing an endpoint multiplies the
attack surface before we need it.

**Prerequisites.** Agent token rate limiting and per-edit attribution
(implemented), an audit story, TLS/ingress hardening, and an ADR that defines
the trust boundary between Mori and the agent host.

**References.** `docs/architecture/agent-integration.md` (§ Remote MCP).

## Excalidraw export

**What.** Emit an `.excalidraw` JSON file from the native board model. Today the
client exports PNG, draw.io XML and native JSON; the Excalidraw exporter was
described in early design docs but never implemented.

**Why deferred.** Sharing out of Mori is covered by draw.io (editable
diagrams.net XML), native JSON and PNG. A faithful Excalidraw export has to map
Mori's container labels to Excalidraw's `containerId`/`boundElements` model,
groups to `groupIds`, rotation to `angle`, and emit Excalidraw's required
defaults (`roughness`, `seed`, `fillStyle`, `strokeStyle`, `version`,
`versionNonce`, `isDeleted`, `updated`, `link`, `locked`). That is a bounded
adapter, but it is not needed yet.

**Start when.** Users or integrations need `.excalidraw` output specifically
(not just an editable diagram).

**Prerequisites.** A written mapping table (including freehand policy —
freehand itself is deferred and currently has no exporter mapping), a policy for
unrepresentable fields, validation of the generated document, and round-trip
tests against representative drawings.

**References.** `docs/architecture/board-format.md` (§ Export mapping notes),
`docs/architecture/data-layer.md` (§ Export targets).

## Excalidraw import

**What.** Read an `.excalidraw` file into Mori's native format. Import is the
reverse mapping of Excalidraw export (itself deferred; see above).

**Why deferred.** Sharing out of Mori is covered by draw.io/native JSON/PNG.
Import has to deal with Excalidraw's container-text model
(`containerId`/`boundElements`), group ids, bindings, roughness/seed and fields
Mori does not model. A sloppy import is worse than none.

**Prerequisites.** A written mapping table in both directions, a policy for
unrepresentable fields (drop vs approximate), validation of untrusted files, and
round-trip tests against representative drawings.

**References.** `docs/architecture/data-layer.md` (§ Export targets),
`docs/architecture/board-format.md` (§ Export mapping notes).

## draw.io import

**What.** Read mxGraph XML (`.drawio`) into Mori.

**Why deferred.** draw.io's model is broader and quirkier than Mori's; the
mapping is lossy and the demand is lower than for Excalidraw. Export covers the
common “hand the diagram to a draw.io user” case.

**Prerequisites.** Same as Excalidraw import, plus a decision on how much of the
mxGraph style model to approximate.

**References.** `docs/architecture/data-layer.md` (§ Export targets).

## Example Kubernetes manifests

**What.** Checked-in, commented example manifests (plain YAML, Kustomize, or
Helm) for a production-shaped multi-replica Mori deployment: Deployment using
`/healthz` and `/readyz`, RollingUpdate `maxUnavailable: 0` / `maxSurge: 1`,
PodDisruptionBudget, probes and `terminationGracePeriodSeconds` above
`MORI_DRAIN_DELAY_SECS` + `MORI_SHUTDOWN_GRACE_SECS`, PostgreSQL and
Redis/Valkey wiring (`MORI_REDIS_URL`), ConfigMap/Secret, migration Job, and
Service plus Ingress or OpenShift Route.

**Why deferred.** `docs/deployment/openshift.md`, `environments.md`, and
ADR-0014 already document the topology, env vars, probes, and rolling-update
guidance, while Docker Compose covers local evaluation. Maintaining manifests
adds deployment surface and requires decisions about target platform, secret
handling, and database/broker provisioning.

**Start when.** Users need a copyable multi-replica starting point rather than
prose guidance, or we want a cluster example to exercise rolling updates and
fail-closed readiness.

**Prerequisites.** Decide plain YAML vs Kustomize/Helm and OpenShift vs vanilla
Kubernetes, secret/credential handling, PostgreSQL and Redis/Valkey provisioning
expectations, image digest/GitOps handoff per ADR-0013, and a dry-run or
kind/cluster smoke test covering `/readyz` and drain.

**References.** `docs/deployment/openshift.md`,
`docs/deployment/environments.md`,
`docs/decisions/adr-0014-redis-fanout.md`, `docs/deployment/image.md`,
`docs/deployment/docker-compose.md`.

## Prometheus metrics

**What.** Expose a Prometheus scrape endpoint (for example `/metrics`) with
baseline HTTP/WebSocket connection counts, active boards and sessions,
edit/message throughput, and distributed-mode fanout failure/recovery counters.
Keep `/healthz` and `/readyz` for probes.

**Why deferred.** Structured logs (`MORI_LOG_FORMAT=json`) and readiness
endpoints cover the ~20-session baseline. Adding metrics introduces a new
server surface, scrape/auth and network-policy decisions, label-cardinality
limits, and dashboard/alert maintenance before they are needed.

**Start when.** Operators need dashboards, SLOs, or alerting for multi-replica
deployments, or the capacity target grows beyond the current baseline.

**Prerequisites.** Choose the exporter crate and output format, decide whether
the endpoint is internal-only or authenticated, define bounded label sets, and
settle which HTTP/WS/fanout/reconciliation signals to expose.

**References.** `docs/deployment/openshift.md` (§ Observability),
`docs/decisions/adr-0014-redis-fanout.md`,
`docs/superpowers/specs/2026-12-30-redis-fanout-design.md` (§ Non-goals).

## Append-only edit log (CRDT path)

**What.** Persist each accepted edit as an ordered operation row per board
(board id, seq, operation, payload) and reconstruct boards by replaying the log
with periodic snapshot checkpoints. The existing `board_edits` audit table
records attribution for accepted edits, but is retention-pruned and is not a
replayable board log.

**Why deferred.** The snapshot model plus the attributed `board_edits` audit
meets the ~20-session target with a simpler read/write path. An operation log
would add replay/compaction, event-schema versioning, checkpoints and a new
consistency model for partial persistence and history. The product owner has
decided this is the **preferred path to a future op-based CRDT** — not an
optional audit-only change — so it is tracked here rather than as an open
question.

**Start when.** Offline editing or multi-replica convergence becomes a
requirement (the CRDT trigger), or partial persistence/replay history is needed
before then.

**Prerequisites.** An ADR defining the consistency and ordering model; an
operation/event schema with versioning; replay + snapshot compaction with
tests; retention/pruning rules; interaction with undo/redo and the existing
audit log; a plan for migrating existing snapshot boards.

**References.** `docs/architecture/data-layer.md` (§ Representing a drawing,
§ Migrations), the CRDT note below, `docs/decisions/adr-0012-batched-edits-audit-throttling.md`.

## CRDT / offline support (detailed note)

### Why this is interesting

Today Mori is **server-authoritative with one writer per board**: a client applies
an edit optimistically, the server serializes it against the board, persists the
snapshot and broadcasts the result. Within a board, competing changes resolve
last-writer-wins; clients reconnect to a fresh snapshot; undo is a per-user patch
replay. That is easy to reason about and meets the ~20-session target.

A CRDT (conflict-free replicated data type) would let replicas — including a
disconnected browser — apply edits independently and **converge deterministically**
when they meet. Concretely it would buy:

- **Offline editing**: work on a board with no connection, reconcile on reconnect.
- **Multi-replica writes**: several server replicas (or regions) accept edits
  without a single serialization point, which is the deeper version of the Redis
  fan-out story.
- **Better concurrent collaboration**: no lost updates when two people move or
  relabel the same element, and a principled model for concurrent text and
  structural edits (grouping, z-order).

### What it would change

- **Document model.** Elements already have stable ids, which is the foundation.
  Each mutable field or operation needs causality metadata (Lamport/vector clocks
  or an operation log), deletes need tombstones, and text labels need a sequence
  CRDT (RGA/YATA-style) rather than a string field.
- **Protocol.** Edits become operations with enough metadata to merge, not just
  “here is the new element”. Idempotency and out-of-order delivery must be
  handled by design.
- **Storage.** Either persist CRDT state (snapshots) or the operation history —
  see the next section.
- **Undo.** Today's snapshot-patch history does not translate. Undo has to become
  “apply the inverse operation” (ideally intent-preserving, so undoing a move
  does not resurrect a concurrent edit). This is the most underestimated part.
- **Testing.** Convergence/property tests, offline/reconnect simulations,
  multi-replica tests, and fuzzing of concurrent operations.

Access control does **not** change: the server still authorizes every operation.
Presence stays ephemeral. This is not peer-to-peer.

### Relationship to the append-only edit log

They are **related but not the same feature**, and neither strictly requires the
other. There are two independent axes:

|  | Snapshot persistence (today) | Append-only operation log |
|---|---|---|
| **Server-authoritative ordering** | Simple, current model; no offline merge | Durable history/audit/replay and partial persistence, but still no merging of divergent histories |
| **CRDT convergence** | State-based CRDT (merge whole states); workable, but loses operation history | Op-based CRDT; the log is the natural substrate for merge and replay |

So:

- An **append-only edit log is useful on its own** — replay/debugging and more
  efficient partial persistence — even if we never adopt a CRDT.
- A **CRDT does not have to use a log** (state-based CRDTs merge snapshots), but
  the clean, op-based design does. The append-only edit log is therefore the
  **preferred way to implement a future CRDT**, and is tracked in this backlog
  (see **Append-only edit log** above). If we pick the op-based design, the log
  is a prerequisite, not an optional extra.

### Options (for the future ADR, not a commitment)

1. **Offline draft, merged on reconnect.** Keep the authoritative server; let a
   client hold a CRDT document locally while offline and merge its delta when it
   reconnects. Smallest change, keeps ordering authority, gets offline editing.
2. **Full CRDT document, server as relay + persistence.** Use an established
   library (Yjs/Automerge-style) for the board document; the server relays
   operations, authorizes, persists and snapshots. Best convergence and
   multi-replica story, largest change to protocol, storage and undo.
3. **Stay authoritative.** No CRDT; keep last-writer-wins. Correct unless offline
   or multi-writer convergence becomes a requirement.

Recommendation for when we start: write the ADR first, adopt the append-only
edit log (the preferred op-log substrate tracked above), spike option 1 or 2
with an existing library before committing to a hand-rolled CRDT, and start with
shapes and connectors — **not** text labels, which are the hardest part.

### Prerequisites before any code

- An accepted ADR defining the consistency model and what “offline” means.
- Adopt the append-only edit log (preferred CRDT path, tracked above) instead of
  CRDT snapshots.
- A text/label model that can grow into a sequence CRDT.
- A board-format and protocol version bump plan, and a server-before-client
  upgrade story.
- A new undo design (inverse operations), with tests that cover concurrent edits.

## Not in this file

Items that previously appeared here and have shipped include batched agent
edits, per-edit attribution and the audit log, agent token rate limiting,
backup/restore, the published board JSON Schema, and optional Redis/Valkey
multi-replica fanout (ADR-0014). New deferred work belongs in the sections
above, gated by a concrete need or trigger.

CI/CD is intentionally **not** tracked here. GitHub Actions is the first runner
adapter; the delivery model is documented in
[`docs/decisions/adr-0013-delivery-model.md`](docs/decisions/adr-0013-delivery-model.md),
with environment/GitOps details in `docs/deployment/environments.md` and the
security/dependency policy in `docs/deployment/security-and-dependencies.md`.
The pipeline itself lives in `docs/deployment/ci-cd.md`.
