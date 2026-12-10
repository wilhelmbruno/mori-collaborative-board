# ADR-0010: Client-Side, Per-User Undo History

- **Status:** Accepted
- **Date:** 2026-12-10

## Context

Editing needs undo (**Cmd/Ctrl+Z**), with a history that is not artificially capped. The board is collaborative and the server is authoritative for element state:

- Every local change is applied optimistically, sent as an `EDIT`, and echoed to all peers as `APPLY` with a per-board sequence number.
- Boards can have several simultaneous editors, each with their own intent.

Two broad designs were possible:

1. **Server-side undo.** Keep an edit log and inverse edits per connection, and let `UNDO` enqueue the inverse through the authoritative path.
2. **Client-side undo.** Keep the history in the browser and replay the user's inverse edits as ordinary edits.

## Decision

- **Undo is client-side and per user.** The browser keeps a stack of *reverse patches*, newest last, with no length cap (bounded only by memory for the life of the page). Reloading the page, or receiving a fresh `WELCOME` snapshot, starts a new history.
- A reverse patch is captured by **checkpointing** the board's element array before an action and **committing** it after:
  - `restore` — elements as they were before the action (re-upserted on undo),
  - `created` — ids the action introduced (deleted on undo),
  - `order` — the z-order the user saw before the action.
- Elements are treated as **immutable** (mutations replace the object), so a checkpoint is a shallow copy of the array. History memory is therefore one id list per action plus the elements that actually changed, which is what makes an unbounded buffer practical.
- Undo replays the inverse **through the normal edit path** (`upsert_element`, `delete_element`, `set_order`), so the server stays authoritative, peers converge, and undo is visible to collaborators like any other edit.
- Remote edits are never undone. If a peer changed the same element in the meantime, the undo wins (last writer); ids that a peer deleted are simply skipped when rebuilding the order.
- A new edit op, **`set_order { ids }`**, was added to the wire protocol. It orders the listed elements among the z-order slots they already occupy, leaving unlisted ids (e.g. added by a peer) untouched. Undo uses it because `reorder` can only express "front"/"back" and re-adding a deleted element otherwise appends it on top.
- **Redo is not implemented.** The reverse-patch format leaves room for it, but it was not requested and would need a forward patch recorded alongside.

## Consequences

- **Per-user semantics.** Pressing Cmd+Z undoes *your* last action, never a collaborator's — matching what users expect from a shared document.
- **Optimistic, possibly stale.** Undo assumes the board is close to the state you saw. Concurrent edits to the same elements are last-writer-wins, with no conflict UI.
- **Protocol growth.** `set_order` is an additive JSON edit op; clients that never send it are unaffected, and older server builds reject it with the usual error frame. It is also a prerequisite for any future "layer/arrange" UI.
- **Memory.** The stack is unbounded by design. Each entry holds an id list proportional to board size plus the changed elements; very long sessions on very large boards will grow memory. A cap or compacting scheme can be added later without changing the model.
- **Checkpoints are explicit.** Every local mutation site must checkpoint before mutating and commit after (gestures checkpoint on pointer-down and commit on pointer-up). A missing pair means that action is not undoable; the canvas keeps all such sites together and `commitCheckpoint` discards no-op actions.
- **Selection is not part of history.** Undo never restores a selection, only document state.

See `../architecture/protocol.md` (Edits and ordering), `../architecture/client-technology.md` (UX direction), and `client/src/undo.ts`.
