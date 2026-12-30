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

### Two surfaces

The adapter exposes two tool sets, chosen with `MORI_MCP_MODE`:

- **`diagram` (default)** — the narrow authoring contract, seven tools: `list_boards`,
  `create_board`, `get_board`, `create_diagram`, `edit_diagram`, `import_mermaid`,
  `set_label`.
  A diagram is authored in **one call from meaning** (labels, edges and named
  containers, no ids or coordinates); the adapter owns layout, sizing, bindings,
  container groups and group identity. The tool list deliberately contains no
  shape primitives, because a weaker model
  picks the literal tool over the intended one.
- **`draw`** — the same tools plus the element primitives and workshop helpers
  below, for touch-ups on an existing board, freeform work, and setup
  (`create_regions`, `arrange_elements`). Set `MORI_MCP_MODE=draw` to use them;
  diagram mode and its defaults are unchanged.

At `initialize` the server sends a short recipe as MCP `instructions` (one call
per diagram; regenerate with `diagramId`; verify against the returned outline).

### Tools (actions → `EDIT`s)

| Tool | Surface | Effect | Needs protocol support |
|---|---|---|---|
| `list_boards` | both | List boards the user can access | REST (`GET /api/boards`) |
| `create_board` | both | Create a board and select it | REST (`POST /api/boards`) |
| `get_board` | both | Read a board snapshot (`summary: true` → `{ id, type, label, bounds, groupId, diagramId, container, regionId, regionLabel }` per element) | REST get (or `WELCOME`) |
| `create_diagram` | both | Author a whole diagram in one call from labels + edges + optional `containers` (terse `[from, to, label]` tuples accepted); returns nodes, containers, edges, `ranks`, an `outline` and a `diagramId` for in-place regeneration | `Edit::UpsertElement` |
| `edit_diagram` | both | Change a diagram by node name (`addNodes` / `renameNodes` / `removeNodes`, `addEdges` / `removeEdges`, replace `containers`); keys and element ids stay stable, so only what changed is rewritten | `Edit::UpsertElement` |
| `import_mermaid` | both | Import a Mermaid flowchart as shapes + attached connectors; same response and `diagramId` semantics | `Edit::UpsertElement` |
| `set_label` | both | Label a shape, connector or text element (empty clears a label) | `Edit::UpsertElement` |
| `use_board` | draw | Select the default board for reads | REST get |
| `add_rectangle`, `add_ellipse` | draw | Add a shape (optional centered label) | `Edit::UpsertElement` |
| `add_line` | draw | Add a connector between points or between elements (`fromId`/`toId` attach the ends; optional `fromSide`/`toSide`, `fromAnchor`/`toAnchor`, arrowheads, label) | `Edit::UpsertElement` |
| `add_elements` | draw | Add several elements in one call (ids may reference each other) | `Edit::UpsertElement` |
| `add_text` | draw | Add a standalone text element | `Edit::UpsertElement` |
| `update_element` | draw | Replace an element by id (fails if it is not on the board) | `Edit::UpsertElement` |
| `delete_element` | draw | Remove an element (fails if it is not on the board) | `Edit::DeleteElement` |
| `move_element` | draw | Move by delta or to an absolute position (connectors included; attached ends re-resolve) | `Edit::UpsertElement` |
| `place_beside` | draw | Put elements a gap away from another element, aligned on the shared axis | `Edit::UpsertElement` |
| `align_elements` | draw | Align elements to a shared edge or centre line | `Edit::UpsertElement` |
| `bring_to_front` / `send_to_back` | draw | Reorder z-index | `Edit::Reorder` |
| `group_elements` / `ungroup_elements` | draw | Group / ungroup elements | `Edit::SetGroup` |
| `create_regions` | draw | Create visual regions (sections/buckets) in one batch: each is a background rectangle plus a standalone header text grouped together, tagged with `meta.regionId`/`meta.regionLabel`, and sent to the back of z-order | `Edit::UpsertElement`, `Edit::Reorder` |
| `arrange_elements` | draw | Pack selected elements into a uniform grid in one batch (connectors reflow); defaults `columns = ceil(sqrt(n))`, `gapX`/`gapY = 20` | `Edit::UpsertElement` |

> All mutations map onto existing edit ops; no separate agent-only protocol path exists.
>
> **Contract for weaker models.** Every mutating tool requires `boardId` — there
> is no implicit target board. `add_line` takes exactly one endpoint style per
> end (bound `fromId`/`toId`, or freehand coordinates) and rejects a mix; sides
> and anchors require an element id; it always returns the resulting
> `startBinding`/`endBinding`. Mutations on unknown ids fail instead of silently
> succeeding. Element ids inside a diagram are **deterministic** (`uuidv5` of the
> diagram id and the node key), so regenerating a diagram keeps element identity
> and rewrites only what actually changed. These constraints exist because a
> literal-minded model cannot recover from a call that returns success without
> doing anything.

### Workshop helpers and suggest-first workflow (draw mode)

`create_regions` and `arrange_elements` are generic draw-mode tools built on the
ordinary batch/edit path. They are not post-it-specific and add no special app
behaviour.

- **Visual regions only.** `create_regions` takes `boardId` and one or more
  regions (`label`, `x`, `y`, `width`, `height`, optional `strokeColor` /
  `fillColor`). Each region is an ordinary background rectangle plus a
  standalone header text sitting just above the box's top-left edge, sharing a
  `groupId` so they move together. Both carry `meta.regionId` and
  `meta.regionLabel`; no element becomes a member, and no automatic grouping or
  containment is created. The call is one batch that sends the box and header
  to the back of z-order (box before header) so existing content stays
  selectable and above newly created buckets. It returns
  `{ regions: [{ label, rectangleId, headerId, groupId, bounds }] }`.
- **Reading a board for suggestions.** `get_board({ summary: true })` always
  includes `regionId` and `regionLabel` per element (`null` when the element is
  not in a region), alongside the other summary fields.
  Agents infer which elements lie inside a region **geometrically** from bounds,
  because region membership is not linked.
- **Arranging any elements.** `arrange_elements` takes `boardId`, `ids` in
  placement order, and `x`/`y` for the top-left of the packed block, plus
  optional `columns` (default `ceil(sqrt(n))`) and `gapX`/`gapY` (default `20`
  board units). Cells are uniform, sized to the largest selected element's width
  and height; elements are filled row-major left-to-right/top-to-bottom and
  top-left aligned in their cell. It works on any element type, reflows attached
  connectors in the same batch, and returns `{ placed: [{ id, x, y }], bounds }`.
- **Suggest first, mutate on request.** The recommended workshop flow is: read
  the board → propose categories, bucket headers and element assignments as
  **text only, with no mutations** → wait for the facilitator's explicit
  confirmation → apply the confirmed proposal with `create_regions` and
  `arrange_elements`. Each call is one batch and therefore one undo step, and a
  human can revert an agent batch with Cmd/Ctrl+Z.

### Resources (reads)

- `mori://boards` — the user's board list.
- `mori://board/{id}` — a board's full JSON (the native format from `board-format.md`). This lets the agent reason over current state — a real asset, since the board is already clean, vector-first JSON.

### Prompts (optional)

- e.g. `diagram_this` — a canned prompt template that steers the agent to decompose a description into shapes/connectors.

## Identity & authorization

The agent acts **as the user**, never as a separate privileged principal:

- The adapter authenticates with a **user-scoped API token** (personal access token / PAT), *not* the browser session cookie. Tokens are minted in the web UI (**menu → Agent token**) or via `POST /api/tokens`.
- Tokens are stored **hashed** (SHA-256); the plaintext is shown once. They are **revocable**, **optionally expiring** (default 30 days), and **optionally board-scoped**.
- The server applies the **same access rules** to the token as to a browser session: the agent can only see and edit boards the user owns or collaborates on. A board-scoped token can only touch its board, cannot create boards, and cannot mint more tokens or invites.
- Agent actions are **attributable** (token id + user) for audit and debugging: every accepted edit is logged to `board_edits` (see `data-layer.md`).
- Agent edits are **rate-limited per token** (default 20 edits/s with a burst of 40; `MORI_AGENT_EDITS_PER_SEC` / `MORI_AGENT_EDIT_BURST`, `0` disables). Exceeding the budget sends an `ERROR` frame, which the adapter surfaces as a tool error — edits are rejected loudly, never silently dropped. Limits are in-memory and per replica; a shared limiter is part of the multi-replica work in `../../BACKLOG.md`.

See `../auth/oidc.md` for the token model and endpoints.

## Concurrency & consistency

- The adapter is an ordinary WebSocket client. Its edits go through the **same server-authoritative, single-writer-per-board** path: send `EDIT`, receive `APPLY`, persist, fan out.
- Two adapter modes:
  - **Per-call connection** (simplest): open a session, apply one `EDIT`, await `APPLY`, close. Fine for discrete tool calls.
  - **Persistent session** (recommended once stateful): keep a per-board session open while the agent is active, subscribing to `APPLY` so the agent always reasons over fresh state.
- No new concurrency model is introduced.
- **Edits are attributable and undoable.** Because the adapter authenticates with a
  user-scoped API token, the server marks its `APPLY` frames `origin: "agent"` and
  its roster entry `kind: "agent"`. A human watching the board can therefore undo
  the agent's most recent changes exactly as they would undo a collaborator's —
  Cmd+Z walks agent edits that arrived after the human's own last action, then
  their own history (see `protocol.md`).

## Transports

- **stdio (implemented):** the agent host launches `mori-mcp`; the adapter reads MCP JSON-RPC on stdin/stdout and talks to Mori over REST + WebSocket.
- **Remote MCP (later):** a Streamable-HTTP MCP endpoint so hosted agents can attach without a local install. Larger security surface (token handling, egress); defer until needed, and see `../../BACKLOG.md` for the prerequisites.

### Running the adapter

```sh
cd mcp
npm ci
npm run build
node dist/index.js
```

Configuration (environment):

| Variable | Meaning |
|---|---|
| `MORI_URL` | Server base URL, e.g. `http://localhost:3000` (default `http://127.0.0.1:3000`) |
| `MORI_API_TOKEN` | User-scoped token from **menu → Agent token** (required) |
| `MORI_BOARD_ID` | Default board for **reads** (optional; writes always take an explicit `boardId`) |
| `MORI_MCP_MODE` | `diagram` (default) exposes the authoring contract; `draw` adds element primitives and the workshop helpers (`create_regions`, `arrange_elements`) |
| `MORI_MCP_DEBUG` | Set to `1` for transport diagnostics on stderr |

See `mcp/README.md` for Zed/Claude configuration snippets and `mcp/PUBLISHING.md` for distribution.

### Distribution

The adapter is a normal npm package, but it does **not** have to be public:

- **Public npm** for external adoption, or a **private registry** (GitHub Packages, Artifactory/Nexus, in-cluster Verdaccio) for an organisation.
- **Tarball** (`npm pack`) hosted by your deployment/artifact store.
- **Served by the image** (no publish step): the container bundles the packed adapter and serves it at `<MORI_URL>/downloads/mori-mcp.tgz`. The Agent token dialog copies that URL; it is a public static asset (it contains no secrets), and it always matches the running server.

The adapter still runs **on the agent host**; only package retrieval changes. Zero-install requires the remote Streamable-HTTP transport (below).

#### Install from the UI's tarball link

```sh
# 1. Base URL of your deployment (the UI's MCP link points at this path).
export MORI_URL="https://mori.example.com"
TARBALL="$MORI_URL/downloads/mori-mcp.tgz"

# 2. Install the `mori-mcp` command globally; npm fetches the URL itself.
npm install -g "$TARBALL"

# No global install? Download once and run it from the cache instead:
curl -fLO "$TARBALL"
npm exec --yes --package="$PWD/mori-mcp.tgz" -- mori-mcp

# Or install into a directory you choose (no PATH changes at all):
DEST="$HOME/.local/share/mori-mcp"
npm install --prefix "$DEST" "$TARBALL"
# → the binary is "$DEST/node_modules/.bin/mori-mcp"
```

The installed package provides the `mori-mcp` binary (`dist/index.js`). Point the
agent host at it and pass the environment below — e.g. for Zed (after the global
install above; use the absolute path if you installed into a custom directory):

```jsonc
{
  "command": "mori-mcp",
  "env": {
    "MORI_URL": "https://mori.example.com",
    "MORI_API_TOKEN": "mori_pat_…"   // ui → menu → Agent token → Create
  }
}
```

Check the install: `mori-mcp` writes `mori-mcp: ready (<MORI_URL>)` to **stderr**
when the host starts it (it exits when stdin closes) and refuses to start without
`MORI_API_TOKEN`. `mori-mcp` speaks stdio, so there is nothing to browse to.

Re-run the install after upgrading Mori to pick up the new adapter version: the
URL always serves the build that shipped with the running image.

### Board selection

**Writes require `boardId`.** Every mutating tool names its board explicitly; an
omitted id is a validation error, not an edit of whichever board the adapter had
selected. This applies from 0.3.1 and is deliberate: silent implicit targets are
how an agent believes it edited the wrong board and never notices.

Reads (`get_board`, the `mori://board/{id}` resource) may omit it and resolve, in
order:

1. the board selected by `use_board` or `create_board` during the session;
2. `MORI_BOARD_ID`.

If none is available, reads return a clear error. A **board-scoped token** makes
`list_boards` return exactly one board, which the adapter auto-selects.

Ids are stable for the life of an element, but regenerating a diagram
(`diagramId`) replaces its elements and mints new ids — re-read `get_board`
afterwards rather than reusing old ones.

## Structural edits (implemented)

The protocol's `Edit` enum supports structural changes in addition to element upsert/delete:

- `Reorder { ids, position: "front" | "back" }` — stable-partition the elements array to move the given ids to the front (end) or back (start) of z-order.
- `SetGroup { ids, groupId: string | null }` — set or clear `groupId` on the given elements; the server keeps the board's `groups` list consistent (adds on set, prunes empty groups on clear).

Both are additive variants on the existing `op`-tagged `Edit` enum and require no protocol version bump.

### Batched writes

A multi-element tool call is sent as **one `batch` edit** (see `protocol.md`),
not a stream of per-element `upsert_element` frames. The adapter computes any
connector reflow against a local copy of the board and appends those updates to
the same batch, so the whole call is:

- one WebSocket message and one server persist;
- one revision and one `APPLY` for peers;
- **one undo step** for a human in the browser (agent edits are recorded per
  `APPLY`).

## Non-goals

- The agent is **not** a separate user with independent access; it borrows the user's identity and permissions.
- MCP is **not** used for real-time cursor/presence streaming; that stays on the WebSocket protocol.
- The adapter does not bypass server-side authorization or validation — it is a normal client.

## Security & privacy notes

- Board content the agent reads may be sent to the LLM provider by the host — a user/organization privacy decision, outside Mori's boundary.
- Rate-limit and audit agent-initiated edits by token (implemented: per-token edit bucket and the `board_edits` audit log).
- Validate every tool argument server-side (as with any client) before applying an edit; the server remains the source of truth.

## Deferred / resolved

- The remote MCP endpoint is deferred post-1.0 (see `../../BACKLOG.md`).
- Audit-log retention is configurable via `MORI_AUDIT_RETENTION_DAYS` (default 90 days; `0` keeps forever; pruned at startup and every six hours).
