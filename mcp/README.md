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
| `MORI_BOARD_ID` | no | Default board for **reads** (writes always take an explicit `boardId`) |
| `MORI_MCP_MODE` | no | `diagram` (default) exposes the authoring contract; `draw` adds the element primitives and workshop helpers (`create_regions`, `arrange_elements`). See **Tools**. |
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
      "args": ["-y", "mori-mcp@1.3.0"],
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

The adapter has two surfaces, chosen with `MORI_MCP_MODE`. The default is
**diagram mode**: a short, opinionated list where a diagram is authored in one
call, with no element ids to thread and no coordinates to invent. At `initialize`
the server also sends a short recipe as MCP `instructions`.

### Diagram mode (default)

| Tool | Purpose |
|---|---|
| `list_boards` | List accessible boards (auto-selects if exactly one) |
| `create_board` | Create a board and select it |
| `get_board` | Read the board snapshot (`summary: true` returns `{ id, type, label, bounds, groupId, diagramId, container, regionId, regionLabel }` per element — use `diagramId` to find a diagram's elements and `regionId`/`regionLabel` to identify region boxes and headers) |
| `create_diagram` | Author a whole diagram in one call, including named containers |
| `edit_diagram` | Change a diagram by node name (add, rename, remove, rewire) |
| `import_mermaid` | Import a Mermaid flowchart instead |
| `set_label` | Label an existing shape or connector (touch-ups) |

### Draw mode (`MORI_MCP_MODE=draw`)

Adds the element primitives and workshop helpers, for adjusting an existing
board, freeform work, or board setup/arrangement: `use_board`, `add_rectangle` /
`add_ellipse`, `add_line`, `add_elements`, `add_text`, `update_element`,
`delete_element`, `move_element`, `place_beside`, `align_elements`,
`bring_to_front` / `send_to_back`, `group_elements` / `ungroup_elements`,
`create_regions`, `arrange_elements`.

`create_regions` and `arrange_elements` are draw-mode only; diagram mode and its
defaults are unchanged. See **Workshop regions and arrangement** below for their
contracts and the suggest-first workflow.

Resources (both modes): `mori://boards` and `mori://board/{id}`.

**Measuring the surfaces.** `mcp/eval/` drives a model through the adapter and
scores the stored board (bound connectors, labels, layout, duplicates). Use it
to compare `diagram` vs `draw` on the same prompts; see `mcp/eval/README.md`.

## Connections

> `add_line`, `move_element`, `place_beside` and `align_elements` are **draw-mode**
tools (`MORI_MCP_MODE=draw`). In diagram mode every connector is created by
`create_diagram`, which attaches both ends for you.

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
`bound`). After creating connectors — by hand or via `create_diagram` — read
`get_board` and confirm every diagram line has both bindings. A line that only
has `points` (or only `bounds` in summary mode) is freehand and will not follow
the shapes.

A note on round-trips: templates from `get_board` keep their bindings through
`update_element`; building an element without the binding fields detaches it.
After moving or deleting geometry the adapter **reflows attached connectors** and
persists the corrected endpoints, so the stored board is truthful even when no
browser is open. `move_element` reports the reflowed ids.

## Authoring a diagram

One call, meaning only. Both terse and explicit forms are accepted, and they mix:

```jsonc
// create_diagram — the shape of call to copy
{
  "boardId": "<board-id>",
  "nodes": ["Client", { "label": "Mori server" }, { "label": "Database", "shape": "ellipse" }],
  "edges": [["Client", "Mori server", "HTTP · WSS"], ["Mori server", "Database", "SQL"]],
  "containers": [{ "label": "Storage", "nodes": ["Database"] }],
  "direction": "right"
}
// → { diagramId, nodes: [{ key, id, label, shape }], containers: [{ key, id, label, nodes }],
//     edges: [{ id, from, to, label }],
//     ranks: [["Client"], ["Mori server"], ["Database"]],
//     outline: "Client → Mori server (HTTP · WSS)\nMori server → Database (SQL)", bounds, origin }
```

- Node labels become keys (`"Mori server"` → `mori-server`); pass `id` on a node
  when labels repeat. Edges may name a node by label or by key.
- An endpoint that matches no node, or a label shared by two nodes, is an **error**
  that names the candidates — the adapter never guesses.
- Nodes are layered by longest path along the flow (`right` or `down`); every edge
  is attached to the facing edges of its shapes.
- `containers` are **semantic groups with a visible label**: members share a
  container group id (so selecting one selects the group), the container's name
  is drawn above its member boxes, and the response returns a container `id`.
  A node belongs to at most one container; a container spanning ranks is fine.
  Pass `id` on a container to keep its key (and group id) across a label change.
- Without `x`/`y` the diagram is placed **below existing content**, aligned with
  its left edge, so it never lands on top of another drawing.
- **Check the `outline` and `ranks` in the response** against what was asked; the
  layout is in `ranks`, not in coordinates you would have to read.
- Every call returns a **`diagramId`**, stored in each element's `meta.diagramId`
  (and as the group id for elements outside a container). Element ids inside a
  diagram are deterministic (derived from the diagram id and the node key), so
  regenerating keeps the identity of everything that stayed the same and rewrites
  only what changed. A human with the board open keeps their selection, and undo
  steps stay small.
- Call `create_diagram` again with an existing `diagramId` to **replace** the
  diagram wholesale — handy when the structure changed too much for an edit.

### Editing a diagram

Change an existing diagram by name — no ids, and no need to resend the whole
thing:

```jsonc
// edit_diagram
{
  "boardId": "<board-id>",
  "diagramId": "<from create_diagram>",
  "renameNodes": [{ "node": "Transform", "label": "Normalize" }],
  "addNodes": ["Publish"],
  "addEdges": [["Archive", "Publish", "export"]],
  "removeEdges": [["Client", "Mori server"]],
  "containers": [{ "id": "storage", "label": "Data stores", "nodes": ["Database"] }]
}
```

- `addNodes`, `removeNodes`, `renameNodes`, `addEdges`, `removeEdges`,
  `containers` and `direction` are all optional; apply only what you mean.
- `containers` **replaces** the container set: send the full list you want,
  omit it to keep the existing groups, or send `[]` to ungroup everything.
  Removing a container returns its members to the diagram group and deletes the
  container's visible label (reported in `removedContainers`).
- Removing a node removes its edges too, and the response reports both
  (`removedNodes`, `removedEdges`).
- A rename keeps the node's key and therefore its element id.
- Unknown or ambiguous names are errors that list the candidates, and a call that
  changes nothing writes nothing (the response reports `removed`/`written`).
- The flow direction is inferred from the existing layout unless you pass
  `direction`.

Back edges and same-rank pairs use auto anchoring; arrowheads default to on.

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

> `place_beside` and `align_elements` are **draw-mode** tools, for nudging an
existing board. In diagram mode, repositioning happens by regenerating the
diagram with `create_diagram` and the same `diagramId`.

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

## Workshop regions and arrangement

> Both tools are **draw-mode** tools (`MORI_MCP_MODE=draw`). They are generic
> whiteboard helpers — not post-it-specific; any element type can be arranged or
> placed alongside/in a region.

### Visual regions (`create_regions`)

Create sections or categorisation buckets as **ordinary background rectangles
plus standalone header text**, grouped together. Regions are visual boxes only:
no element becomes a member, and nothing is automatically grouped with them.

```jsonc
// create_regions
{
  "boardId": "<board-id>",
  "regions": [
    { "label": "Group A", "x": 0, "y": 80, "width": 600, "height": 400 },
    { "label": "Ideas", "x": 660, "y": 80, "width": 600, "height": 400,
      "strokeColor": "#1e1e1e", "fillColor": "transparent" }
  ]
}
// → { "regions": [{ "label", "rectangleId", "headerId", "groupId", "bounds" }] }
```

- Each region's header text sits just above the box's top-left edge; box and
  header share a `groupId` and carry `meta.regionId` / `meta.regionLabel`.
- One call is one batch: the box and header are upserted and sent to the **back**
  of the z-order (box before header), so existing notes stay above and selectable.
- `get_board({ summary: true })` always includes `regionId` and `regionLabel` per
  element (`null` when the element is not in a region). Membership is not stored —
  infer which elements are inside a region geometrically from their bounds.

### Batch arrangement (`arrange_elements`)

```jsonc
// arrange_elements — pack elements row-major into a uniform grid
{
  "boardId": "<board-id>",
  "ids": ["<note-1>", "<note-2>", "<note-3>"],
  "x": 40,
  "y": 160,
  "columns": 2,
  "gapX": 20,
  "gapY": 20
}
// → { "placed": [{ "id", "x", "y" }], "bounds": { "x", "y", "width", "height" } }
```

- `ids` is the placement order (row-major, left-to-right/top-to-bottom); `x`/`y`
  is the top-left of the whole packed block.
- Cells are uniform, sized to the largest selected element's width and height;
  each element is top-left aligned in its cell. `columns` defaults to
  `ceil(sqrt(n))`; `gapX` and `gapY` default to `20` board units.
- Works on any element type, reflows attached connectors in the same batch, and
  returns each final position plus the block bounds.
- Empty `ids` arrays or an id that is not on the board are errors, never a
  silent no-op.

### Suggest first, mutate on request

Agents should organise a board in two steps:

1. **Read and propose (no mutations).** Read the board (`get_board` summary) and
   reply with a text proposal: categories, bucket headers, element ids and
   suggested positions/assignments.
2. **Apply only after explicit confirmation.** Once the facilitator explicitly
   confirms, call `create_regions` and `arrange_elements` to apply the proposal.
   Each call is a batch (one undo step), and a human can revert an agent batch
   with Cmd/Ctrl+Z.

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
