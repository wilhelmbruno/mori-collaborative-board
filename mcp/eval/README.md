# MCP eval harness

A small, reproducible harness that asks a model to build diagrams through the
Mori MCP adapter, then scores the **board the server stored** — not the model's
claims. Its purpose is to put numbers behind the diagramming-surface hypothesis:

> With `MORI_MCP_MODE=diagram`, a weaker model produces a correct, fully-bound
> diagram in fewer calls and fewer tokens than with `draw`, where it tends to
> create boxes one at a time, lose ids, or leave connectors unbound.

Everything is local and disposable: the harness spawns its own server, uses a
temporary SQLite database, and gives every task a fresh board and a
board-scoped API token.

## Layout

```
mcp/eval/
  README.md     # this file, including the results table
  tasks.json    # prompts + structural expectations (15 tasks)
  run.mjs       # spawn server/adapter, drive the model, score, report
  models.mjs    # OpenAI-compatible + Anthropic adapters, plus an offline mock
  score.mjs     # structural scoring against the stored board
  score.test.mjs  # node:test coverage for the scoring rules
  results/      # generated JSONL (gitignored)
```

## Prerequisites

The harness runs the **compiled** server and adapter:

```sh
(cd server && cargo build)      # target/debug/mori-server
(cd mcp && npm ci && npm run build)   # dist/index.js
```

You do **not** need `client/dist`; the harness serves API/WebSocket traffic only.

## Keys

Keys are read from the environment and never written to disk or printed.

| Provider | Variable | Default base URL |
|---|---|---|
| OpenAI-compatible | `OPENAI_API_KEY` | `https://api.openai.com/v1` (`OPENAI_BASE_URL`) |
| Anthropic | `ANTHROPIC_API_KEY` | `https://api.anthropic.com` (`ANTHROPIC_BASE_URL`) |
| Local / other OpenAI-compatible | optional with `--base-url` | pass `--base-url` or `OPENAI_BASE_URL` |

`--provider` is inferred from the model name (`claude*` → Anthropic), or set it
explicitly. `--provider mock` needs no key and makes no network calls.

## Run it

```sh
# One surface
node mcp/eval/run.mjs --mode diagram --model gpt-4o-mini

# Compare surfaces with the same model
node mcp/eval/run.mjs --mode both --model gpt-4o-mini

# A deliberately weak model, same prompt set
node mcp/eval/run.mjs --mode both --model claude-3-5-haiku-latest

# Offline harness self-test (not a model)
node mcp/eval/run.mjs --mode both --provider mock
```

Useful flags: `--tasks pipeline,branch` to run a subset, `--max-turns`,
`--temperature`, `--out path.jsonl`, `--port` (default `3997`), `--verbose`.

The harness prints one line per task, a Markdown summary table, and the path to
the raw JSONL. It exits non-zero on infrastructure failures (no server, no
board, no token, missing key) and zero when the run completed — task failures
are measurements, not harness errors.

Run the scoring tests with:

```sh
node --test mcp/eval/score.test.mjs
```

## Isolation and safety

- Server: `MORI_AUTH_MODE=dev`, `MORI_ENV=eval`, a throwaway SQLite file in a
  temp directory, `MORI_BIND=127.0.0.1:<port>`. It never points at a live Mori.
- Each task: `POST /api/boards` then `POST /api/tokens` with `boardId`, so
  edits are scoped to that task's board.
- The adapter is spawned per task and closed afterwards; one WebSocket per board
  is never shared across tasks.
- `--keep-server` keeps the temp database for debugging; otherwise it is
  removed.

## Task set

Each task declares `prompts[]` (one or more turns), `expectNodes`, and
`expectEdges` (`[from, to]` or `[from, to, label]`). Some also declare
`expectDirection`, `expectGroups`, `allowedTextLabels` (annotations that do not
count as stray elements), `seed` (pre-existing content), or `maxTurns`. For edit
tasks the expectation applies **after the last prompt**.

| Id | What it exercises |
|---|---|
| `pipeline` | Three inputs into one node, then a chain |
| `insert-step` | Insert a node between two existing ones (follow-up turn) |
| `two-clients` | Two sources, two separately labelled arrows |
| `storage-group` | Group two nodes and connect both |
| `rename-and-remove` | Rename a node and delete another |
| `branch` | One node with two outgoing edges |
| `decision-flow` | Two labelled edges out of one node |
| `mermaid-import` | `import_mermaid` with edge labels |
| `direction-change` | Re-lay an existing diagram vertically |
| `add-ends` | Add a node before the first and after the last |
| `single-node` | Do not create the same node twice |
| `rename-then-edge` | Add an edge through a renamed node |
| `three-inputs` | Three parallel inputs |
| `two-outgoing-labels` | One node, two labelled outgoing edges |
| `placement` | Draw below pre-existing content without overlapping it |

## Scoring

After every assistant turn the harness reads `GET /api/boards/{id}` with the
task's token and checks the stored elements.

- **Nodes**: every expected label is present the expected number of times, on a
  `rectangle` or `ellipse`; no duplicate, unexpected, or unlabeled shapes.
- **Edges**: every expected `from → to` exists as a `line` whose
  `startBinding`/`endBinding` resolve to nodes with those labels; an expected
  edge label must match too.
- **Bound at both ends**: every line must bind to a real node at both ends.
  This is the core check — an unbound connector does not count as an edge.
- **Layout**: expected edges flow in the declared direction (`right`/`down`);
  node boxes (including seeded content) do not overlap by more than a graze.
- **Groups**: each expected group's nodes share a non-null `groupId`.
- **Count**: `elements.length` equals expected nodes + expected edges, so a
  duplicate box or an extra connector fails the task. A task may allow specific
  text annotations (`allowedTextLabels`), e.g. the “Storage” label used to name
  a group on the draw surface; those are not counted as clutter. Text elements
  tagged `meta.kind = "diagram-container-label"` are always treated as the
  adapter's container labels, not as nodes or stray content.

`firstValidTurn` is the first assistant turn whose post-turn board passes;
`null` means it never did. In the summary, **valid at first attempt** means
valid within one assistant turn per prompt plus one discovery turn (e.g. an
initial `list_boards`), so multi-prompt edit tasks and board discovery are not
penalised as repairs.

## Results

### Harness self-test (synthetic — not a model)

`--provider mock` is a deterministic offline persona used to verify the harness.
On the diagram surface it writes the expected structure in one call. On the draw
surface it deliberately acts like the old failure mode: boxes one at a time,
freehand connectors with no bindings. These numbers prove the scoring works;
**they are not evidence about any model**.

| surface | passed | valid at first attempt | mean turns | mean tool calls | mean tokens | unbound edges |
|---|---|---|---|---|---|---|
| diagram | 15/15 | 15/15 | 2.4 | 1.0 | 0 | 0 |
| draw | 1/15 | 1/15 | 3.4 | 6.4 | 0 | 40 |

The one draw pass is `single-node`, which has no edges to leave unbound.

### On-prem LiteLLM results

Both models ran through the same LiteLLM endpoint
(`https://maaspoc.intern.goteborg.se/v1`), temperature 0, the same 15 tasks, and
a throwaway server/board per task. The credential came from the existing Zed
provider configuration and is not stored in this repo. These runs include the
semantic-container surface.

| model | surface | passed | valid at first attempt | mean turns | mean tool calls | mean tokens | unbound edges |
|---|---|---|---|---|---|---|---|
| `openai/gpt-oss-120b` | diagram | 15/15 | 10/15 | 3.8 | 2.4 | 7,520 | 0 |
| `openai/gpt-oss-120b` | draw | 15/15 | 0/15 | 5.4 | 4.0 | 17,956 | 0 |
| `Mistral-Medium-3.5-128B` | diagram | 15/15 | 10/15 | 3.8 | 2.4 | 12,093 | 0 |
| `Mistral-Medium-3.5-128B` | draw | 15/15 | 1/15 | 5.7 | 4.3 | 34,911 | 0 |

Delta (`draw` − `diagram`, same model):

| model | Δ mean turns | Δ mean tokens |
|---|---|---|
| `openai/gpt-oss-120b` | +1.6 | +10,436 |
| `Mistral-Medium-3.5-128B` | +1.9 | +22,818 |

What the numbers say:

- **The diagram surface is materially cheaper.** It cut turns by roughly 30% and
  tokens by **58–65%** on both models. The draw surface carries a much larger
  tool schema on every request, and models spend extra turns on discovery and
  verification even when they eventually reach for `create_diagram`.
- **Semantic containers close the only correctness gap.** Before containers,
  Mistral diagram mode failed `storage-group` by regenerating the diagram to
  express the group (14/15). With `containers`, it authors the whole thing in
  one `create_diagram` call (`list_boards`, `create_diagram`) and passes 15/15.
  The adapter's visible container label is recognised as an annotation by the
  scorer, not counted as stray content.
- **The old unbound-connector failure still did not appear.** Both models
  produced fully bound connectors on both surfaces (0 unbound edges). In draw
  mode they still preferred `create_diagram` over box-by-box authoring, so the
  delta here is cost, not correctness.
- **The remaining cost is the draw surface itself.** Both surfaces are now
  15/15; the difference is the tool schema, discovery turns and verification.
  If the goal is to move the draw numbers, the next smallest change is to trim
  that schema (or split diagram work out of draw mode again), not to add more
  diagram features.

Raw JSONL for these runs is under `mcp/eval/results/` (gitignored); the exact
files are `run3-gpt-oss-{diagram,draw}.jsonl` and
`run3-mistral-{diagram,draw}.jsonl`.

## Reading the raw JSONL

One object per task, then a `summary` object per surface:

```jsonc
{
  "type": "task", "mode": "diagram", "model": "openai:...", "task": "pipeline",
  "success": true, "firstValidTurn": 1, "turns": 2, "toolCalls": 1,
  "toolSequence": ["list_boards", "create_diagram"], "tokens": 1840,
  "lastError": null, "failures": [],
  "checks": { "nodes": {...}, "edges": {...}, "direction": {...}, "layout": {...},
              "groups": {...}, "count": {...} },
  "stats": { "elements": 13, "nodes": 7, "lines": 6, "unboundEdges": 0, ... }
}
```

Failed tasks also carry a compact `diagnostics.elements` list (type, label,
groupId, bindings, bounds) so the reason is visible without the temp database.

`results/` is gitignored; copy a run somewhere if you want to keep it.

## Notes for extending the harness

- Keep scoring server-side. A model saying “done” is not a result.
- Add tasks to `tasks.json`; no code changes are needed. Prefer explicit labels
  (e.g. `Client A` / `Client B`) so expectations are unambiguous.
- The adapter holds one WebSocket per board and serialises edits; do not share
  an adapter process across concurrent tasks on the same board.
- The mock is a harness test only. Do not add model-specific hacks to it.
