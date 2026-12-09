# ADR-0005: Agent Integration via an MCP Adapter

- **Status:** Accepted (implemented as the `mcp/` stdio adapter)
- **Date:** 2026-12-08

## Context

Users want to attach their own AI agent to a board so it can help draw. We evaluated Model Context Protocol (MCP) as the integration mechanism.

MCP is a good fit for letting an AI host **discover and call tools** exposed by a server, and for exposing board state as **resources**. It is *not* a real-time collaboration or push protocol — live co-editing, presence, and cursors are Mori's own WebSocket protocol's job.

## Decision

- Implement agent support as a **separate MCP server adapter** (`mori-mcp`), not inside the core server.
- The adapter speaks **MCP** to the agent host (tools + resources) and **Mori's native WebSocket protocol** to the server, translating each tool call into ordinary `EDIT`s.
- Authenticate the adapter with a **user-scoped API token** (personal access token), so the agent acts **as the user** under the same server-side access rules — never as a privileged or separate principal.
- Keep MCP out of the core server so the tight product protocol does not become coupled to an evolving external spec.
- Start with the **stdio** transport; add a remote (Streamable-HTTP) endpoint later if hosted agents need it.
- Extend the wire protocol additively when needed: `Reorder` (z-order) and `SetGroup` (grouping) — implemented as additive `Edit` variants that need no version bump.

## Consequences

- Agents contribute through the same authoritative edit path (ordering, access control, fanout) as human collaborators — consistent and secure by construction.
- The core server stays lean and protocol-focused; MCP can evolve independently in the adapter.
- Requires a **non-browser authentication path** (API tokens) alongside OIDC session cookies.
- The board's clean, vector-first JSON format is a genuine asset: agents reason over and edit it directly (and it still exports to Excalidraw/draw.io per `board-format.md`).
- Agent-originated edits should be auditable and rate-limited by token.

## Implementation (current)

- **Adapter:** `mcp/` is a Node/TypeScript stdio server using the official MCP SDK (`@modelcontextprotocol/sdk`) plus `ws`. It exposes tools/resources and bridges edits over Mori's native WebSocket protocol.
- **API tokens:** `POST /api/tokens` (browser session only) mints `mori_pat_…` tokens. Only a SHA-256 hash is stored; the plaintext is returned once. Tokens can be **board-scoped** and **expiring** (default 30 days), and are revocable via `DELETE /api/tokens/:id`. Bearer tokens authenticate both REST and the WebSocket upgrade. A token cannot mint other tokens or invites, accept invites, or create boards outside its scope.
- **Board selection:** the adapter resolves a board from (in order) a tool's `boardId` argument, the board selected with `use_board`/`create_board`, or `MORI_BOARD_ID`. `list_boards` drives discovery; a board-scoped token conveniently lists exactly one board.
- **Edit correlation:** the adapter keeps one persistent WebSocket per board and serializes edits, awaiting the matching server `APPLY` for each tool call.
- **Tests:** `scripts/mcp-e2e.mjs` boots the server, mints a token, and drives `initialize → tools/list → tools/call → resources/read` over stdio.

See `../architecture/agent-integration.md` for the MCP surface, tool mapping, transports, and security notes.
