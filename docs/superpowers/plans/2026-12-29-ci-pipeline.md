# CI Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the documented PR-gate pipeline: `make audit`, `make image-smoke`, `make a11y`, a pinned GitHub Actions workflow, Renovate config, and updated docs/changelog.

**Architecture:** Host-neutral shell/Node scripts and Playwright tests implement three new Makefile targets; `.github/workflows/ci.yml` is a thin adapter that only calls Makefile targets. All scripts live in `scripts/`, the a11y spec in `client/e2e/`, and docs/ADR status is updated to match reality.

**Tech Stack:** POSIX sh, Node 22+ (`node:test`, global `fetch`/`WebSocket`), Playwright + `@axe-core/playwright`, Docker, GitHub Actions, Make.

**Spec:** `docs/superpowers/specs/2026-12-29-ci-pipeline-design.md`

## Global Constraints

- Makefile remains the single source of truth; CI calls `make` targets, never re-implements commands.
- License allowlist (exact): `MIT, MIT-0, Apache-2.0, Apache-2.0 WITH LLVM-exception, BSD-2-Clause, BSD-3-Clause, 0BSD, ISC, Zlib, BSL-1.0, CC0-1.0, Unlicense, Unicode-3.0, Unicode-DFS-2016, CDLA-Permissive-2.0, MPL-2.0, OFL-1.1, BlueOak-1.0.0`.
- axe tags (exact): `wcag2a, wcag2aa, wcag21a, wcag21aa, wcag22aa`. Never narrow the tags or add blanket excludes to make tests pass.
- Container smoke port default: `3997` (`MORI_SMOKE_PORT` override); image default `mori:dev` (`IMAGE` override); container flags: `--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true`.
- Canvas contrast threshold: WCAG ratio ≥ `4.5`.
- Workflow actions pinned to these exact SHAs:
  - `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` (v7.0.1)
  - `actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` (v7.2.0)
  - `actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9` (v7.0.2)
  - `Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0` (v2.9.3)
  - `taiki-e/install-action@72c3ce8c13229c05980c8b8d810f42bc12148908` (v2.91.12)
- Workflow triggers: `pull_request`, `push` to `main`, daily cron `0 5 * * *`, `workflow_dispatch`; default permission `contents: read`.
- No new runtime dependencies for scripts; the only new devDependency is `@axe-core/playwright` in `client/`.
- Docs-first: update docs/CHANGELOG in the same change; no stale "planned" wording for implemented targets.

## Review Focus

- Missing tool (Docker, `cargo-audit`, trivy, syft): `make audit` / `make image-smoke` must fail with a clear message and non-zero exit, never silently pass (Task 1 audit.sh guard, Task 2 Makefile/script checks).
- Image that fails to start or exits early (bad tag, read-only fs, port busy): smoke test must report container logs and exit non-zero without leaving a container behind (Task 2 `IMAGE=mori:does-not-exist` and `MORI_SMOKE_PORT` override checks).
- License expression edge cases (`AND`/`OR` precedence, `WITH`, legacy `/`, missing license, local workspace crate): pinned by unit tests (Task 1).
- Accessibility regressions in dark theme/dialogs and focus handling: axe light+dark scans, keyboard focus trap/return, canvas contrast (Task 3).
- Workflow misconfiguration (YAML syntax, unpinned action, `image` job not gated on `verify`): YAML parse + SHA/comment + job-dependency checks (Task 4).

---

### Task 1: `make audit` — advisories + license allowlist

**Files:**
- Create: `scripts/check-licenses.mjs`
- Create: `scripts/check-licenses.test.mjs`
- Create: `scripts/audit.sh`
- Modify: `Makefile`

**Interfaces:**
- Consumes: nothing.
- Produces: `licenseAllowed(expression, allowed)` (boolean), `cargoLicenses(metadata)` (array of `{name, version, license}`), `npmLicenses(nodeModulesDir)` (array of `{name, version, license}`), CLI `node scripts/check-licenses.mjs` (exit 0/1), `make audit`, Make target `test` now runs the license tests.

- [ ] **Step 1: Write failing tests** in `scripts/check-licenses.test.mjs` (`node:test`, `node:assert/strict`), importing the above from `./check-licenses.mjs`:

```js
import { ALLOWED_LICENSES as ALLOWED, licenseAllowed, cargoLicenses, npmLicenses } from './check-licenses.mjs';
test('allows simple and WITH licenses', () => {
  assert.equal(licenseAllowed('MIT', ALLOWED), true);
  assert.equal(licenseAllowed('Apache-2.0 WITH LLVM-exception', ALLOWED), true);
  assert.equal(licenseAllowed('GPL-3.0', ALLOWED), false);
});
test('OR needs one allowed branch; AND needs all; parentheses and legacy slash', () => {
  assert.equal(licenseAllowed('MIT OR Apache-2.0', ALLOWED), true);
  assert.equal(licenseAllowed('MIT OR GPL-3.0', ALLOWED), true);
  assert.equal(licenseAllowed('GPL-3.0 OR LGPL-2.1-or-later', ALLOWED), false);
  assert.equal(licenseAllowed('(MIT OR Apache-2.0) AND Unicode-3.0', ALLOWED), true);
  assert.equal(licenseAllowed('MIT AND GPL-3.0', ALLOWED), false);
  assert.equal(licenseAllowed('MIT/Apache-2.0', ALLOWED), true);
  assert.equal(licenseAllowed('ISC AND (Apache-2.0 OR ISC)', ALLOWED), true);
  assert.equal(licenseAllowed('Unlicense OR MIT', ALLOWED), true);
  assert.equal(licenseAllowed('', ALLOWED), false);
});
test('cargoLicenses skips the local workspace crate and keeps other packages', () => {
  const metadata = { packages: [
    { name: 'mori-server', version: '0.6.3', license: null, source: null },
    { name: 'serde', version: '1.0.0', license: 'MIT OR Apache-2.0', source: 'registry+https://github.com/rust-lang/crates.io-index' },
  ]};
  assert.deepEqual(cargoLicenses(metadata), [{ name: 'serde', version: '1.0.0', license: 'MIT OR Apache-2.0' }]);
});
```

Also add a test that `npmLicenses` over a temp dir with `node_modules/foo/package.json` (`license: 'MIT'`) and a scoped `@scope/bar` (`license: 'GPL-3.0'`) returns both with correct licenses (use `mkdtempSync`/`writeFileSync`).

- [ ] **Step 2: Run tests and verify they fail**

Run: `node --test scripts/check-licenses.test.mjs`
Expected: FAIL (module missing / export not defined).

- [ ] **Step 3: Implement `scripts/check-licenses.mjs`**

Export:
- `ALLOWED_LICENSES`: `Set` of the exact allowlist from Global Constraints.
- `licenseAllowed(expression, allowed = ALLOWED_LICENSES)`: recursive-descent parser with precedence `OR` < `AND`, atomic toggles `(...)`, identifier, and `identifier WITH exception` joined as one string; replace legacy `/` between ids with ` OR ` during tokenization; reject empty / unknown tokens. Return `true` iff any `OR` branch is allowed and all `AND` branches are allowed.
- `cargoLicenses(metadata)`: map `metadata.packages` filtering `p.source !== null`, returning `{name, version, license: p.license ?? ''}`.
- `npmLicenses(nodeModulesDir)`: recursively walk top-level packages (including `@scope/name`), reading `package.json`, recursing into any nested `node_modules`; return `{name, version, license}` where license is string `license` or `licenses` array joined ` OR ` or `''`; return `[]` if dir missing.
- CLI (`if (import.meta.url === pathToFileURL(process.argv[1]).href)`): repo root from `fileURLToPath(new URL('..', import.meta.url))`; get Cargo metadata via `execFileSync('cargo', ['metadata', '--locked', '--format-version', '1', '--manifest-path', join(root, 'server/Cargo.toml')], {encoding:'utf8'})`; collect npm licenses from `client/node_modules` + `mcp/node_modules`; for each package assert `license && licenseAllowed(license)`, collect failures as `` `${name}@${version}: ${license || 'missing license'}` ``; print failures and exit 1; on success print `Licenses OK: N Rust packages, M npm packages.`

- [ ] **Step 4: Run tests and license check**

Run: `node --test scripts/check-licenses.test.mjs` → PASS.
Run: `node scripts/check-licenses.mjs` → PASS (`Licenses OK: …`).

- [ ] **Step 5: Create `scripts/audit.sh`**

```sh
#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if ! command -v cargo-audit >/dev/null 2>&1; then
  echo 'cargo-audit is not installed; install with: cargo install cargo-audit --locked' >&2
  exit 1
fi
(cd server && cargo audit)
(cd client && npm audit --audit-level=high)
(cd mcp && npm audit --audit-level=high)
node scripts/check-licenses.mjs
```

`chmod +x scripts/audit.sh`.

- [ ] **Step 6: Wire Makefile**

Add `audit` to `.PHONY`, help line `'make audit          Dependency advisories and license checks (needs cargo-audit)'`, and target:

```make
audit:
	sh scripts/audit.sh
```

Update `test` target to add `node --test scripts/check-licenses.test.mjs` after the MCP tests.

- [ ] **Step 7: Verify**

Run: `make test` → PASS (includes license tests).
Run: `make audit` → if `cargo-audit` is missing, exits non-zero with the install message (expected); install it (`cargo install cargo-audit --locked` or a prebuilt release), then `make audit` → PASS (0 npm vulnerabilities, licenses OK).

- [ ] **Step 8: Commit**

```bash
git add scripts/check-licenses.mjs scripts/check-licenses.test.mjs scripts/audit.sh Makefile
git commit -m "feat(ci): add make audit with license allowlist check"
```

---

### Task 2: `make image-smoke` — container smoke test

**Files:**
- Create: `scripts/lib/frames.mjs`
- Create: `scripts/lib/frames.test.mjs`
- Create: `scripts/image-smoke.mjs`
- Modify: `Makefile`

**Interfaces:**
- Consumes: `Msg`, `encodeFrame`, `decodeFrame` from `scripts/lib/frames.mjs`.
- Produces: `make image-smoke` (env `IMAGE`, `MORI_SMOKE_PORT`), frames test added to `make test`.

- [ ] **Step 1: Write failing frame tests** in `scripts/lib/frames.test.mjs`:

```js
import { Msg, encodeFrame, decodeFrame } from './frames.mjs';
test('encodes and decodes a frame', () => {
  const frame = encodeFrame(Msg.EDIT, { op: 'upsert_element', n: 1 });
  assert.equal(frame.readUInt16BE(0), 1);
  assert.equal(frame.readUInt8(2), Msg.EDIT);
  assert.equal(frame.readUInt8(7), 0);
  assert.deepEqual(decodeFrame(frame), { msgType: Msg.EDIT, payload: { op: 'upsert_element', n: 1 } });
});
```

- [ ] **Step 2: Run to verify failure**

Run: `node --test scripts/lib/frames.test.mjs` → FAIL (module missing).

- [ ] **Step 3: Implement `scripts/lib/frames.mjs`**

Match the wire layout used by `scripts/e2e.mjs`: uint16 BE version `1` at 0, uint8 type at 2, uint32 BE JSON length at 3, uint8 `0` at 7, UTF-8 JSON at 8. `Msg = Object.freeze({ HELLO: 1, WELCOME: 2, EDIT: 4, APPLY: 5 })`. `encodeFrame(msgType, payload = {})` returns `Buffer`; `decodeFrame(data)` accepts `ArrayBuffer`/`Buffer` (via `Buffer.from(data)`) and returns `{ msgType, payload }`.

- [ ] **Step 4: Run frame tests** → PASS.

- [ ] **Step 5: Implement `scripts/image-smoke.mjs`**

Node ESM script:
- Constants: `IMAGE = process.env.IMAGE || 'mori:dev'`, `PORT = Number(process.env.MORI_SMOKE_PORT || 3997)`, `BASE = \`http://127.0.0.1:${PORT}\``, `CONTAINER = \`mori-image-smoke-${process.pid}\``.
- `assert(cond, msg)` throws `Error('assertion failed: ' + msg)`.
- `main()`:
  1. `spawnSync('docker', ['run','--rm','-d','--name',CONTAINER,'--read-only','--tmpfs','/tmp','--cap-drop','ALL','--security-opt','no-new-privileges:true','-p',\`127.0.0.1:${PORT}:3000\`,'-e','MORI_AUTH_MODE=dev','-e','MORI_DATABASE_URL=sqlite:///tmp/mori.db','-e',\`MORI_PUBLIC_URL=${BASE}\`,IMAGE], {encoding:'utf8'})`; fail with stderr on non-zero.
  2. Wait for `/healthz` 200 by polling every 200ms for up to 30s; each loop check `docker inspect -f '{{.State.Running}}' CONTAINER` and fail early if not `true`.
  3. `/readyz` 200.
  4. `/` 200; headers `x-content-type-options: nosniff`, CSP contains `default-src 'self'`, `cache-control: no-cache`; body matches `id="app"`; find asset via `/\/assets\/[^"']+\.js/`; fetch asset → 200 and `cache-control` includes `immutable`.
  5. `/downloads/mori-mcp.tgz` → 200; write to temp dir (`mkdtempSync(join(tmpdir(),'mori-smoke-'))`), `spawnSync('tar', ['-xzf', tgz, '-C', dir])`, read `package/package.json` and assert `.version` equals version in `mcp/package.json` (repo-relative to script); assert `package/dist/index.js` exists; remove temp dir in `finally`.
  6. REST+WS round trip: `POST /api/boards` `{title:'Image smoke'}` → `{id}`; open `new WebSocket(\`ws://127.0.0.1:${PORT}/ws?board=${id}\`)` with `binaryType='arraybuffer'`; resolve frames via a pending queue/timeout (5s) skipping non-matching types; on open send `encodeFrame(Msg.HELLO, { clientVersion: 1 })`; expect `WELCOME`; send `EDIT` with `{ op: 'upsert_element', element: { id: '11111111-1111-1111-1111-111111111111', type: 'rectangle', x: 10, y: 20, width: 100, height: 50, stroke: { color: '#1e1e1e', width: 2, opacity: 1 }, fill: { color: 'transparent', opacity: 1 } } }`; expect `APPLY` with `payload.edit.op === 'upsert_element'`; `GET /api/boards/${id}` and assert `.elements.some(e => e.id === element.id)`; close socket.
- On any error: print `docker logs CONTAINER` (best-effort) to stderr, exit code 1. `finally`: `spawnSync('docker', ['rm','-f',CONTAINER])` ignoring errors. Success prints `Image smoke OK: ${IMAGE}`.

- [ ] **Step 6: Wire Makefile**

Add to `.PHONY`, help line `'make image-smoke    Smoke-test the built image (needs Docker; IMAGE=…)'`, target:

```make
image-smoke:
	@command -v docker >/dev/null 2>&1 || { echo 'Docker is not installed' >&2; exit 1; }
	IMAGE=$(IMAGE) node scripts/image-smoke.mjs
```

Append `scripts/lib/frames.test.mjs` to the `node --test …` line in `test`.

- [ ] **Step 7: Verify**

- `make test` → PASS.
- Missing-image failure: `make image-smoke IMAGE=mori:does-not-exist` → fails non-zero with a clear error; `docker ps -a --filter name=mori-image-smoke-` shows no leftover container.
- Real smoke: `make image VERSION=smoke` then `make image-smoke VERSION=smoke` → PASS, `Image smoke OK: mori:smoke`; no leftover container.
- Port override: `MORI_SMOKE_PORT=3996 make image-smoke VERSION=smoke` → PASS (proves the script honors the env override).

- [ ] **Step 8: Commit**

```bash
git add scripts/lib/frames.mjs scripts/lib/frames.test.mjs scripts/image-smoke.mjs Makefile
git commit -m "feat(ci): add make image-smoke container smoke test"
```

---

### Task 3: `make a11y` — accessibility suite + fixes

**Files:**
- Modify: `client/package.json`, `client/package-lock.json`
- Create: `client/e2e/a11y.spec.ts`
- Modify: `Makefile`
- Possibly modify: `client/src/index.css` and/or `client/src/ui/*` / `client/src/components/ui/*` for violations found.

**Interfaces:**
- Consumes: existing test harness (`scripts/serve-test.mjs`, `?as=` dev identities), `DEFAULT_FILL_PALETTE` from `../src/palette`, `CANVAS_BACKGROUND`, `TEXT_COLOR`, `transformFill` from `../src/theme/colors`.
- Produces: `make a11y`; a11y spec also runs under `make e2e`/`make verify`.

- [ ] **Step 1: Install axe**

Run: `cd client && npm install --save-dev @axe-core/playwright`
Expected: `client/package.json` + lockfile updated.

- [ ] **Step 2: Write `client/e2e/a11y.spec.ts`** (initially expected to surface violations)

Helpers:
- `const WCAG_TAGS = ['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa'];`
- `async function expectNoAxeViolations(page, label)`: `const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();` if non-empty, throw formatted `${label}: ${v.id} (${v.impact}) ${v.help} — ${v.nodes.map(n => n.target.join(' ')).join(', ')}`.

Tests (each uses a unique `?as=` identity so board state is isolated):
1. `board load has no WCAG A/AA violations in light and dark themes`: goto `/?as=a11y-board`; wait `Rectangle` button visible; scan; `emulateMedia({ colorScheme: 'dark' })`; reload; scan again.
2. `menu and every dialog have no WCAG A/AA violations`: helper opens the menu (`Menu` button) → clicks a menuitem by name → waits for the dialog heading/testid → scans → presses Escape. Cases: `Drawings` (`getByTestId('boards-dialog')`), `New` (`heading 'New drawing'`), `Rename`, `Export` (`heading 'Export drawing'`), `Invite link` (wait for `textbox 'Invite link'`), `Agent token` (`heading 'Agent token'`), `Appearance` (`heading 'Appearance'`), `Shortcuts` (`getByTestId('shortcuts-dialog')`). Scan the open menu itself too (after clicking Menu).
3. `keyboard-only journey opens a menu and dialog, traps focus, and restores focus`: goto `/?as=a11y-keyboard`; `const menu = page.getByRole('button', { name: 'Menu' })`; `await menu.focus()`; `await page.keyboard.press('Enter')`; expect menu item `Appearance` visible; navigate with `ArrowDown` until `document.activeElement?.textContent?.includes('Appearance')` (bounded loop ≤ 20) then `Enter`; expect dialog heading `Appearance` visible; press `Tab` 12 times asserting `page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))` is true each time; press `Escape`; expect dialog hidden and `await expect(menu).toBeFocused()`; also check visible focus on `menu`: computed `outlineStyle !== 'none' || boxShadow !== 'none'`.
4. `shortcuts dialog opens with ? and closes with Escape`: goto page, press `?`, expect shortcut dialog visible, `Escape`, expect hidden.
5. `canvas text meets WCAG AA contrast in both appearances`: import palettes/colors; implement `rgb` parsing + `relativeLuminance` + `contrastRatio`; assert ratio ≥ 4.5 for: `TEXT_COLOR.light` on `CANVAS_BACKGROUND.light` and every `DEFAULT_FILL_PALETTE` color; `TEXT_COLOR.dark` on `CANVAS_BACKGROUND.dark` and `transformFill(color, 'dark')` for every fill; include failing pair details in the assertion message.

- [ ] **Step 3: Run and observe failures**

Run: `cd client && npx playwright test e2e/a11y.spec.ts`
Expected: FAIL on any real violations (axe contrast/labels etc.); list them.

- [ ] **Step 4: Fix real violations in product code**

Fix each violation at its source (CSS tokens in `client/src/index.css`, missing labels/roles/headings, focus issues). Do not remove rules/tags or add blanket excludes. If a rule genuinely cannot apply to the canvas bitmap, exclude only `canvas` with an explanatory comment. Re-run until all 5 tests pass.

- [ ] **Step 5: Wire Makefile**

Add `a11y` to `.PHONY`, help line `'make a11y           Accessibility checks (axe + keyboard/contrast; builds first)'`, target:

```make
a11y: build
	cd $(CLIENT_DIR) && npx playwright test e2e/a11y.spec.ts
```

(Leave `verify`/`e2e` unchanged: the spec is already inside `client/e2e`, so Playwright picks it up. Run `make browsers` first if Chromium is not installed.)

- [ ] **Step 6: Verify**

Run: `make a11y` → all tests PASS.
Run: `cd client && npx playwright test` → full UI suite still PASS (a11y spec included).
Run: `make lint` → typecheck PASS.

- [ ] **Step 7: Commit**

```bash
git add client/package.json client/package-lock.json client/e2e/a11y.spec.ts Makefile client/src
git commit -m "feat(ci): add accessibility suite and make a11y"
```

---

### Task 4: GitHub Actions workflow + Renovate config

**Files:**
- Create: `.github/workflows/ci.yml`
- Create: `renovate.json`

**Interfaces:**
- Consumes: `make install`, `make browsers`, `make verify`, `make audit`, `make image`, `make scan`, `make sbom`, `make image-smoke` (Tasks 1–3).
- Produces: CI workflow running on PR/push/schedule/dispatch; Renovate config.

- [ ] **Step 1: Create `.github/workflows/ci.yml`** exactly with the pinned SHAs from Global Constraints and comments:

```yaml
name: ci

on:
  push:
    branches: [main]
  pull_request:
  schedule:
    - cron: '0 5 * * *'
  workflow_dispatch:

permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version-file: .nvmrc
          cache: npm
          cache-dependency-path: |
            client/package-lock.json
            mcp/package-lock.json
      - uses: Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0 # v2.9.3
        with:
          workspaces: server
      - name: Install pinned Rust toolchain
        run: rustup show
      - run: make install
      - run: make browsers
      - run: make verify
      - name: Install cargo-audit
        uses: taiki-e/install-action@72c3ce8c13229c05980c8b8d810f42bc12148908 # v2.91.12
        with:
          tool: cargo-audit
      - run: make audit
      - name: Upload Playwright artifacts on failure
        if: failure()
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: playwright-${{ github.run_id }}
          path: |
            client/test-results
            client/playwright-report
          if-no-files-found: ignore

  image:
    needs: verify
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version-file: .nvmrc
      - name: Install trivy and syft
        uses: taiki-e/install-action@72c3ce8c13229c05980c8b8d810f42bc12148908 # v2.91.12
        with:
          tool: trivy,syft
      - run: make image VERSION=ci-${{ github.sha }}
      - run: make scan VERSION=ci-${{ github.sha }}
      - run: make sbom VERSION=ci-${{ github.sha }}
      - name: Upload SBOM
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: sbom-${{ github.sha }}
          path: mori-ci-${{ github.sha }}-sbom.cdx.json
      - run: make image-smoke VERSION=ci-${{ github.sha }}
```

- [ ] **Step 2: Create `renovate.json`** (the sketch from `security-and-dependencies.md`):

```json
{
  "$schema": "https://docs.renovatebot.com/renovate-schema.json",
  "extends": ["config:recommended", ":dependencyDashboard"],
  "lockFileMaintenance": { "enabled": true, "schedule": ["before 6am on monday"] },
  "packageRules": [
    { "matchUpdateTypes": ["patch", "minor"], "groupName": "patch/minor", "automerge": true },
    { "matchUpdateTypes": ["major"], "automerge": false },
    { "matchDatasources": ["docker"], "pinDigests": true },
    { "matchManagers": ["github-actions"], "pinDigests": true }
  ]
}
```

- [ ] **Step 3: Validate locally**

- Parse checks: `node -e "JSON.parse(require('fs').readFileSync('renovate.json','utf8'))"` PASS; parse workflow YAML using an available YAML parser (`ruby -ryaml -e "YAML.load_file('.github/workflows/ci.yml')"` or `python3 -c "import yaml,sys; yaml.safe_load(open('.github/workflows/ci.yml'))"`).
- SHA/comment check: every `uses:` line matches `@[0-9a-f]{40} # v[0-9]` (grep and eyeball).
- Confirm `needs: verify` on `image`; confirm no `pull_request_target`; confirm `permissions: contents: read`.
- Cross-check every `make <target>` in the workflow exists in the Makefile (`make help`).

- [ ] **Step 4: Commit**

```bash
git add .github/workflows/ci.yml renovate.json
git commit -m "ci: add GitHub Actions pipeline and Renovate config"
```

---

### Task 5: Docs, ADR, changelog

**Files:**
- Modify: `docs/deployment/ci-cd.md`
- Modify: `docs/deployment/security-and-dependencies.md`
- Modify: `docs/decisions/adr-0013-delivery-model.md`
- Modify: `docs/decisions/README.md`
- Modify: `CHANGELOG.md`
- Modify: `README.md`
- Modify: `AGENTS.md`

**Interfaces:**
- Consumes: implemented targets/workflow from Tasks 1–4.
- Produces: docs consistent with the implementation.

- [ ] **Step 1: Update `docs/deployment/ci-cd.md`**
  - Local contract table: `make verify` description → validation gates (fmt, lint, typecheck, unit tests, every e2e/UI suite incl. a11y); add rows `make audit` (implemented; `scripts/audit.sh` + license allowlist), `make image-smoke` (implemented; `scripts/image-smoke.mjs`), `make a11y` (implemented; `client/e2e/a11y.spec.ts`). Keep `make sign`/`make deploy-acc` as planned.
  - Replace the sentence "Planned targets are added to the Makefile when the CI host is chosen…" with: the PR gates run in `.github/workflows/ci.yml` (GitHub Actions is the first adapter; Makefile stays the contract); remaining planned targets are sign/deploy-acc.
  - Testing strategy table: container smoke → `make image-smoke` implemented (`scripts/image-smoke.mjs`); accessibility → `make a11y` / Playwright + axe implemented (`client/e2e/a11y.spec.ts`).
  - Replace the "Example workflow (GitHub Actions)" illustrative YAML block + note with a short description of the committed `.github/workflows/ci.yml` jobs (`verify` → install/browsers/verify/audit + failure artifacts; `image` needs verify → image/scan/sbom upload/image-smoke) and the pinned actions/Renovate.
  - Open decisions: mark #1 runner host resolved (GitHub Actions adapter, host-neutral contract preserved); keep the rest.
- [ ] **Step 2: Update `docs/decisions/adr-0013-delivery-model.md` + index**
  - Status → `Accepted (2026-12-29)`; note GitHub Actions is the first runner adapter (`.github/workflows/ci.yml`) and the Makefile remains the contract; update Context/Open questions to drop the runner-host open item (promotion jobs/signing/migration stay open). Update `docs/decisions/README.md` row 0013 to `Accepted`.
- [ ] **Step 3: Update `docs/deployment/security-and-dependencies.md`**
  - Status line: PR gates implemented (`make verify`, `make audit`, `make image-smoke`, `make scan`, `make sbom`, `make a11y`) via `.github/workflows/ci.yml`; signing/promotion and the rest remain design.
  - Open questions: runner host resolved; license allowlist resolved in `scripts/check-licenses.mjs`; remove those two, keep signing backend, DAST, LLM summary.
- [ ] **Step 4: Update `CHANGELOG.md` (Unreleased → Added)**, `README.md` Testing block (`make audit`, `make image-smoke`, `make a11y`, mention CI workflow), and `AGENTS.md` development commands (mention `.github/workflows/ci.yml`, new make targets).
- [ ] **Step 5: Verify docs consistency**

Run: `grep -rn "planned" docs/deployment/ci-cd.md` → only sign/deploy-acc/load/DAST items remain; no stale "runner host is open" / "illustrative, not committed" wording.
- [ ] **Step 6: Commit**

```bash
git add docs/deployment/ci-cd.md docs/deployment/security-and-dependencies.md docs/decisions/adr-0013-delivery-model.md docs/decisions/README.md CHANGELOG.md README.md AGENTS.md
git commit -m "docs: record the implemented CI pipeline"
```

---

## Final verification

- `make verify` (fmt-check, lint, test incl. license + frame tests, all e2e/Playwright incl. a11y) → PASS.
- `make image VERSION=smoke && make image-smoke VERSION=smoke` → PASS.
- `make audit` (with cargo-audit installed) → PASS.
- `git status` clean; review the diff for the exact action SHAs and no stale docs.
