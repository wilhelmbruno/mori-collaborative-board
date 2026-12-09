# ADR-0009: Invitation Links as Signed, Expiring Capabilities

- **Status:** Accepted
- **Date:** 2026-12-09

## Context

Boards are personal by default: only the owner can see or edit them. We need a low-friction way for an owner to share a board with specific people **without** an admin directory, email delivery, or a user-search feature. The recipient must still authenticate so that collaboration is anchored to a stable identity, and the owner must be able to stop sharing later.

An invitation link is the simplest fit: the owner shares a capability (the link) out of band, and possession plus authentication grants collaboration.

## Decision

- The **owner** mints a link via `POST /api/boards/:id/invites`. The server returns an absolute URL of the form `<public-base>/invite/<token>` and its expiry.
- The token is an **HMAC-SHA256-signed JSON payload** (the same signer primitive as sessions, with a **domain-separated key** derived from `MORI_SESSION_SECRET`). Fields: `kind`, `boardId`, `role`, `epoch`, `iat`, `exp`.
  - `kind: "invite"` distinguishes it from a session token.
  - `role` is `collaborator` today; the field leaves room for read-only roles.
  - `epoch` is the board's current invitation epoch (see revocation).
  - Links expire after **7 days**.
- The recipient opens the deep link (`/invite/<token>`) and, after authenticating, the SPA calls `POST /api/invites/accept { token }`. The server verifies signature, kind, expiry, role, that the board exists, and that the token's epoch matches the board. It then adds the caller as a collaborator (idempotent) and returns the board id.
  - The owner following their own link is a no-op.
- **Revocation is board-wide:** `DELETE /api/boards/:id/invites` increments the board's invitation epoch. Every token minted with an older epoch is rejected. Existing collaborators are **not** removed.
- Only the owner may mint or revoke (collaborators get `403`; non-members get `404`).
- Deep links must survive login. The OIDC flow accepts a `returnTo` local path, stores it in the signed login state cookie, and redirects there after the callback. Only local absolute paths are allowed (no scheme, no `//`, no backslashes) to prevent open redirects.

## Consequences

- **Stateless tokens:** no per-invite database row, no cleanup job. Revocation invalidates *all* links for a board, not an individual link; if per-link revocation is needed later, add a token id plus a revocation table.
- **Multi-use capability:** a link works repeatedly until expiry or epoch bump. Treat it as a secret.
- **Bearer + identity:** possessing the link is necessary but not sufficient — the recipient must authenticate, so edits remain attributable to a real user and the normal server-side authorization applies.
- **Revocation scope:** bumping the epoch does not remove collaborators who already joined; collaborator removal is a separate (future) operation.
- **URL exposure:** the token appears in URLs (browser history, referrers, logs). It is short-lived and board-scoped. A future hardening step is a one-time exchange for a server-side invite id.
- **Production config:** set `MORI_PUBLIC_URL` so links are generated with the correct public origin. Without it, the server falls back to the request `Host`/`X-Forwarded-*` headers (fine for dev; configure explicitly in production).

See `../auth/oidc.md` (Invitation links, returnTo) and `../architecture/data-layer.md` (collaborator + invite epoch tables).
