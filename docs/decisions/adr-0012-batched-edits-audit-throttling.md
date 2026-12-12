# ADR-0012: Atomic Edit Batches, Attribution, and Agent Throttling

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

An agent tool call can produce a whole diagram: dozens of elements, deletions and reflowed connectors. Sending each element as its own `EDIT` frame made the write path churn — many revisions, many persists, and many broadcasts for what a human sees as **one action**. A browser mid-gesture could also observe a half-applied diagram, and a human's undo would peel the action back one element at a time.

At the same time, agent writes had no attribution beyond `origin: agent`, and no upper bound on edit rate. The backlog called for batched agent edits, per-edit attribution/audit, and token rate limiting.

## Decision

### 1. A `batch` edit is one atomic operation on the wire

- Add an additive `Edit::Batch { edits }` variant (`op: "batch"`). Edits apply in array order.
- The server applies a batch under the board lock, persists **once**, advances `revision` by exactly one, and broadcasts **one** `APPLY` carrying the batch. A failed persist leaves both memory and storage at the previous revision.
- Browsers treat the batch as one logical edit: they apply all inner edits and record one undo entry. Agent edits are already recorded per `APPLY`, so a tool call becomes **one undo step**.
- Batches are capped at 512 primitive edits (nested batches counted recursively). An empty batch is a no-op.
- This is an additive `op` variant; the protocol version does not change.

### 2. The MCP adapter sends one batch per tool call

- `MoriClient.batch` sends the batch; the adapter's `commitEdits` appends attached-connector reflow computed against a **local copy** of the board, so the geometry and the elements it depends on travel together.
- Multi-element paths (`create_diagram`, `add_elements`, moves/aligns/deletes, `persistReflow`) use it. Single-element tools keep their single edit.

### 3. Every accepted edit is audited and attributed

- Add a `board_edits` table (`board_id`, `seq`, `user_id`, `token_id`, `origin`, `op`, `payload`, `created_at`).
- The row is written **in the same transaction** as the board snapshot, so a durable edit always has an attributable log entry. `seq` matches `boards.revision`; a batch is one row with the whole edit as `payload`.
- `token_id` is recorded but not foreign-keyed, so history survives token revocation and revocation never rewrites history.
- Retention: `MORI_AUDIT_RETENTION_DAYS` (default 90; `0` keeps forever). The server prunes expired rows on startup and every six hours.

### 4. Agent edits are throttled per API token

- An in-memory token bucket per token, applied to WebSocket `EDIT` frames only. Defaults: 20 edits/s, burst 40 (`MORI_AGENT_EDITS_PER_SEC`, `MORI_AGENT_EDIT_BURST`; `0` disables).
- An over-budget edit is rejected with an `ERROR` frame and **no revision advances**. The MCP adapter fails the in-flight tool call with the server's message instead of timing out.
- Reads, presence and board metadata are not throttled: an agent legitimately reads the board between writes.
- The limiter is per replica. A global limiter would need the same shared fan-out decision as multi-replica edits (see `BACKLOG.md`).

## Consequences

- **Peers never see a half-applied agent action**, and a human can undo the whole action with one keystroke.
- **Writes cost one persist and one broadcast per tool call**, not one per element. Reflow is included rather than a second round trip.
- **Attribution is durable**: every row names the user and, for agents, the token. The audit log grows with edits; retention keeps it bounded.
- **Rate limiting is loud**, not lossy: the agent gets an error it can act on. A misbehaving token cannot monopolise a board's write path.
- **Upgrade order still matters**: an older server drops the unknown `batch` op (or the adapter's batch), so ship the server before the adapter/client, within one release.
- **Not covered yet:** distributed rate limiting, audit read APIs/export beyond SQL, and audit-driven alerting. Those are follow-ups, not part of this decision.

See `../architecture/protocol.md` (Edit operations), `../architecture/data-layer.md` (audit schema), and `../architecture/agent-integration.md` (adapter behaviour).
