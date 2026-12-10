# mori-mcp

A **Model Context Protocol (stdio)** adapter that lets an AI agent read and edit
Mori boards **as you**. It speaks MCP to the agent host and Mori's native REST +
WebSocket protocol to the server, so agent edits flow through the same
authoritative `EDIT`/`APPLY` path as human collaborators.

See `../docs/architecture/agent-integration.md` and ADR-0005.

## 1. Create an API token

In the Mori web UI: **menu (top-left) → Agent token → Create**. Prefer a
**board-scoped** token; copy it once — it is never shown again.

The token looks like `mori_pat_…` and acts as you, so treat it like a password.

## 2. Get the adapter

From this repo (source):

```sh
cd mcp
npm ci
npm run build
```

This emits `mcp/dist/index.js`. Alternatively, install the published package (public npm, a private registry, or a tarball — see **`PUBLISHING.md`**) and use `npx`/the `mori-mcp` binary.

When Mori runs from its Docker image, the adapter tarball is served by the app at
`<MORI_URL>/downloads/mori-mcp.tgz`; the **Agent token** dialog has a copy button
for that URL. No public npm publish is needed.

## 3. Configure the agent host

Environment:

| Variable | Required | Meaning |
|---|---|---|
| `MORI_URL` | no | Server base URL (default `http://127.0.0.1:3000`) |
| `MORI_API_TOKEN` | **yes** | Token from step 1 |
| `MORI_BOARD_ID` | no | Default board id; tools also accept `boardId` and `use_board` selects one |
| `MORI_MCP_DEBUG` | no | `1` for transport diagnostics on stderr |

### Zed

Add a context server in Zed settings (**Settings → AI → MCP Servers → Add Server → Add Local Server**) or in `settings.json` (adjust the absolute path):

```json
{
  "context_servers": {
    "mori": {
      "command": "node",
      "args": ["/absolute/path/to/mori/mcp/dist/index.js"],
      "env": {
        "MORI_URL": "http://localhost:3000",
        "MORI_API_TOKEN": "mori_pat_...",
        "MORI_BOARD_ID": "<board-id>"
      }
    }
  }
}
```

Zed surfaces MCP **tools**; `mori://` **resources** are available to hosts that support them. Check the indicator dot under Settings → AI → MCP Servers to confirm the server is active.

If you publish the package, the config is just:

```json
{
  "context_servers": {
    "mori": {
      "command": "npx",
      "args": ["-y", "mori-mcp@0.1.0"],
      "env": {
        "MORI_URL": "http://localhost:3000",
        "MORI_API_TOKEN": "mori_pat_...",
        "MORI_BOARD_ID": "<board-id>"
      }
    }
  }
}
```

For a private registry or a self-hosted tarball, see **`PUBLISHING.md`**.

### Claude Desktop

```json
{
  "mcpServers": {
    "mori": {
      "command": "node",
      "args": ["/absolute/path/to/mori/mcp/dist/index.js"],
      "env": {
        "MORI_URL": "http://localhost:3000",
        "MORI_API_TOKEN": "mori_pat_...",
        "MORI_BOARD_ID": "<board-id>"
      }
    }
  }
}
```

## Tools

| Tool | Purpose |
|---|---|
| `list_boards` | List accessible boards (auto-selects if exactly one) |
| `create_board` | Create a board and select it |
| `use_board` | Select the board for subsequent calls |
| `get_board` | Read the board snapshot (`summary: true` returns `{ id, type, label, bounds }` per element) |
| `add_rectangle` / `add_ellipse` | Add a shape (optional centered label) |
| `add_diagram` | Lay out nodes + edges and create them with attached connectors (`direction: right\|down`, optional `diagramId` to regenerate in place) |
| `import_mermaid` | Import a Mermaid flowchart as editable shapes with attached connectors (optional `diagramId` to regenerate in place) |
| `add_elements` | Add several elements in one call; ids may reference each other |
| `add_line` | Add a connector between points, or between elements (`fromId`/`toId`, optional `fromSide`/`toSide` or `fromAnchor`/`toAnchor`, arrowheads, label) |
| `add_text` | Add a text element |
| `update_element` | Replace an element by id |
| `delete_element` | Delete an element |
| `move_element` | Move by delta or absolute position |
| `place_beside` | Put elements next to another element, a gap away and aligned (`side`, `gap`, `align`) |
| `align_elements` | Align elements to a shared edge/centre line, relative to `relativeTo` or their own bounds |
| `set_label` | Set a shape or connector label, or a text element's content (empty clears) |
| `bring_to_front` / `send_to_back` | Change z-order |
| `group_elements` / `ungroup_elements` | Group/ungroup |

Resources: `mori://boards` and `mori://board/{id}`.

## Connections

Connectors can be attached to elements, exactly like in the web UI:

```jsonc
// add_line
{ "fromId": "<rect-id>", "toId": "<ellipse-id>", "toSide": "bottom" }
```

- `fromId` / `toId` attach an end to an element; `fromX`/`fromY`/`toX`/`toY`
  become optional and default to the element's center. `fromSide`/`toSide` pin an
  edge midpoint (`top`/`right`/`bottom`/`left`/`center`); omit them for auto
  anchoring (the outline point facing the other end).
- The helper returns the resulting `startBinding`/`endBinding`, and `get_board`
  shows them on the line (`{ elementId, side?, anchor? }`). Templates from
  `get_board` round-trip unchanged through `update_element`; building an element
  without its binding fields detaches it.
- After moving or deleting geometry, the adapter **reflows attached connectors**
  and persists the corrected endpoints, so the stored board is truthful even
  when no browser is open. `move_element` reports the reflowed ids.

## Diagrams and Mermaid

The adapter can do the layout for you, so you describe *meaning* instead of
coordinates:

```jsonc
// add_diagram
{
  "direction": "right",
  "nodes": [
    { "id": "client", "label": "Client" },
    { "id": "api", "label": "Mori server" },
    { "id": "db", "label": "Database", "shape": "ellipse" }
  ],
  "edges": [
    { "from": "client", "to": "api", "label": "HTTP · WSS" },
    { "from": "api", "to": "db", "label": "SQL" }
  ]
}
```

- Nodes are layered by longest path along the flow (`right` or `down`); node
  `id`s are local keys used by `edges`, not element ids. Connectors are attached
  to the facing edges, so the diagram stays connected when shapes move.
- Without `x`/`y` the diagram is placed **below existing content**, aligned with
  its left edge, so it never lands on top of another drawing.
- Back edges and same-rank pairs use auto anchoring; arrowheads default to on.
- Every call returns a **`diagramId`**, stored as the group id of its elements.
  Pass it back (with the new nodes/edges) to **regenerate the diagram in place**:
  the old elements are deleted and rebuilt where the diagram currently sits, so
  iterating on a diagram never stacks duplicates or drifts down the board.

`import_mermaid` accepts a Mermaid flowchart and emits the same layout:

```
flowchart LR
  A[Client] -->|HTTPS| B(Server)
  B --> C((Database))
```

Supported: `graph`/`flowchart` with `TD|TB|BT|RL|LR`, `A[Label]`, `A(Label)`,
`A((Label))`, `A{Label}` and quoted labels; `-->`, `---`, `-.->`, `==>` and
`-->|label|`; chains (`A --> B --> C`). `subgraph`/`end`, `classDef`, `class`,
`style`, `linkStyle`, `click` and comments are skipped rather than rejected, so
real-world diagrams still import. Geometry is approximated (the adapter cannot
measure fonts); the client re-wraps labels to fit.

For full control, `add_elements` takes a list of native element JSON objects —
connectors can bind to shapes created in the same batch (watch for id
collisions; ids must be new to the board), and `add_line` accepts
`fromAnchor`/`toAnchor` (`{ x, y }` in `0..1` of the target's bounds) for
parallel edges.

## Incremental placement

When a diagram grows one box at a time, describe the relationship instead of the
coordinates:

```jsonc
// place_beside — 40px to the right of `api`, vertically centered
{ "ids": ["<new-box-id>"], "beside": "<api-id>", "side": "right", "gap": 40 }

// align_elements — line three boxes up along their top edges
{ "ids": ["a", "b", "c"], "axis": "top" }
```

`align_elements` aligns to `relativeTo` when given, otherwise to the selection's
own bounding box. Both tools reflow attached connectors and report the ids they
touched. `set_label` labels any element (`{ "id", "text", "fontSize?" }`); an
empty `text` clears a shape or connector label.

## Board selection

Tools resolve the board from (in order): the tool's `boardId` argument, the board
selected by `use_board`/`create_board`, or `MORI_BOARD_ID`. A board-scoped token
lists exactly one board, which the adapter selects automatically.

## Security

- The adapter holds a user-scoped token and has exactly the user's access.
- It is not a real-time push protocol: live cursors/presence remain the job of
  the browser clients. Agent edits appear to humans like any collaborator's.
- Prefer board-scoped, expiring tokens; revoke them in the same dialog when done.
