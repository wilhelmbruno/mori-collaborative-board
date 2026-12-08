# ADR-0005: Agent Integration via an MCP Adapter

- **Status:** Proposed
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

See `../architecture/agent-integration.md` for the MCP surface, tool mapping, transports, and security notes.
