# Changelog

All notable changes to Mori are documented here.

Releases follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html) for the
**product** (the git tag, container image, and MCP package). The board format,
wire protocol, and extension API carry their own versions — see **Versioning** in
`README.md`. From `1.0.0` onward, breaking changes need a major bump, new
features a minor bump, and fixes a patch release.

## [Unreleased]

### Changed

- **CI runs once per change.** PRs run the full required gates; merges to `main` no longer re-run CI/CodeQL, release tags only build/scan/publish/sign the image after an ancestry check, and the daily full rebuild became a weekly `audit` job. `main`/`sha-*` images are no longer published.

## [1.3.5] — 2027-01-01

### Added

- **Parser fuzzing and property tests.** Added `proptest` property tests for frame decoding, JSON payloads, boards, and invite/session tokens, plus `cargo-fuzz` targets (`server/fuzz`) and a weekly scheduled `fuzz` workflow (`make fuzz-smoke`).
- **Apache-2.0 license.** Added the `LICENSE`/`NOTICE` files, package metadata (server, client, MCP), and image license label.

### Fixed

- **Delayed own echoes rolling back newer edits.** Normalize default/null server fields when matching pending local edits against their APPLY echoes, so a delayed echo of an earlier creation cannot wipe a newer local label or edit.
- **CI Node 24 compatibility.** Updated Dependency Review Action to v5.0.1 (Node 24 runtime) and removed stale Node 20 engine metadata from the MCP package manifest.

## [1.3.4] — 2027-01-01

### Added

- **Database shape plugin.** New **Database** tool (hotkey `d`) draws a stylized barrel/cylinder with optional text through the extension API (`client/src/extensions/plugins/database.ts`).

## [1.3.3] — 2026-12-31

### Added

- **Image signing and attestations.** Published images are signed by digest with keyless cosign via GitHub Actions OIDC, the CycloneDX SBOM is attached as a cosign attestation, and SLSA build provenance is attested and pushed to the registry (`make sign`, `actions/attest-build-provenance`).
- **CI security gates.** Added CodeQL SAST for JavaScript/TypeScript and Rust, GitHub Dependency Review on pull requests, and `cargo-deny` policy checks (`make deny`, wired into `make audit`). CI now runs the PostgreSQL-backed Rust tests during `make verify`; repository secret scanning and push protection are enabled natively in GitHub.

## [1.3.2] — 2026-12-31

### Fixed

- **Early edits before `WELCOME`.** Edits made before the initial WebSocket snapshot arrives are queued and replayed after the authoritative `WELCOME`, preventing a late snapshot from wiping optimistic changes (such as a just-committed shape label) and breaking subsequent interactions.

## [1.3.1] — 2026-12-31

### Added

- **Configurable JSON logs.** `MORI_LOG_FORMAT=json` emits structured JSON log lines to stdout for log aggregation; the default remains human-readable `text`, and invalid values fail startup with a clear error.

### Changed

- **Release image tags.** `latest` now tracks the newest stable release: pushes to `main` publish only `sha-<12>` and `main`, stable `vX.Y.Z` tags publish `vX.Y.Z`, `X.Y.Z`, and `latest`, and pre-release tags such as `v1.4.0-rc.1` publish version tags without moving `latest`. Release builds no longer push `sha-<12>`, avoiding collisions with the main build of the same commit.

### Fixed

- **Concurrent user upsert.** `upsert_user` now tolerates conflicts on both the user `id` and `(issuer, subject)` keys, preventing duplicate-key startup failures when multiple replicas seed or authenticate the same user simultaneously.
- **WebSocket dependency advisories.** Upgraded the `ws` dependency to `8.23.4` in the client and MCP adapter, resolving GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525.

## [1.3.0] — 2026-12-30

### Added

- **Optional multi-replica Redis/Valkey fanout.** Setting `MORI_REDIS_URL` enables distributed mode (PostgreSQL required): edits serialize through row-locked Postgres transactions, while Redis/Valkey carries APPLY/presence/cursor/board-delete fanout, TTL presence, and fail-closed health signalling across replicas. Unset keeps the zero-broker single-instance path. Includes grace-period reconciliation, rolling drain/readiness (`MORI_DRAIN_DELAY_SECS`, `MORI_SHUTDOWN_GRACE_SECS`, `MORI_RECONCILE_SECS`), and a two-pod `make fanout-e2e` integration suite.

### Changed

- **Rolling-shutdown drain.** SIGTERM now marks `/readyz` unhealthy and rejects new WebSocket upgrades during `MORI_DRAIN_DELAY_SECS` before closing existing sockets and stopping; graceful shutdown is bounded by `MORI_SHUTDOWN_GRACE_SECS`.

## [1.2.0] — 2026-12-30

### Added

- **Client-local zoom.** A bounded camera (25%–100%) zooms around the pointer via
  **Ctrl/Cmd+wheel** (trackpad pinch), Safari `gesture*` events, and two-finger
  touch pinch; a toolbar zoom group (−, percentage, +) and **Fit drawing** (`0`
  or `Cmd/Ctrl+0`) fit the content with padding, capped at 100%. The camera is
  per client, never persisted, and never exported.
- **Magnetic grid snapping.** A per-user **Show/hide grid** menu item (persisted
  in `localStorage`) draws a subtle theme-aware grid behind the board and gently
  snaps move/draw/resize gestures to the nearest 20-unit line within 8 screen
  pixels. Shift constraints win for that step, the magnetic radius scales with
  zoom, and the grid thins out at low zoom. Grid lines are view chrome and never
  exported.
- **Generic MCP workshop helpers (draw mode).** `create_regions` creates visual
  section/categorisation buckets as one batch of ordinary background rectangles
  plus grouped header text tagged with `meta.regionId` / `meta.regionLabel` and
  sent to the back of z-order. `arrange_elements` packs any selected elements
  into a uniform-cell grid (default `columns = ceil(sqrt(n))`, `gapX`/`gapY` =
  20) in one batch with connector reflow. Both are draw-mode only; no membership or
  post-it-specific behaviour is added. `get_board({ summary: true })` now always
  includes `regionId` and `regionLabel` keys per element (`null` when the element
  is not in a region) so agents can infer containment geometrically.

### Changed

- **Suggest-first MCP guidance.** Draw-mode instructions, `mcp/README.md` and
  `docs/architecture/agent-integration.md` now describe the workshop flow: read
  the board, propose categories/buckets as text with no mutations, and apply
  only after explicit facilitator confirmation as batches (one undo step each).
- **Smaller rotation cursor.** Scale the custom Q-drag rotation cursor SVG (and
  its hotspot) to 75% so it sits closer to the stock cursor sizes.

## [1.1.2] — 2026-12-29

### Fixed

- **Stale own-edit echoes no longer roll back local state.** The client now
  ignores the server `APPLY` echo of edits it already applied optimistically
  (matching pending local edits), so a delayed echo cannot overwrite a newer
  local undo/redo and suppress the corresponding edit to the server.

## [1.1.1] — 2026-12-29

### Fixed

- **Live drag modifiers.** Q and Alt/Option now behave like held modifiers for
  the whole drag rather than latching: releasing Q returns to moving from the
  original position (pressing it again resumes rotation), and releasing
  Alt/Option removes the live copy and resumes moving the original. Shift
  already worked this way, and now also re-applies immediately when pressed or
  released without further pointer movement. The active-gesture cursor follows
  the held modifiers (releasing Q or Option clears the rotation/copy cursor).

## [1.1.0] — 2026-12-29

### Added

- **Weekly GHCR cleanup.** `.github/workflows/cleanup-ghcr.yml` runs every
  Monday (and on manual dispatch) with `actions/delete-package-versions` to
  delete untagged GHCR package versions, keeping the 10 most recent untagged
  versions; all tagged versions are untouched.

### Changed

- **Mid-drag Option and Q modifiers.** Pressing **Alt/Option** while dragging a
  selection (or group) now restores the originals at their start position and
  continues dragging a fresh copy, including after switching to a Q rotation
  (in either modifier order); pressing **Q** mid-drag restores the selection to
  its original position and switches the gesture into a rotation. Shift
  constraints and snapping continue to apply during the drag/rotation.
- **Modifier cursors.** Holding **Q** over a rotatable element shows a rotation
  cursor (taking precedence over Option), and holding **Alt/Option** over any
  element shows the copy cursor. The cursor updates immediately on key press
  and follows the active gesture during a drag; resize handles win over both.

## [1.0.0] — 2026-12-29

### Added

- **Explicit database migrations.** Schema changes now live in embedded
  per-dialect SQL migrations (`server/migrations/sqlite/`,
  `server/migrations/postgres/`) applied with `mori-server migrate`
  (`make migrate`, a Compose one-shot `migrate` service, and the image's
  `migrate` subcommand). The baseline adopts existing databases without data
  loss; the server refuses to start with pending migrations. Includes fresh,
  legacy-adoption, idempotency, pending-detection and Postgres tests.
- **Rigid group rotation.** `Q`+drag on a multi-selection now rotates the
  selection as a rigid group about the centre of its bounds: rectangles,
  ellipses and text orbit the pivot keeping their relative positions and
  angles, free connectors rotate their points with the group, and bound
  connectors reflow and stay attached. Single-element rotation is unchanged,
  and Alt-duplicate/undo act on the whole group.
- **More regression coverage.** Rotation tests cover redo, Alt-duplicate bound
  connector remapping, mixed ellipse/text/already-rotated selections, draw.io
  text/ellipse rotation, and rotated inline editors; accessibility tests check
  focus-ring changes and dark-theme state; the license checker fails closed on
  missing `node_modules`/malformed manifests.

### Changed

- **Absolute 15° rotation snapping.** Holding Shift while rotating now snaps
  the clicked element's resulting angle to the nearest 15° step (including 0°),
  so an off-grid element can be straightened and its resize handles return,
  while relative angles within a group are kept.
- **`latest` container tag.** Publishing to GHCR now also moves a `latest` tag
  on every publish (`main` pushes and `v*` tags), alongside the immutable
  `sha-<12>` tag. `scripts/publish-tags.mjs` reserves `latest` (so a `vlatest`
  tag is skipped) and the workflow tests cover the new tag.
- **Documentation and backlog cleanup.** Excalidraw export is deferred to the
  post-1.0 backlog; the append-only edit log is recorded there as the preferred
  path to a CRDT; stale open questions and deployment/architecture docs were
  reconciled with the implemented code.

### Fixed

- **Rotation in draw.io export and rotated inline editors.** draw.io output now
  carries each shape/text element's rotation; double-click editing a rotated
  shape label or standalone text shows the editor rotated around the element's
  centre.

## [0.7.0] — 2026-12-29

### Added

- **Published images to GitHub Container Registry.** `.github/workflows/ci.yml`
  now triggers on `v*` tags as well as `main`; after the gates pass, the same
  scanned/smoke-tested image is pushed to
  `ghcr.io/wilhelmbruno/mori-collaborative-board` — on `main` pushes tagged
  `sha-<12>` and `main`, and on `v*` tag pushes tagged `sha-<12>`, `vX.Y.Z` and
  `X.Y.Z` (`linux/amd64` only for now). Authentication uses the workflow's
  built-in `GITHUB_TOKEN` (`packages: write` scoped to the `image` job) via the
  SHA-pinned `docker/login-action`. New `make publish` target
  (`IMAGE_REPO`/`TAGS`) and tested tag computation in
  `scripts/publish-tags.mjs`.
- **CI pipeline (PR gates).** `.github/workflows/ci.yml` runs the documented
  gates on PRs, pushes to `main`, a daily schedule and manual dispatch — with
  all actions pinned by commit SHA — calling Makefile targets only:
  - `make audit` (`scripts/audit.sh`): `cargo audit`, `npm audit
    --audit-level=high` for the client and MCP, and a self-contained license
    allowlist check (`scripts/check-licenses.mjs`, unit-tested in `make test`).
  - `make image-smoke` (`scripts/image-smoke.mjs`): starts the built image in
    the production shape (read-only FS, tmpfs `/tmp`, dropped caps, dev auth),
    checks `/healthz`, `/readyz`, static assets/headers, the served MCP tarball
    version, and a REST + WebSocket round trip; reports container logs and
    cleans up on failure.
  - `make a11y` (`client/e2e/a11y.spec.ts`): axe scans (WCAG 2.2 AA tags) on the
    board in light/dark themes, the menu, and every dialog; a keyboard-only
    menu/dialog journey (focus trap, Esc, focus return, visible focus); and
    canvas text contrast checks. Also runs inside `make e2e` / `make verify`.
  - Accessibility fixes uncovered by the new suite: the menu is non-modal so it
    does not hide `#app` from assistive tech, the light `--muted-foreground`
    token is darkened to pass AA on secondary backgrounds, the shortcuts list
    is a focusable labelled region, and dialogs return focus to the Menu button
    when their opener item has unmounted.
  - `renovate.json` for grouped patch/minor updates, separate majors, digest
    pinning and weekly lockfile maintenance.
- **CI/CD delivery documentation.** A proposed delivery model (ADR-0013, now
  accepted — GitHub Actions is the first runner adapter) and
  two new deployment docs: `docs/deployment/environments.md` (acc/prod,
  digest-based ArgoCD promotion, rollback, per-environment secrets/OIDC) and
  `docs/deployment/security-and-dependencies.md` (blocking security gates,
  vulnerability severity/SLA and exceptions, Renovate policy, and a
  plain-language template for the product owner). `docs/deployment/ci-cd.md` was
  expanded to cover container smoke tests, accessibility/WCAG checks, the
  acc-deploy and prod-PR steps, and the open decisions. The pipeline stays
  host-neutral through the `Makefile`.
- **Optional LLM-assisted owner summaries.** Documented in
  `docs/deployment/ci-cd.md` and `docs/deployment/security-and-dependencies.md`:
  a self-hosted model (e.g. available to GitLab runners) may draft the
  plain-language promotion summary under strict guardrails — pipeline-computed
  facts, test-derived acceptance steps, schema-constrained output, prompt-
  injection handling, an offline fallback template, and human review. It is
  non-authoritative and not required.

## [0.6.3] — 2026-12-13

### Added

- **Drawing management.** The hamburger menu now has **Drawings** (a board
  list): open any of your boards, see which one is current, and delete boards you
  own (with an inline confirmation). Creating a new drawing is offered from the
  same dialog. Only that board's owner may delete it; collaborators and API
  tokens are refused. Deleting the board you are viewing closes its live room and
  moves the app to another drawing (or a fresh one), and deletes cascade to
  collaborators, invites, board-scoped tokens and edit history.

## [0.6.2] — 2026-12-12

### Changed

- **Tooling and dependency refresh.** Added a host-neutral `Makefile`
  (`make verify`, `make image`, `make scan`, `make sbom`, …) as the CI contract,
  pinned Rust `1.100.0` (`rust-toolchain.toml`) and Node 22 (`.nvmrc`), and
  refreshed within-semver dependencies for Cargo, the client, and the MCP
  adapter. `make verify` covers formatting, clippy, typecheck, unit tests and
  every end-to-end suite.
- **Major client upgrades.** React 19 (with the 19.x type packages), Tailwind
  CSS 4 (CSS-first `@theme` via `@tailwindcss/vite`; `tw-animate-css` replaces
  `tailwindcss-animate`; the PostCSS/autoprefixer config is gone), TypeScript 7
  (`baseUrl` removed; the `@/*` path alias is unchanged), Vite 8 (Rolldown) +
  `@vitejs/plugin-react` 6, `lucide-react` 1, and `tailwind-merge` 3. The
  production bundle is 464 kB JS (146 kB gzip) and 31.6 kB CSS (6.4 kB gzip);
  `npm audit` is clean.
- **Server major upgrades.** axum 0.8 (route captures use `{id}`/`{*path}` and
  extractors use native async traits), tower-http 0.7, sqlx 0.9, reqwest 0.13
  (`rustls` feature and `form`), jsonwebtoken 12 (the pure-Rust `rust_crypto`
  provider), hmac 0.13, sha2 0.11, base64 0.23, thiserror 2. The remaining
  lockfile refresh includes libsqlite3-sys 0.40. Verified with the full suite
  and a static musl container build.

## [0.6.1] — 2026-12-12

### Fixed

- **Standalone text selection bounds** now hug the drawn glyphs instead of
  including an extra line height and the font's full line box. The box was a
  full line too tall for single-line text, and used `fontBoundingBox` metrics
  (nearly twice the visible height for Comic Relief). Bounds now use the ink
  ascent/descent and start at the first glyph, so selection, hit-testing and
  marquee match what is on screen.

## [0.6.0] — 2026-12-12

### Added

- **Batched agent edits.** A new additive `batch` edit applies several edits as
  one atomic operation: one WebSocket frame, one server persist, one revision and
  one `APPLY`. The MCP adapter now sends a multi-element tool call (diagram
  writes, `add_elements`, moves/aligns and their connector reflow) as a single
  batch, so peers never see a half-applied call and a human's Cmd/Ctrl+Z takes
  the whole agent action back in one step. Batches are capped at 512 primitive
  edits; nested batches count toward the cap. No protocol version bump.
- **Per-edit audit log.** Every accepted edit is written to a `board_edits` row
  in the same transaction as the board snapshot, attributed to the acting user
  and (for agents) the API token id. Batches are one row. Rows survive token
  revocation, and retention is controlled by `MORI_AUDIT_RETENTION_DAYS`
  (default 90; `0` keeps forever), pruned on startup and every six hours.
- **Agent token rate limiting.** API-token connections get a per-token edit
  bucket (`MORI_AGENT_EDITS_PER_SEC`, default 20; `MORI_AGENT_EDIT_BURST`,
  default 40; `0` disables). Over-budget edits are rejected with an `ERROR`
  frame that the MCP adapter surfaces as a tool error — never silently dropped.
  Reads are not throttled.
- **Backup and restore.** `scripts/backup.sh` and `scripts/restore.sh` wrap
  `sqlite3 .backup` / `pg_dump` / `pg_restore`, with backup retention via
  `MORI_BACKUP_RETENTION_DAYS`. `docs/deployment/backup.md` covers Compose,
  Kubernetes/OpenShift jobs, retention, and a restore checklist.
- **Published board schema.** The board JSON Schema now ships as a static file
  at `/schemas/board-v1.json` (source `client/public/schemas/board-v1.json`), and
  new boards point `$schema` at it. A Playwright test fetches the served schema,
  checks the element union, and validates a real board with Ajv (Draft 2020-12).

## [0.5.0] — 2026-12-12

### Added

- **Element rotation.** Hold **Q** and drag to rotate rectangles, ellipses and
  text about their own centre; **Shift** snaps the angle to 15° and
  **Alt/Option** duplicates the selection while rotating. Multi-selections
  rotate each element in place, rotated elements show a rotated selection frame
  (resize handles are hidden until the rotation is cleared), picking follows the
  rotated outline, and connectors attached to a rotated shape reflow to meet it.
  The `rotation` field was already persisted by the server and understood by the
  draw.io/Excalidraw exporters; the client now draws and edits it. Listed in the
  in-app Shortcuts dialog.

## [0.4.2] — 2026-12-11

### Added

- **Drag modifiers.** **Shift**+drag constrains a move to the nearest 45°
  direction (0°, 45°, 90°, …) and keeps the distance travelled along it, so a
  rough diagonal becomes an exact one. **Alt/Option**+drag duplicates the
  selection and drags the copy, leaving the originals in place; the duplicate is
  created on the first movement, so an Alt-click stays a no-op. The two combine,
  and a duplicate-drag is a single undo step. A Shift-click that never moves
  still toggles the element out of the selection, and both modifiers are listed
  in the in-app Shortcuts dialog.

### Fixed

- The MCP e2e's regeneration check no longer hardcodes how many elements a layout
  tweak happens to rewrite (the 0.4.1 spacing change moved that number).
  Idempotency is asserted by re-running an identical spec and expecting
  `removed: 0, written: 0`, which does not depend on the layout.

## [0.4.1] — 2026-12-11

### Changed

- **MCP diagram layout spacing.** Rank and lane gaps now grow to fit connector
  labels, edges that share a shape side fan out along that side instead of
  starting from the same point, and rank members are reordered by barycenter to
  reduce crossings. The layout unit tests cover long labels, fan-out and a
  crossed rank (`npm test` in `mcp/`).

## [0.4.0] — 2026-12-11

### Changed

- **The MCP now defaults to a diagramming surface.** `MORI_MCP_MODE=diagram` (the
  default) exposes seven tools — `list_boards`, `create_board`, `get_board`,
  `create_diagram`, `edit_diagram`, `import_mermaid`, `set_label` — and sends a short authoring
  recipe as MCP `instructions` at initialize. There are no shape primitives on
  that surface, so a weaker model cannot fall into “create one box, thread its
  id, connect it”.
- **`create_diagram` replaces `add_diagram`** and takes the terse form:
  `nodes: ["Client", {"label": "Database", "shape": "ellipse"}]`,
  `edges: [["Client", "Server", "HTTPS"]]`. Endpoints resolve by label or key;
  unknown endpoints and duplicate labels are errors that name the candidates.
  The response now carries `nodes` (key, label, id, shape), `edges`, `ranks` and a
  human-readable `outline`, alongside the `diagramId` for in-place regeneration.
- `MORI_MCP_MODE=draw` restores the element primitives (`add_rectangle`,
  `add_line`, `move_element`, `group_elements`, …) for touch-ups and freeform work.
  Prompts that call `add_diagram` by name must use `create_diagram`.

### Added

- **`edit_diagram`.** Change a diagram by node name: `addNodes`, `renameNodes`,
  `removeNodes`, `addEdges`, `removeEdges`, optional `direction`. Removing a node
  takes its edges with it and the response reports both. Unknown or ambiguous
  names are errors that list the candidates. Diagrams created before node keys
  were stored still edit, with keys falling back to the labels.
- **Deterministic element ids.** Diagram elements get `uuidv5(diagramId, key)`
  ids, and regeneration writes only elements that actually changed (reported as
  `removed`/`written`, replacing the old `replaced` field). Unchanged elements
  keep their identity, so a human's selection, attachments and undo history
  survive an agent's edit.
- **Semantic containers.** `create_diagram` and `edit_diagram` accept
  `containers: [{ label, nodes }]`: the named nodes share a deterministic
  container group id, and a visible label is drawn above them and grouped with
  them. A node belongs to at most one container; `edit_diagram.containers`
  replaces the set (`[]` ungroups everything) and `removedContainers` reports
  dropped groups. Diagram membership now lives in `meta.diagramId` (the group id
  remains for uncontained elements and edges), and `get_board` summary adds
  `diagramId` and `container` per element. This lets “group these nodes” stay on
  the diagram surface instead of regenerating a duplicate diagram.

### Added

- **Post-it note plugin** (`client/src/extensions/plugins/postit.ts`). Drag out a
  light-yellow note with a folded top-right corner; its label editor opens the
  moment you release, so you can type straight away. It is a *plugin*, built on
  three new generic hooks rather than core knowledge of notes:
  - `ElementBase.meta` — an opaque JSON object the server stores and returns
    verbatim, so an extension can tag the elements it owns. The tag survives
    reloads, undo/redo and copy/paste (board format v1, additive).
  - `MoriExtension.drawShape(...)` — an extension paints the body of a rectangle
    or ellipse tagged `meta.extension` with its id; Mori still draws the label,
    selection and handles, and falls back to the default body if the renderer
    throws.
  - `ToolContext.editLabel(id)`, `themeFill()` and `themeStroke()` — start the
    inline label editor from a tool, and get theme-correct colors for custom
    rendering.

### Tooling

- **MCP eval harness** (`mcp/eval/`). `run.mjs` spawns a throwaway dev-auth
  server, gives each task a fresh board and board-scoped token, drives an
  OpenAI-compatible or Anthropic model through the adapter, and scores the
  stored board structurally: expected labels, both-ended connector bindings,
  direction, overlap, grouping and element count. `--mode both` compares the
  `diagram` and `draw` surfaces; `--provider mock` self-tests the harness
  offline. Results and instructions are in `mcp/eval/README.md`, including the
  first on-prem LiteLLM A/B run.

### Upgrading

- **Diagrams from an older adapter gain `meta.diagramId` on the first edit.**
  That is a one-time rewrite of the diagram's elements (the board format is
  unchanged; `meta` is additive). `get_board` summary also gains `diagramId` and
  `container` per element. A container label is a normal text element grouped
  with its members, so existing clients render it without changes.
- **Deploy the server first.** `meta` is additive, but a server that predates it
  drops the field silently (unknown fields are not persisted), so an existing
  client would lose the element's custom look on the first edit. Upgrade the
  server before the client, as with the other additive element fields.

## [0.3.1] — 2026-12-11

### Changed

- **Narrower, louder MCP contract** (aimed at weaker models that follow the
  schema literally): every mutating tool now **requires `boardId`** — writes
  never fall back to the configured board. `add_line` rejects mixing bound
  (`fromId`/`toId`) with freehand coordinates, rejects sides/anchors without an
  element id, and always returns `startBinding`/`endBinding` plus `bound`.
  `delete_element`, `update_element`, `bring_to_front`, `send_to_back`,
  `group_elements` and `ungroup_elements` fail on unknown ids instead of
  reporting a silent success. `mcp/README.md` now carries the connector
  contract, a canonical anchored-arrow example, side/anchor semantics and a
  verification step (`get_board` → both bindings present).

### Upgrading

- **Adapter callers must pass `boardId`** on mutating tools; `MORI_BOARD_ID` and
  `use_board` now only resolve reads. Boards themselves, the wire protocol and
  the board format are unchanged — no data migration, and existing boards,
  tokens and image tags keep working.

## [0.3.0] — 2026-12-10

Agents become first-class collaborators: their edits are attributed, visible in
presence, and undoable; diagrams can be regenerated in place.

### Added

- **Agent edits are undoable.** `APPLY` now carries `origin` (`user` or `agent`)
  and `PRESENCE` entries carry `kind`. A human's Cmd+Z takes back agent edits
  that arrived after their own last action (newest first), then steps through
  their own history; redo replays them in the same order. The Playwright suite
  drives a real API-token socket to cover this end to end.
- **Agent presence.** Connections authenticated with an API token get their own
  presence badge (robot glyph, outlined) even when they act for the same user, so
  it is visible who is collaborating by agent.
- **Idempotent diagrams.** `add_diagram` and `import_mermaid` return a
  `diagramId` (also stored as the group id of their elements); pass it back to
  regenerate the diagram in place instead of stacking a duplicate below it.
- **Spatial tools.** `place_beside` puts elements a gap away from another element
  with a chosen alignment; `align_elements` aligns to an edge or centre line of
  `relativeTo` or of the selection. `set_label` labels any shape or connector
  (empty clears it).
- **`get_board` summary mode.** `summary: true` returns
  `{ id, type, label, bounds }` per element — much cheaper to read than full JSON
  when an agent only needs to find things.
- **`add_diagram`** — give the adapter nodes and edges, get a laid-out diagram
  (`right` or `down`), with connectors attached to the facing edges. Placed below
  existing content unless an origin is given.
- **`import_mermaid`** — import a Mermaid flowchart (nodes, labels, arrows and
  `|edge labels|`; `subgraph`/styles skipped) as editable shapes with attached
  connectors.
- **`add_elements`** — add several elements in one call, with connectors able to
  reference shapes created in the same batch.
- **Continuous anchors on `add_line`** — `fromAnchor` / `toAnchor` pin an endpoint
  to a normalized spot on the target, for parallel edges and precise routing.

### Fixed

- **Edits that land mid-gesture.** A remote edit arriving while you are dragging,
  resizing, drawing or editing text inline is queued and applied the moment the
  gesture settles, in arrival order (the same order the server assigned). Undo
  steps now describe real board states: Cmd+Z takes back the agent's edit without
  disturbing where you dropped the shape, and your own gesture stays its own
  step. Covered by a Playwright test that deletes an element from an agent socket
  halfway through a drag.

### Upgrading

- Deploy the server before the clients. `APPLY.origin` and `Participant.kind` are
  additive and default to `user`; an older server loses agent attribution (agent
  edits are applied but not undoable) rather than breaking.

## [0.2.0] — 2026-12-10

First tagged baseline. Everything before this point was scaffolding.

### Added

- **Canvas editor** — select, move, resize (box handles, or endpoint handles for
  a lone connector), multi-selection scaling, marquee, grouping (`g`), z-order
  (`+` / `-`), copy/cut/paste, eraser, and Shift constraints (square/circle,
  45° lines, aspect-preserving resize).
- **Text** — text elements and shape/connector labels edited inline, auto-wrapping
  and shrinking to fit, `Shift+Enter` line breaks, clearing removes a label.
  Font-size shortcuts (`Cmd/Ctrl+Shift+.` and `,`) step the selection's text.
- **Connectors** — optional arrowheads on either end, plus **attachments**:
  draw to/from an element or drag an endpoint onto one to attach it; pin an edge
  midpoint or an exact spot; attached ends follow moves and resizes. Attachments
  are collaborative and survive reload; deleting a target detaches cleanly.
- **Undo/redo** — `Cmd/Ctrl+Z` and `Cmd/Ctrl+Shift+Z`, per user, with an
  unbounded history replayed through the authoritative edit path (including
  z-order) and a new `set_order` edit operation.
- **Themes** — dark mode with independent app-theme and canvas-appearance
  preferences, both defaulting to the OS setting and persisted per browser.
- **Export** — PNG (up to 2×), draw.io XML, and native JSON from one dialog;
  draw.io output keeps attachments as real `source`/`target` connections.
- **Help** — a keyboard-shortcut dialog (Menu → Shortcuts, or `?`), listing
  tools (including extension tools) and every editing shortcut.
- **Navigation** — hand tool, two-finger trackpad panning, center-view (`0`),
  unbounded board coordinates.
- **Collaboration** — presence badges, live remote cursors, and signed,
  expiring invitation links.
- **Authentication** — OIDC (Entra ID and any compliant provider) with a dev
  auth mode for local testing and CI.
- **Agent integration** — an MCP adapter with board/agent tools, including
  `add_line` between elements (`fromId`/`toId`, optional sides). It reflows
  attached connectors after moving or deleting geometry, so agent-only boards
  keep truthful stored geometry.
- **Extensions** — a customer extension layer (menu items, tools, palette,
  global stylesheet) with an example, including a board-font override via the
  `--mori-drawing-font` custom property.
- **Deployment** — one self-contained `distroless/static` image (server, client,
  and MCP tarball), PostgreSQL in production, SQLite for local development.

### Changed

- Board font is **Comic Relief** (self-hosted); text saved by earlier builds with
  `Patrick Hand` resolves to the current default.
- Elements are treated as immutable values, which is what makes the unbounded
  undo history cheap.

### Upgrading

- **Upgrade the server first, then clients, within one release.** New element
  fields (`startBinding` / `endBinding`, `side`, `anchor`) are silently dropped by
  older server builds, which would erase attachments. There is no rolling-upgrade
  guarantee before 1.0.
- No board migration is needed: the new fields are optional and absent means a
  free connector end.
