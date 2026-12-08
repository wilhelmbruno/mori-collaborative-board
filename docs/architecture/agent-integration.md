# Agent Integration (MCP)

This document describes how a user can attach their own **AI agent** to Mori so it can contribute to a drawing, and evaluates **Model Context Protocol (MCP)** as the integration mechanism.

## Use case

A user wants their AI agent (an LLM host such as an IDE assistant, Claude Desktop, or a custom agent) to participate in a board — for example: "diagram this architecture", "add a text note here", "lay out these boxes in a grid". The agent should be able to **read** board state and **make edits**, acting **as the user**.

## Is MCP a good fit?

**Yes — for the agent→board action surface.** MCP is designed exactly for letting an AI host discover and call tools exposed by a server. Exposing Mori board operations as MCP **tools** (and board state as **resources**) is a natural, standards-based way for agents to attach, and it gives broad compatibility across hosts for free.

**But MCP is not, by itself, a real-time collaboration protocol.** MCP is client-driven request/response over the agent's tool calls; it is not a low-latency push channel for live co-editing, presence, or cursors. That remains the job of Mori's native WebSocket protocol (`protocol.md`).

### Conclusion

Implement agent support as an **MCP server adapter** that bridges the two:

- The **agent host** speaks **MCP** to the adapter (tool calls + resource reads).
- The **adapter** authenticates as the user and speaks **Mori's native WebSocket protocol** to the server, translating each tool call into ordinary `EDIT`s.

This reuses the existing authoritative edit path (ordering, access control, fanout) and keeps the core server free of a fast-moving external spec.

```mermaid
flowchart LR
    Agent["AI agent host"] -->|"MCP (stdio / HTTP)"| Adapter["Mori MCP adapter"]
    Adapter -->|"WebSocket (native protocol)\nHELLO / EDIT / APPLY"| Server["Mori server"]
    Server --> Storage[("Boards")]
    Browser["Human collaborator (browser)"] -->|"WebSocket"| Server
```

> Because the adapter is "just another client", an agent's edits appear to humans exactly like a collaborator's: optimistic on the agent side, authoritative via `APPLY`, fanned out to everyone on the board.

## Why an adapter, not MCP in the core

| Option | Verdict |
|---|---|
| **MCP adapter (chosen)** | Clean separation; MCP can evolve independently; can ship as stdio for local agents and (later) as a remote MCP endpoint; core stays lean. |
| MCP embedded in the core server | Couples the tight product protocol to an evolving spec; more surface area and auth complexity in the hot path. |
| Plain REST/OpenAPI "agent API" only | Viable, but loses MCP's standard tool discovery and broad host support. Could be offered in addition later. |

## MCP surface

### Tools (actions → `EDIT`s)

| Tool | Effect | Needs protocol support |
|---|---|---|
| `list_boards` | List boards the user can access | REST (`GET /api/boards`) |
| `get_board` | Read a board snapshot | `WELCOME` / REST get |
| `create_board` | Create a board | REST (`POST /api/boards`) |
| `add_rectangle`, `add_ellipse` | Add a shape | `Edit::UpsertElement` |
| `add_line` | Add a connector (optional arrowheads) | `Edit::UpsertElement` |
| `add_text` | Add a text element | `Edit::UpsertElement` |
| `update_element` | Replace an element by id | `Edit::UpsertElement` |
| `delete_element` | Remove an element | `Edit::DeleteElement` |
| `move_element` | Change geometry | `Edit::UpsertElement` (client-side delta) |
| `bring_to_front` / `send_to_back` | Reorder z-index | `Edit::Reorder` |
| `group` / `ungroup` | Group elements | `Edit::SetGroup` |

> Tools that only mutate existing fields map onto the existing `upsert_element`/`delete_element` ops. Z-order (array reordering) and group creation currently have **no dedicated edit op** — adding them is a small, additive protocol extension (see "Protocol additions").

### Resources (reads)

- `mori://boards` — the user's board list.
- `mori://board/{id}` — a board's full JSON (the native format from `board-format.md`). This lets the agent reason over current state — a real asset, since the board is already clean, vector-first JSON.

### Prompts (optional)

- e.g. `diagram_this` — a canned prompt template that steers the agent to decompose a description into shapes/connectors.

## Identity & authorization

The agent acts **as the user**, never as a separate privileged principal:

- The adapter authenticates with a **user-scoped API token** (a personal access token / PAT), *not* the browser session cookie. See the token model in `../auth/oidc.md`.
- The server applies the **same access rules** to the token as to a browser session: the agent can only see and edit boards the user owns or collaborates on. Personal-by-default is preserved.
- Tokens are user-revocable and optionally board-scoped and/or expiring.
- Agent actions are **attributable** (token id + user) for audit and debugging.
- Optional future control: a per-board "allow agent access" flag, defaulting to the owner's choice.

## Concurrency & consistency

- The adapter is an ordinary WebSocket client. Its edits go through the **same server-authoritative, single-writer-per-board** path: send `EDIT`, receive `APPLY`, persist, fan out.
- Two adapter modes:
  - **Per-call connection** (simplest): open a session, apply one `EDIT`, await `APPLY`, close. Fine for discrete tool calls.
  - **Persistent session** (recommended once stateful): keep a per-board session open while the agent is active, subscribing to `APPLY` so the agent always reasons over fresh state.
- No new concurrency model is introduced.

## Transports

- **stdio** (start here): the agent host launches the `mori-mcp` binary; the adapter reads MCP JSON-RPC on stdin/stdout and connects to Mori over WebSocket. Configured via env (`MORI_URL`, `MORI_API_TOKEN`).
- **Remote MCP (later)**: a Streamable-HTTP MCP endpoint so hosted agents can attach without a local install. Larger security surface (token handling, egress); defer until needed.

## Structural edits (implemented)

The protocol's `Edit` enum supports structural changes in addition to element upsert/delete:

- `Reorder { ids, position: "front" | "back" }` — stable-partition the elements array to move the given ids to the front (end) or back (start) of z-order.
- `SetGroup { ids, groupId: string | null }` — set or clear `groupId` on the given elements; the server keeps the board's `groups` list consistent (adds on set, prunes empty groups on clear).

Both are additive variants on the existing `op`-tagged `Edit` enum and require no protocol version bump.

## Non-goals

- The agent is **not** a separate user with independent access; it borrows the user's identity and permissions.
- MCP is **not** used for real-time cursor/presence streaming; that stays on the WebSocket protocol.
- The adapter does not bypass server-side authorization or validation — it is a normal client.

## Security & privacy notes

- Board content the agent reads may be sent to the LLM provider by the host — a user/organization privacy decision, outside Mori's boundary.
- Rate-limit and audit agent-initiated edits by token.
- Validate every tool argument server-side (as with any client) before applying an edit; the server remains the source of truth.

## Open questions

- Token issuance UX (web settings page) and scoping granularity (account-wide vs per-board).
- Whether to offer the remote MCP endpoint in the initial phase.
- How aggressively to batch agent edits (a tool call may produce many elements) into one frame.
- Audit log storage and retention.
