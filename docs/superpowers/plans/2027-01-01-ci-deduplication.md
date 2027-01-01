# CI Deduplication Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run each CI gate once per change: PRs run the required checks, merges to `main` trigger no duplicate CI/CodeQL, tags only build/publish/sign the image, and the daily full schedule becomes a weekly audit job.

**Architecture:** Remove the `push` to `main` triggers from `ci.yml` and `codeql.yml`, gate the CI `verify` job to PR/manual runs, let the `image` job run on tag pushes without `verify`, add a tag-ancestry guard before building/publishing, replace the daily schedule with a weekly `audit` job, and restrict `publish-tags.mjs` to tag pushes.

**Tech Stack:** GitHub Actions YAML, Node.js test runner, Make targets, Markdown docs.

**Spec:** `docs/superpowers/specs/2027-01-01-ci-deduplication-design.md`

## Global Constraints

- Required PR check names must not change: `verify`, `dependency-review`, `Analyze JavaScript/TypeScript`, `Analyze Rust`, `image`.
- Keep all existing action pins and the Makefile as the executable contract; workflows call `make` targets.
- CI workflow triggers become `pull_request`, `push` on `tags: ['v*']`, weekly schedule `'0 5 * * 1'`, and `workflow_dispatch`; no `push` on `main`.
- Release tags publish only `vX.Y.Z` (plus `X.Y.Z`, `latest` for stable tags) or `vX.Y.Z-<pre>` / `X.Y.Z-<pre>` for pre-releases; no `main` or `sha-*` tags.
- `image` checkout must use `fetch-depth: 0`, and tag pushes must fail before build if the tagged commit is not an ancestor of `main`.
- Do not use `pull_request_target` or expose deploy credentials.

## Review Focus

- A main-branch push must not produce a publish target or trigger CI/CodeQL.
- A release tag whose commit is not on `main` must fail before build/publish.
- A pre-release tag must publish version tags without moving `latest`.
- A failed or cancelled PR `verify` must not run `image`; a tag push must run `image` even though `verify` is skipped.
- A scheduled run must run only `audit` and never publish.

---

### Task 1: Restrict publish target computation to tag pushes

**Files:**
- Modify: `scripts/publish-tags.mjs`
- Test: `scripts/publish-tags.test.mjs`

**Interfaces:**
- Consumes: `computePublishTarget({ eventName, ref, sha, repository })`.
- Produces: `computePublishTarget` returns `{ repo, tags }` only for `eventName === 'push'` and valid `refs/tags/v*` refs; all other cases return `null`.

- [ ] **Step 1: Update the failing tests**

In `scripts/publish-tags.test.mjs`, replace the main-push success test with a null expectation:

```js
test('main pushes are not published', () => {
  assert.equal(
    computePublishTarget({
      eventName: 'push',
      ref: 'refs/heads/main',
      sha: SHA,
      repository: REPO,
    }),
    null,
  );
});
```

Update the CLI test's success case to use a stable tag push:

```js
const tag = run({ eventName: 'push', ref: 'refs/tags/v0.6.3' });
assert.equal(tag.result.status, 0, tag.result.stderr);
assert.equal(
  tag.content,
  `repo=${IMAGE_REPO}\ntags=v0.6.3 0.6.3 latest\n`,
);
```

- [ ] **Step 2: Run the test and verify it fails**

Run: `node --test scripts/publish-tags.test.mjs`
Expected: FAIL — current code still returns `sha-...`/`main` for `refs/heads/main`.

- [ ] **Step 3: Remove main-push publishing**

In `scripts/publish-tags.mjs`, delete the `if (ref === 'refs/heads/main') { ... }` block and update the comments so they describe tag-only releases. Keep the `refs/tags/v*` parsing, OCI validation, `latest` handling (`!stripped.includes('-')`), and the `return null` fallback.

- [ ] **Step 4: Run the test and verify it passes**

Run: `node --test scripts/publish-tags.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/publish-tags.mjs scripts/publish-tags.test.mjs
git commit -m "ci: publish images only from release tags"
```

---

### Task 2: Deduplicate CI and CodeQL workflow triggers/jobs

**Files:**
- Modify: `.github/workflows/ci.yml`
- Modify: `.github/workflows/codeql.yml`

**Interfaces:**
- Consumes: existing jobs/steps and pinned actions in both workflows.
- Produces: PR-only `verify`/`dependency-review`, tag-capable `image` with ancestry guard, scheduled-only `audit`, tag-only `publish-tags.mjs` publish path, and PR/weekly CodeQL with no `main` push trigger.

- [ ] **Step 1: Update `.github/workflows/ci.yml` triggers**

Replace the `on:` block with:

```yaml
on:
  pull_request:
  push:
    tags: ['v*']
  schedule:
    - cron: '0 5 * * 1'
  workflow_dispatch:
```

Keep `permissions`, `concurrency`, and all existing action SHAs unchanged.

- [ ] **Step 2: Gate `verify` and allow tag-only `image` runs**

Add to `verify`:

```yaml
    if: github.event_name == 'pull_request' || github.event_name == 'workflow_dispatch'
```

On `image`, keep `needs: verify` and add:

```yaml
    if: ${{ !cancelled() && (github.event_name == 'push' || needs.verify.result == 'success') }}
```

Change the `image` checkout step to fetch full history:

```yaml
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
```

Add a guard step immediately after checkout (before setup-node/build):

```yaml
      - name: Ensure release tag is on main
        if: github.event_name == 'push' && startsWith(github.ref, 'refs/tags/')
        run: |
          git fetch --no-tags origin main
          git merge-base --is-ancestor "$GITHUB_SHA" FETCH_HEAD
```

Leave the build, scan, SBOM, smoke, publish, signing, and provenance steps intact.

- [ ] **Step 3: Add the weekly scheduled audit job**

Add a new job to `.github/workflows/ci.yml`:

```yaml
  audit:
    if: github.event_name == 'schedule'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version-file: .nvmrc
          cache: npm
          cache-dependency-path: |
            client/package-lock.json
            mcp/package-lock.json
      - name: Install pinned Rust toolchain
        run: rustup show
      - run: make install
      - name: Install cargo-audit and cargo-deny
        uses: taiki-e/install-action@72c3ce8c13229c05980c8b8d810f42bc12148908 # v2.91.12
        with:
          tool: cargo-audit,cargo-deny
      - run: make audit
```

- [ ] **Step 4: Remove the `main` push trigger from CodeQL**

In `.github/workflows/codeql.yml`, remove only:

```yaml
  push:
    branches: [main]
```

Keep `pull_request`, the weekly `schedule`, `workflow_dispatch`, both language jobs, their names, and all action SHAs.

- [ ] **Step 5: Validate workflow syntax and trigger layout**

Run:

```sh
ruby -ryaml -e 'ARGV.each { |f| YAML.load_file(f, aliases: true); puts "ok #{f}" }' .github/workflows/ci.yml .github/workflows/codeql.yml
rg -n "branches: \[main\]|tags: \['v\*'\]|cron:|github.event_name ==" .github/workflows/ci.yml .github/workflows/codeql.yml
```

Expected: both files parse as YAML (`ok` lines); `ci.yml` has `tags: ['v*']` and no `branches: [main]`; `codeql.yml` has no `branches: [main]`; conditions match the design.

- [ ] **Step 6: Commit**

```bash
git add .github/workflows/ci.yml .github/workflows/codeql.yml
git commit -m "ci: run gates once per change"
```

---

### Task 3: Update docs and changelog

**Files:**
- Modify: `docs/deployment/ci-cd.md`
- Modify: `docs/deployment/image.md`
- Modify: `docs/deployment/security-and-dependencies.md`
- Modify: `README.md`
- Modify: `CHANGELOG.md`

**Interfaces:**
- Consumes: implemented workflow behavior from Tasks 1–2.
- Produces: documentation consistent with PR-only CI gates, tag-only image publishing, weekly audit schedule, and no `main`/`sha-*` image tags.

- [ ] **Step 1: Update `docs/deployment/ci-cd.md`**

- Stage 8 Publish artifact: remove the statement that pushes to `main` publish `sha-<12>` and `main`; state that release `v*` tags publish the image after PR gates passed, with stable tags `vX.Y.Z`, `X.Y.Z`, `latest` and pre-release tags `vX.Y.Z-<pre>`, `X.Y.Z-<pre>` only.
- Release candidates: say the tag workflow builds/verifies the image (not "run the full gates").
- Gates summary table:
  - PR row: keep all PR gates.
  - Replace Merge to main row with a note that merges do not re-run CI/CodeQL because protected `main` requires the PR checks; no `main`/`sha-*` image is published.
  - Stable/pre-release tag rows: build, scan, SBOM, smoke, publish version tags, sign, attest; no `verify`/CodeQL rerun.
  - Scheduled row: weekly `make audit` (advisories, cargo-deny, license checks), not a full verify/image rebuild.
- Workflow section:
  - Trigger sentence: PRs, `v*` tag pushes, weekly schedule, manual dispatch; no pushes to `main`.
  - `verify` bullet: PRs and manual dispatch only; includes `make audit`.
  - `image` bullet: runs after `verify` on PR/manual dispatch or alone on tag pushes; fetches full history and requires the tag commit to be an ancestor of `main` before building; publish only on tag pushes; stable/pre-release tag rules; no `main`/`sha-*` tags.
  - Add `audit` bullet: scheduled-only lightweight job using `make install` + `make audit`.
- Update CodeQL sentence to PRs + weekly schedule (no `main` pushes).

- [ ] **Step 2: Update `docs/deployment/image.md`**

- Registry tags list: remove the `pushes to main: sha-<12> and main` bullet; keep stable and pre-release tag rules. Replace the sentence about main/release builds with: images are built and published only from release tags; no `main` or `sha-*` tags are published.
- Signing verification commands: change certificate identity regexp from

  `refs/(heads/main|tags/v.*)`

  to

  `refs/tags/v.*`

- Cleanup note: mention existing tagged versions (including any legacy `main`/`sha-*` tags) are never deleted.

- [ ] **Step 3: Update `docs/deployment/security-and-dependencies.md`**

- Status paragraph: CI runs the PR gates on pull requests and publishes/signs images from `v*` tags, not on pushes to `main`.
- Scheduled scanning/policy wording: note the weekly scheduled `audit` job checks lockfiles/licenses; a daily full rebuild is not run.

- [ ] **Step 4: Update `README.md`**

- Line describing `.github/workflows/ci.yml`: change triggers from "PRs, `main`, `v*` tags, and a daily schedule" to "PRs, `v*` tags, and a weekly audit schedule" (manual dispatch optional).
- Deployment line: change "on pushes to `main` and `v*` tags" to "from `v*` release tags".

- [ ] **Step 5: Update `CHANGELOG.md`**

Add under `## [Unreleased]`:

```markdown
### Changed

- **CI runs once per change.** PRs run the full required gates; merges to `main` no longer re-run CI/CodeQL, release tags only build/scan/publish/sign the image after an ancestry check, and the daily full rebuild became a weekly `audit` job. `main`/`sha-*` images are no longer published.
```

- [ ] **Step 6: Check for stale documentation claims**

Run:

```sh
rg -n "pushes to .main.|branches: \\[main\\]|sha-<12>.*main|daily schedule" docs/deployment README.md .github scripts
```

Expected: no stale claims in the updated deployment docs, README, workflows, or scripts (historical `docs/superpowers/specs`/`plans` and old changelog entries may still mention the prior behavior).

- [ ] **Step 7: Commit**

```bash
git add docs/deployment/ci-cd.md docs/deployment/image.md docs/deployment/security-and-dependencies.md README.md CHANGELOG.md
git commit -m "docs: describe deduplicated CI and tag-only publishing"
```

- [ ] **Step 8: Final verification**

Run:

```sh
node --test scripts/publish-tags.test.mjs
make verify
git status --short
```

Expected: publish-tags tests pass; `make verify` passes (Rust/MCP suites, node tests, 151 Playwright tests); working tree clean.
