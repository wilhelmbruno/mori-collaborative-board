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
for that URL. No public npm publish is needed:

```sh
# installs the `mori-mcp` command
export MORI_URL="https://mori.example.com"
npm install -g "$MORI_URL/downloads/mori-mcp.tgz"

# or run it without a global install
curl -fLO "$MORI_URL/downloads/mori-mcp.tgz"
npm exec --yes --package="$PWD/mori-mcp.tgz" -- mori-mcp

# or install into a directory of your choosing
npm install --prefix "$HOME/.local/share/mori-mcp" "$MORI_URL/downloads/mori-mcp.tgz"
# → $HOME/.local/share/mori-mcp/node_modules/.bin/mori-mcp
```

The full walkthrough (including what the URL serves after an upgrade) is in
`../docs/architecture/agent-integration.md`.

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
      "args": ["-y", "mori-mcp@0.3.1"],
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
| `use_board` | Select the default board for **reads** |
| `get_board` | Read the board snapshot (`summary: true` returns `{ id, type, label, bounds }` per element) |
| `add_rectangle` / `add_ellipse` | Add a shape (optional centered label) |
| `add_diagram` | Lay out nodes + edges and create them with attached connectors (`direction: right\|down`, optional `diagramId` to regenerate in place) |
| `import_mermaid` | Import a Mermaid flowchart as editable shapes with attached connectors (optional `diagramId` to regenerate in place) |
| `add_elements` | Add several elements in one call; ids may reference each other |
| `add_line` | Add a connector. **Bound** endpoints (`fromId`/`toId`, optional `fromSide`/`toSide` or `fromAnchor`/`toAnchor`) or **freehand** coordinates — never both |
| `add_text` | Add a text element |
| `update_element` | Replace an existing element by id (fails if the id is not on the board) |
| `delete_element` | Delete an element (fails if the id is not on the board) |
| `move_element` | Move by delta or absolute position |
| `place_beside` | Put elements next to another element, a gap away and aligned (`side`, `gap`, `align`) |
| `align_elements` | Align elements to a shared edge/centre line, relative to `relativeTo` or their own bounds |
| `set_label` | Set a shape or connector label, or a text element's content (empty clears) |
| `bring_to_front` / `send_to_back` | Change z-order |
| `group_elements` / `ungroup_elements` | Group/ungroup |

Resources: `mori://boards` and `mori://board/{id}`.

## Connections

A connector has exactly **two endpoint modes**, and they do not mix:

| Mode | Arguments | Behaviour |
|---|---|---|
| **Bound** (use this for diagrams) | `fromId` / `toId` | Endpoint is attached to the element and follows it when it moves or resizes. |
| **Freehand** | `fromX`+`fromY` / `toX`+`toY` | A fixed point. It never attaches to anything. |

Rules the adapter enforces (it errors instead of guessing):

- One mode per end. Passing `fromId` **and** `fromX`/`fromY` is rejected.
- One end needs `fromId` **or** both `fromX` and `fromY`; a lone coordinate is rejected.
- `fromSide`/`fromAnchor` (and `toSide`/`toAnchor`) describe a target element, so
  they require `fromId`/`toId`.
- A `*Id` that is not on the given board is an error.

Canonical anchored arrow between two shapes — copy this shape of call:

```jsonc
// add_line (bound: both ends follow their shapes)
{
  "boardId": "<board-id>",
  "fromId": "<client-id>",
  "toId": "<auth-server-id>",
  "fromSide": "right",
  "toSide": "left",
  "arrow": true,
  "label": "Auth Request"
}
// → { "id": "<line-id>", "startBinding": { "elementId": "<client-id>", "side": "right" },
//     "endBinding": { "elementId": "<auth-server-id>", "side": "left" }, "bound": true }
```

Sides are optional. Omitted, each end takes the outline point facing the other
end. `top`/`right`/`bottom`/`left` pin the **midpoint of that edge of the
element's bounds**; `center` aims at the element's centre while keeping the
endpoint on its outline. `fromAnchor`/`toAnchor` (`{x, y}` normalized `0..1` in
the target's bounds) pin an exact spot and take precedence over a side.

**Verification contract.** `add_line` returns `startBinding`/`endBinding` (and
`bound`). After creating connectors — by hand or via `add_diagram` — read
`get_board` and confirm every diagram line has both bindings. A line that only
has `points` (or only `bounds` in summary mode) is freehand and will not follow
the shapes.

A note on round-trips: templates from `get_board` keep their bindings through
`update_element`; building an element without the binding fields detaches it.
After moving or deleting geometry the adapter **reflows attached connectors** and
persists the corrected endpoints, so the stored board is truthful even when no
browser is open. `move_element` reports the reflowed ids.

## Diagrams and Mermaid

The adapter can do the layout for you, so you describe *meaning* instead of
coordinates:

```jsonc
// add_diagram
{
  "boardId": "<board-id>",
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
{ "boardId": "<board-id>", "ids": ["<new-box-id>"], "beside": "<api-id>", "side": "right", "gap": 40 }

// align_elements — line three boxes up along their top edges
{ "boardId": "<board-id>", "ids": ["a", "b", "c"], "axis": "top" }
```

`align_elements` aligns to `relativeTo` when given, otherwise to the selection's
own bounding box. Both tools reflow attached connectors and report the ids they
touched. `set_label` labels any element (`{ "id", "text", "fontSize?" }`); an
empty `text` clears a shape or connector label.

## Board selection

**Every mutating tool requires `boardId`.** Writes never fall back to an implicit
board — an omitted id is a validation error, not a silent edit of whatever board
the adapter happens to have selected. That default existed before and is exactly
the sort of silent success that makes an agent believe it worked on the wrong
board.

Reads (`get_board`, the `mori://board/{id}` resource) may omit it: they resolve
the board from `use_board`/`create_board`, then `MORI_BOARD_ID`. A board-scoped
token lists exactly one board, which the adapter selects automatically.

Check ids with `list_boards` once, then pass the id explicitly to every call.
Ids are stable for the life of an element, but **regenerating a diagram
(`diagramId`) replaces its elements and mints new ids**, so re-read `get_board`
after regenerating instead of reusing the old ids.

## Error contract

Failures are loud and prescriptive, because a weaker model cannot recover from a
successful response that meant nothing:

- unknown element id → `not on board "<title>" (<id>): <ids>. Call get_board for the current ids …`
- mixed endpoint modes → `the start end is ambiguous — pass fromId (bound) or fromX+fromY (freehand), not both`
- a side/anchor without an element id → `fromSide/fromAnchor … require fromId`
- a missing `boardId` → validation error naming the field

## Security

- The adapter holds a user-scoped token and has exactly the user's access.
- It is not a real-time push protocol: live cursors/presence remain the job of
  the browser clients. Agent edits appear to humans like any collaborator's.
- Prefer board-scoped, expiring tokens; revoke them in the same dialog when done.
