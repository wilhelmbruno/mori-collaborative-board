# Workshop MCP Helpers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add generic draw-mode MCP helpers for visual regions (sections/buckets) and batch arrangement, plus generic region metadata and suggest-first guidance.

**Architecture:** A pure `mcp/src/workshop.ts` module builds ordinary rectangle + header-text region elements and computes deterministic grid placement. `mcp/src/index.ts` registers two new draw-mode tools on the existing batch/edit path (`create_regions`, `arrange_elements`), adds region metadata to `get_board` summaries, and documents suggest-first usage. No server/protocol/board-format changes.

**Tech Stack:** Node/TypeScript MCP adapter, `node:test`, existing `MoriClient` batches.

**Spec:** `docs/superpowers/specs/2026-12-30-workshop-view-and-mcp-design.md`

## Global Constraints

- Regions/buckets are visual only: ordinary rectangle + standalone header text, shared `groupId`, no special app behaviour or membership.
- Region box/header carry `meta.regionId` and `meta.regionLabel`; header text sits above the box’s top-left edge; both are sent to the back in z-order as one batch (box before header).
- `create_regions` and `arrange_elements` are draw-mode tools only; existing diagram-mode tools and defaults stay unchanged.
- Region tools are generic, not post-it-specific; any element type can be handled/arranged.
- `arrange_elements`: ids in given order; `x/y` = block top-left; uniform cells = largest selected element width/height; default `columns = ceil(sqrt(n))`; default gaps = 20 board units; each element top-left aligned in its cell.
- Apply-on-request guidance: agents must propose categories first and only mutate after explicit facilitator confirmation; mutations are batches/one undo step.
- No protocol/wire version changes.

## Review Focus

- Buckets created after existing notes must not cover or steal clicks: z-order batch sends box/header to the back.
- Region enrichment must not imply membership; notes stay independent ordinary elements.
- Arrangement with heterogeneous sizes/rotated or connector elements must avoid overlaps in uniform cells and reflow bound connectors in the same batch.
- Missing/invalid ids and empty arrays fail loudly, not silently.
- Suggest-first instructions must not be contradicted by tool descriptions/README; diagram-mode contract remains narrow.

---

### Task 1: Pure workshop region and arrangement helpers

**Files:**
- Create: `mcp/src/workshop.ts`
- Test: `mcp/test/workshop.test.mjs`
- Modify: `mcp/package.json` (add new test file to `test` script)

**Interfaces:**
- Consumes: `anchors.elementBounds`, `spatial.Box`, `shapes.rectangle`, `shapes.text`, `shapes.elementOrigin`, `shapes.translate`, `ElementRecord` from `./moriClient.js`.
- Produces:
  - `export const REGION_META_ID = 'regionId'; export const REGION_META_LABEL = 'regionLabel'; export const DEFAULT_GAP = 20;`
  - `export interface RegionSpec { label: string; x: number; y: number; width: number; height: number; strokeColor?: string; fillColor?: string; }`
  - `export interface RegionResult { label: string; rectangleId: string; headerId: string; groupId: string; bounds: Box; }`
  - `export function createRegion(spec: RegionSpec): { rectangle: ElementRecord; header: ElementRecord; result: RegionResult }` — rectangle at `x,y,width,height`; header text `label` at `x, y - 32`; shared fresh `groupId`; both elements get `meta: { [REGION_META_ID]: groupId, [REGION_META_LABEL]: label }`; result bounds = box bounds.
  - `export interface ArrangeOptions { ids: string[]; x: number; y: number; columns?: number; gapX?: number; gapY?: number; }`
  - `export interface ArrangeResult { elements: ElementRecord[]; placed: Array<{ id: string; x: number; y: number }>; bounds: Box; }`
  - `export function arrangeElements(boardElements: ElementRecord[], options: ArrangeOptions): ArrangeResult` — clones/moves only selected elements; throws on empty ids, missing id, or non-positive columns; computes max element bounds width/height; exposes deterministic `placed` origins and combined bounds.

- [ ] **Step 1: Write failing helper tests**

Create `mcp/test/workshop.test.mjs`:

```js
import assert from 'node:assert/strict';
import test from 'node:test';

import { arrangeElements, createRegion } from '../dist/workshop.js';

test('createRegion builds a grouped visual box with header metadata', () => {
  const { rectangle, header, result } = createRegion({
    label: 'Ideas', x: 100, y: 200, width: 400, height: 300,
  });
  assert.equal(rectangle.type, 'rectangle');
  assert.equal(header.type, 'text');
  assert.equal(header.text, 'Ideas');
  assert.equal(header.x, 100);
  assert.equal(header.y, 168);
  assert.equal(rectangle.groupId, header.groupId);
  assert.equal(rectangle.meta.regionId, result.groupId);
  assert.equal(header.meta.regionLabel, 'Ideas');
  assert.deepEqual(result.bounds, { x: 100, y: 200, width: 400, height: 300 });
});

test('arrangeElements packs ids in order into uniform cells with defaults', () => {
  const elements = [
    { id: 'a', type: 'rectangle', x: 50, y: 50, width: 100, height: 80 },
    { id: 'b', type: 'rectangle', x: 0, y: 0, width: 200, height: 50 },
    { id: 'c', type: 'rectangle', x: 500, y: 500, width: 50, height: 120 },
  ];
  const result = arrangeElements(elements, { ids: ['a', 'b', 'c'], x: 20, y: 40 });
  // n=3 → columns=ceil(sqrt(3))=2; maxW=200, maxH=120, gap=20 →
  // cells 220×140: a→(20,40), b→(240,40), c→(20,180).
  assert.deepEqual(result.placed, [
    { id: 'a', x: 20, y: 40 },
    { id: 'b', x: 240, y: 40 },
    { id: 'c', x: 20, y: 180 },
  ]);
});

test('arrangeElements honours explicit columns/gaps and fails loudly on bad ids', () => {
  const elements = [
    { id: 'a', type: 'rectangle', x: 0, y: 0, width: 100, height: 80 },
    { id: 'b', type: 'rectangle', x: 0, y: 0, width: 120, height: 60 },
  ];
  const result = arrangeElements(elements, {
    ids: ['b', 'a'], x: 0, y: 0, columns: 1, gapX: 10, gapY: 5,
  });
  assert.deepEqual(result.placed, [
    { id: 'b', x: 0, y: 0 },
    { id: 'a', x: 0, y: 65 },
  ]);
  assert.throws(() => arrangeElements(elements, { ids: ['missing'], x: 0, y: 0 }), /missing/);
  assert.throws(() => arrangeElements(elements, { ids: [], x: 0, y: 0 }), /ids/);
});
```

- [ ] **Step 2: Run test and verify it fails**

Run: `cd mcp && npm run build && node --test test/workshop.test.mjs`  
Expected: FAIL (module not found / helpers missing).

- [ ] **Step 3: Implement `mcp/src/workshop.ts`**

Use `shapes.rectangle`/`shapes.text` for construction, `randomUUID()` for group/ids, `anchors.elementBounds` for layout bounds and `shapes.elementOrigin`/`translate` for moving selected elements. Do not mutate input elements; clone the selected elements before translating. Compute `bounds` as the union of all selected elements’ post-layout bounds.

- [ ] **Step 4: Add test file to package script and verify**

Update `mcp/package.json` `test` script to include `test/workshop.test.mjs`.  
Run: `cd mcp && npm test`  
Expected: all tests pass (existing diagram/anchors + new workshop tests).

- [ ] **Step 5: Commit**

```bash
git add mcp/src/workshop.ts mcp/test/workshop.test.mjs mcp/package.json
git commit -m "feat(mcp): add workshop region and arrangement helpers"
```

---

### Task 2: Register generic MCP tools and summary metadata

**Files:**
- Modify: `mcp/src/index.ts`
- Modify: `scripts/mcp-e2e.mjs` (add tool-list/call smoke checks)
- Test: `mcp/test/workshop.test.mjs` (add any pure-normalization coverage needed)

**Interfaces:**
- Consumes: `createRegion`, `arrangeElements`, `REGION_META_ID`, `REGION_META_LABEL` from Task 1; existing `commitEdits`, `client`, `applyLocal`, `anchors`, `diagram.elementLabel`, `shapes`.
- Produces:
  - `create_regions` tool (draw mode): schema `boardId`, `regions: RegionSpec[]` (min 1; label non-empty; width/height positive; optional stroke/fill colors). One `commitEdits` batch with all rectangle/header upserts followed by `{ op: 'reorder', ids: [...allRegionElementIds], position: 'back' }`; returns `{ regions: RegionResult[] }`.
  - `arrange_elements` tool (draw mode): schema `boardId`, `ids: string[]` (min 1), `x`, `y`, optional `columns` positive int, `gapX`/`gapY` non-negative. Fetch board, call `arrangeElements`, batch-upsert only moved elements (plus reflow via `commitEdits`), return `{ placed, bounds }`.
  - `get_board({ summary: true })` entries add `regionId` and `regionLabel` (`null` when absent) from element `meta`.
  - `DRAW_INSTRUCTIONS` / tool descriptions explain generic regions + suggest-first apply-on-request workflow.

- [ ] **Step 1: Add e2e smoke expectations for the new tools**

In `scripts/mcp-e2e.mjs` draw-mode section:
- Add `create_regions` and `arrange_elements` to the required `tools/list` names.
- Call `create_regions` with a bucket, assert returned `rectangleId/headerId/groupId`, then create two rectangles and call `arrange_elements` into that bucket; verify via `get_board` (full and summary) that region metadata appears and both rects reordered/packed as returned.
- Verify `get_board` summary entries have `regionId`/`regionLabel` (null for non-region content).

- [ ] **Step 2: Run build and verify the new smoke script fails**

Run: `cd mcp && npm run build` (expected succeed), then with the built server/client run `node scripts/mcp-e2e.mjs`; expected FAIL on missing `create_regions` in `tools/list`. If server/client binaries are absent, build them first or use the unit test suite as the red gate for Task 1 and the smoke script after Task 2; do not skip the smoke script in final verification if the workspace can build it.

- [ ] **Step 3: Implement tool registration and metadata**

In `mcp/src/index.ts`:
- Import `* as workshop` and `workshop` types.
- Extend `get_board` summary mapping with `regionId` / `regionLabel`.
- Add `create_regions` under `if (drawMode)` near other shape tools: map specs via `workshop.createRegion`, collect upserts `[rectangle, header]` and reorder ids `[rectangle.id, header.id]` per region in order; call `commitEdits(id, board.elements, [...upserts, { op: 'reorder', ids: reorderIds, position: 'back' }])`; return results. `commitEdits`’ local `applyLocal` ignores reorder (correct for reflow); batch wire includes it.
- Add `arrange_elements` under `if (drawMode)`: fetch board; call `workshop.arrangeElements(board.elements, args)`; call `commitEdits` with upsert edits for result.elements; return placed/bounds.
- Update `DRAW_INSTRUCTIONS` with: regions are visual boxes (sections/buckets), any element type works, suggest categories first and wait for explicit confirmation before `create_regions`/`arrange_elements`, then apply as batches. Update tool descriptions with the exact contract values (defaults 20px, columns ceil(sqrt(n)), x/y top-left).
- Do not add tools to diagram mode.

- [ ] **Step 4: Verify**

Run: `cd mcp && npm run typecheck && npm test`  
Expected: PASS. If the built server/client exist, run `node scripts/mcp-e2e.mjs` and expect PASS.

- [ ] **Step 5: Commit**

```bash
git add mcp/src/index.ts scripts/mcp-e2e.mjs mcp/test/workshop.test.mjs
git commit -m "feat(mcp): add create_regions and arrange_elements tools"
```

---

### Task 3: Agent guidance and documentation

**Files:**
- Modify: `docs/architecture/agent-integration.md`
- Modify: `mcp/README.md`
- Modify: `README.md`
- Modify: `CHANGELOG.md`

**Interfaces:**
- Consumes: tool contracts from Task 2.
- Produces: docs consistent with draw mode, generic regions/arrangement, suggest-first workflow, and config note (`MORI_MCP_MODE=draw` for setup/arrangement).

- [ ] **Step 1: Update documentation**

Document:
- Draw-mode tools `create_regions` and `arrange_elements` with their generic contract/defaults and that regions are visual boxes only (no membership/automatic grouping; any element can be arranged).
- Suggested workshop flow: read board → propose categories/buckets (no mutations) → facilitator confirms → create buckets/arrange elements in batches; human undo can revert agent batches.
- `get_board` summary includes `regionId`/`regionLabel` metadata; containment is inferred geometrically.
- README highlights: bounded zoom, magnetic grid menu toggle, generic MCP regions/arrangement; update existing “no zoom” wording.
- CHANGELOG `[Unreleased]` entries under Added/Changed.

- [ ] **Step 2: Verify docs references and full suite**

Run: `make verify`  
Expected: exit 0 (includes Rust/MCP/client test suites and Playwright). If only MCP changed, `cd mcp && npm test` must pass; full `make verify` is the gate before handoff.

- [ ] **Step 3: Commit**

```bash
git add docs/architecture/agent-integration.md mcp/README.md README.md CHANGELOG.md
git commit -m "docs: document workshop MCP helpers"
```
