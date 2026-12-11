# Handoff: MCP eval harness (diagramming surface)

Notes for the next agent, written on the machine without model access; aimed at
someone working on a machine that can reach a model. The branch and these notes
are pushed, so you can pick up wherever you are. Read this before touching
anything.

Repo: `mori` — a collaborative whiteboard (Rust/axum server, TypeScript SPA,
Node MCP adapter). See `AGENTS.md`, `docs/architecture/*`, `docs/extensions.md`.

---

## 1. Where the code is

Branch **`feature/diagram-mode`** (base: `main` @ `46b6d5e`). Two commits so far:

| Commit | Content |
|---|---|
| `3bfa55d` | MCP defaults to a diagramming surface: `MORI_MCP_MODE`, terse one-call spec, server instructions, `create_diagram` (renamed from `add_diagram`) |
| `f733fe5` | `edit_diagram` by node name, deterministic element ids, `removed`/`written`, `get_board.groupId` |

**The branch is pushed** (`origin/feature/diagram-mode`). `mcp/dist` and
`client/dist` are gitignored — run `npm ci && npm run build` there and
`cargo build` in `server/` before the suites.

## 2. What this branch changed (so you don't re-derive it)

`MORI_MCP_MODE` selects the tool surface:

- **`diagram` (default)** — `list_boards`, `create_board`, `get_board`,
  `create_diagram`, `edit_diagram`, `import_mermaid`, `set_label`.
- **`draw`** — the above plus the element primitives (`add_rectangle`,
  `add_ellipse`, `add_line`, `add_elements`, `add_text`, `update_element`,
  `delete_element`, `move_element`, `place_beside`, `align_elements`,
  `bring_to_front`, `send_to_back`, `group_elements`, `ungroup_elements`,
  `use_board`).

The adapter also sends a short recipe as MCP `instructions` at initialize.

`create_diagram` input (terse form is the point):

```jsonc
{
  "boardId": "<id>",
  "nodes": ["Client", { "label": "Database", "shape": "ellipse", "id": "db" }],
  "edges": [["Client", "Server", "HTTPS"], { "from": "Server", "to": "db" }],
  "direction": "right"            // or "down"
}
```

Response: `{ diagramId, direction, origin, bounds, nodes: [{key,id,label,shape}],
edges: [{id,from,to,label}], ranks: [[labels]], outline: "A → B (x)\n…",
removed, written }`.

- Endpoints resolve by **key first, then label** (case-insensitive). Unknown
  endpoint or a label shared by two nodes → error naming the candidates.
- Element ids are `uuidv5(diagramId, "node:<key>" | "edge:<from>-><to>")`.
  Unchanged elements are not rewritten (`written`), dropped ones are deleted
  (`removed`). An edit that changes nothing writes nothing.
- `edit_diagram` takes `{ boardId, diagramId, addNodes?, removeNodes?,
  renameNodes?: [{node,label}], addEdges?, removeEdges?: [[from,to]], direction? }`.
  Removing a node drops its edges and reports `removedNodes`/`removedEdges`.
  Keys (and therefore ids) survive renames. Diagrams from older adapters have no
  stored keys; keys fall back to label slugs.
- `get_board` with `summary: true` returns `{id,type,label,bounds,groupId}` per
  element; a diagram's elements share a `groupId`.

## 3. The task: build the eval harness

**Goal.** Prove, with numbers, that the diagramming surface works on a *weaker*
model — and quantify the improvement over the drawing surface.

**Hypothesis.** With `MORI_MCP_MODE=diagram`, a weak model produces a correct,
fully-bound diagram in fewer calls and fewer tokens than with `draw`, where it
tends to create boxes one at a time, lose ids, or leave connectors unbound.

### Where it goes

`mcp/eval/` (tracked) plus a runner script. Suggested layout:

```
mcp/eval/
  README.md         # how to run it, and the results table (tracked)
  tasks.json        # the prompt set + structural expectations
  run.mjs           # harness: spawn adapter + server, drive a model, score
  models.mjs        # provider adapters (OpenAI-compatible + Anthropic)
```

`run.mjs` can borrow heavily from `scripts/mcp-e2e.mjs` (spawn MCP over stdio,
`initialize`, `tools/list`, `tools/call`, `textResult`). Those helpers are a
working reference; don't duplicate their bugs, just reuse the shape.

### Isolation (do this, it matters)

- Spawn the server on its own port and a **throwaway SQLite DB** in a temp dir:
  `MORI_AUTH_MODE=dev MORI_DATABASE_URL=sqlite://mcp-eval.db MORI_BIND=127.0.0.1:3997`.
  Never point the eval at the user's live instance/bords.
- Per task: create a **fresh board** (`POST /api/boards`) and a **board-scoped
  token** (`POST /api/tokens`), so tasks cannot contaminate each other.
- Keys come from the environment only (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or
  a local base URL). Never write a key into a file, a commit, or a log.

### The loop

1. Convert the adapter's `tools/list` schemas into the provider's tool format
   (they are already JSON Schema).
2. Send the task prompt (+ `initialize` instructions, if the provider supports a
   system message) to the model.
3. While the model returns tool calls: execute them through the adapter, feed the
   results back. Stop at a turn cap (say 20) or when the model stops calling
   tools.
4. Score the board from the server (`GET /api/boards/{id}` using the task's
   token), not from the model's claims.

### Scoring (per task)

- `turns`, `toolCalls`, `tokens` (if usage is reported), wall time.
- **first valid turn**: after each assistant turn, check the structural
  expectation; record the turn it first passes (`null` if never).
- Structural checks on the stored board:
  - expected node labels present (trim + lowercase compare);
  - expected edges present **and bound at both ends** (`startBinding` and
    `endBinding` set), matched through bindings to the endpoint labels;
  - no unbound line inside the diagram's group;
  - no overlapping node boxes (allow a small tolerance);
  - expected count of elements (no duplicates).
- Emit one JSON line per task + a Markdown summary table.

### Task set (start with ~15; these are the ones that matter)

Canned prompts, e.g.:

1. "Draw a deployment pipeline: unit tests, linting and dependency updates all
   into build, then smoke tests, then a trivy scan, then deployment."
2. "Add a step called 'generate security report' between the trivy scan and the
   deployment." (follow-up turn on the same board)
3. "Two clients and one server; draw HTTP and WebSocket as two separate arrows."
4. "Group the storage nodes (Postgres, Redis) and connect the server to both."
5. "Rename 'build' to 'compile' and remove 'linting'."
6. "Branch from build: one path to staging, one to production."
7. "Draw a decision diamond-ish flow: user → login → (success) dashboard or
   (failure) error page." (two labels out of one node)
8. "Import this Mermaid text: …" (exercise `import_mermaid`).
9. "Make the flow vertical (top to bottom)."
10. "Add a node before the first step and after the last."
11–15: variations that expose the old failure modes — same element added twice,
    a renamed node followed by an edge through it, three parallel inputs, one
    node with two outgoing labelled edges, a diagram on a board that already has
    unrelated content (placement).

Each task declares: `prompt`, `expectNodes[]`, `expectEdges[[from,to]]`,
optional `maxTurns`, optional follow-up prompts. For edit tasks, the expectation
applies after the last turn.

### A/B comparison (the point)

Run the same task set twice, same model, same temperature: once with
`MORI_MCP_MODE=diagram`, once with `draw`. Report:

| surface | valid at first attempt | mean turns | mean tool calls | mean tokens | unbound edges |
|---|---|---|---|---|---|

Also record *why* a run failed (last error text is often the interesting part).

### Acceptance criteria

- `node mcp/eval/run.mjs --mode diagram --model <id>` runs end to end against a
  throwaway server and prints a table.
- The harness fails loudly when a task cannot be scored (no board, no token).
- Results for at least two models (one deliberately weak) are in
  `mcp/eval/README.md`, with the diagram-vs-draw delta.
- Existing suites still pass: `node scripts/mcp-e2e.mjs`,
  `cd server && cargo test`, `cd client && npm run e2e`.
- Commit at sensible points; update `CHANGELOG.md` under `[Unreleased]`.

## 4. Running things on the new machine

```sh
# adapter + harness deps
cd mcp && npm ci && npm run build

# server used by mcp-e2e / eval (needs a compiled binary!)
cd ../server && cargo build          # mcp-e2e runs target/debug/mori-server
cd .. && node scripts/mcp-e2e.mjs
```

Pitfalls learned the hard way:

- **`cargo build`, not just `cargo test`, before running the Playwright or MCP
  suites** — they execute the prebuilt debug binary.
- The server drops unknown element fields (serde). Deploy/run the **server before
  the client** when a field is added. `meta` and the structured diagram response
  rely on the current server.
- `client/e2e` identity is simulated with `?as=<name>` in dev auth; MCP edits use
  an API token (`POST /api/tokens`, board-scoped).
- Ports: `scripts/mcp-e2e.mjs` uses `3998`, `scripts/e2e.mjs` uses `3999`. Pick
  something else again for the eval (e.g. `3997`) so they can run in parallel.
- The adapter holds one WebSocket per board and awaits `APPLY`; do not share one
  adapter process across concurrent tasks on the same board.

## 5. Conventions

- Docs first. If the harness reveals an API gap, write it down (CHANGELOG +
  `mcp/README.md`) before or with the fix.
- Conventional-ish commit messages (`feat(mcp):`, `fix:`, `docs:`, `test:`).
- Keep core/client untouched for MCP-only work; extensions stay in
  `client/src/extensions/plugins/`.
- Mermaid stays a **frozen flowchart subset** inside `mcp/`; do not grow it.
- Never commit secrets, temp specs, screenshots or `*.tgz` artifacts. `git
  status` is checked before every commit.

## 6. Known follow-ups (do not start unless asked)

- **Batched edits**: each element write is a separate `EDIT`/`APPLY`, so a
  wholesale regeneration is N undo steps for a human. A batched frame is a small
  protocol change (server + client + docs) and would help every agent write.
- Semantic containers/lanes (`containers: [{label, nodes}]`) for architecture
  diagrams.
- Font-metric-accurate node sizing (sizes are estimated today).
- An undo-grouping story for agent actions (one Cmd+Z per agent *turn* rather
  than per element) — related to batching.

## 7. Questions already answered (don't re-litigate)

- `boardId` is required on every mutation; no implicit board.
- Connector endpoints are exclusive: bound (`fromId`/`toId`) or freehand, never
  both; sides/anchors require an element id.
- Unknown ids/names are errors, never silent no-ops.
- Diagram element ids are deterministic; the MCP records `meta.diagramKey` on
  nodes (additive board field; the server must be current).
- The default surface is `diagram`; `draw` exists for touch-ups and freeform.

## 8. When you are done

- Push the branch; report the results table and the raw JSON path.
- Summarise: what the numbers say, what still fails on the weak model, and the
  next smallest change that would move those numbers.
