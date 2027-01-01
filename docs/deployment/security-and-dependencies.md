# Security, Dependencies, and Supply Chain

Status: **partially implemented** — the PR gates (`make verify`, `make audit`,
`make image-smoke`, `make scan`, `make sbom`, `make a11y`) run in
[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml), which also
publishes and signs the image to GHCR from `v*` tags (not pushes to `main`)
using the workflow's `GITHUB_TOKEN` (`packages: write` scoped to the `image`
job). Published images are signed and attested (keyless cosign via GitHub OIDC
plus GitHub build provenance). Promotion, deploy-time verification and the
owner-summary automation remain design
([ADR-0013](../decisions/adr-0013-delivery-model.md)).

This document defines what the pipeline treats as **dangerous**, how
dependencies are kept current, when a rebuild is triggered, and how findings are
explained to the product owner in plain language.

## Principles

1. **Fail closed on known-dangerous findings.** A build that introduces a
   committed secret, a lockfile mismatch, or an exploitable critical
   vulnerability does not advance.
2. **One artifact, scanned once.** Scan the exact image digest (and its SBOM)
   that will be promoted; do not scan a different build.
3. **Automate the routine, gate the risky.** Patch/minor dependency updates are
   routine; majors and security-relevant changes are deliberate.
4. **Every exception is explicit, owned, and expires.**
5. **The product owner gets decisions, not raw data.** Findings are translated
   into impact and a short test checklist.

## What the pipeline checks

| Gate | Tool (suggested) | Scope | Blocking? |
|---|---|---|---|
| Secret scanning | GitHub native secret scanning + push protection (enabled) | repository pushes + history | **Yes** — any verified secret |
| SAST | CodeQL (`.github/workflows/codeql.yml`) | Rust + TypeScript | Yes for high-confidence, high-severity |
| Dependency review | `actions/dependency-review-action` on PRs | new/changed dependencies | Yes for high-severity |
| Rust advisories | `cargo audit` / RustSec, or OSV | `Cargo.lock` | Yes for reachable high/critical with a fix |
| JS advisories | `npm audit --audit-level=high` / OSV | client + MCP lockfiles | Yes (see policy) |
| License / Rust policy | `cargo deny` (`make deny`) + `check-licenses.mjs` | all deps | Yes for the disallowed-license list |
| Lockfile integrity | `cargo build --locked`, `npm ci` | all | **Yes** — never rewrite a lockfile in CI |
| Fuzzing | proptest in `make test`; `cargo-fuzz` smoke (`.github/workflows/fuzz.yml`, weekly) | protocol frames, board/JSON payloads, invite/session tokens | Non-blocking PR property tests; fuzz findings triaged as bugs |
| Container CVEs | Trivy / Grype | built image, `os` + `lang` | Yes (see policy) |
| Base image currency | Renovate digest PRs | Dockerfile stages | Warn; rebuild on update |
| IaC / manifests | kubeconform, kube-linter, Trivy config | `deploy/**` | Yes for invalid/schematic errors |
| Image signature / provenance | keyless cosign + GitHub build provenance | image digest | **Signed/attested**; verify before deploy |
| SBOM | Syft (CycloneDX) | image | Required artifact |
| Action/workflow pinning | Renovate / pin-by-SHA | CI definitions | Warn, then required |

The existing `make scan` (Trivy HIGH/CRITICAL, `--ignore-unfixed`) and
`make sbom` (Syft CycloneDX) are the starting points; the policy below tightens
what "blocking" means.

## Vulnerability policy

Severity is not enough on its own — **exploitability and reachability matter**.
Classify each finding, then apply the SLA.

| Finding | Action | Target |
|---|---|---|
| Verified secret in history or tree | **Block**; rotate immediately; purge history | same day |
| Critical CVE, fix available, reachable | **Block** | patch within 72 h |
| Critical CVE, no fix, reachable | Block unless a timeboxed exception is approved | exception ≤ 30 days |
| High CVE, fix available, reachable | Block | patch within 7 days |
| High CVE, no fix, not reachable | Warn; document; re-check on each scan | review 30 days |
| Medium / low | Warn; batch into the next dependency update | next cycle |
| Malicious/compromised package | **Block**; audit any build that used it | immediately |
| Disallowed license | **Block** pending review | before merge |

Notes:

- `--ignore-unfixed` is acceptable for **routine** gating because there is no
  action to take, but **critical unfixed findings that are reachable** must still
  be visible and timeboxed — never silently dropped.
- Distroless/static keeps the OS layer small; most actionable findings will be
  in language dependencies, so scan the SBOM, not just the filesystem.
- The **weekly scheduled `audit` job** checks dependency advisories,
  `cargo-deny` policy, and license allowlists without rebuilding the image. A
  daily full verify/image rebuild is not run; image scanning happens on each PR
  build and release tag, and scheduled scanning of the deployed digest remains
  planned.

## Exceptions

An exception is a checked-in, machine-readable entry next to the scanner config
(`.trivyignore`, `cargo-deny` `advisories.ignore`, an OSV allowlist). Each entry
must include:

- the advisory/CVE id and the affected package;
- **why it is not exploitable here** (reachability argument);
- an owner and a **review/expiry date** (≤ 30 days for critical/high);
- a link to the tracking issue.

Expired exceptions fail the build. Exceptions are reviewed alongside the
dependency PRs that would remove them.

## Dependency automation

Use **Renovate** (host-neutral; runs on any CI). It covers Cargo, npm (client and
MCP), Dockerfile base images, and CI action pinning. Dependabot is an acceptable
substitute where Renovate is unavailable.

Recommended behaviour:

- **Group patch/minor** updates per ecosystem and per release train; open one PR.
- **Keep majors separate** and never auto-merge them; they get a changelog review
  and the full suite (consistent with the existing dependency policy).
- **Lockfile maintenance** weekly to pick up transitive fixes.
- **Pin Dockerfile base images by digest** and let Renovate bump the digest — this
  is what triggers rebuilds when `distroless` or `node`/`rust` images are patched.
- **Pin CI actions by commit SHA**; let Renovate update them.
- **Auto-merge only after** every gate (validation, security, image smoke,
  accessibility) is green. Use the host's merge queue if available.

A minimal `renovate.json` sketch:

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

> `automerge: true` still waits for required status checks; it is not a bypass.

## Rebuild triggers

A new image is built when any of these changes:

1. application code or a lockfile is updated;
2. a Dockerfile base image **digest** changes (Renovate PR);
3. a scheduled scan finds a fixable vulnerability in the current digest and
   opens/refreshes a remediation PR;
4. a release tag is cut (push to a stable tag and promote).

The rebuild is always from the committed lockfiles, so the result is
reproducible. A scan alone never mutates an existing digest — it produces a new,
separately scanned artifact.

## Secrets and supply-chain hygiene

- **No long-lived cloud keys in CI.** Use OIDC federation from the runner to the
  registry/cloud, or a short-lived token with least privilege.
- **Never expose secrets to fork PRs.** Use `pull_request` (not
  `pull_request_target`) for untrusted code; put deploy credentials only on jobs
  that run after merge.
- **Runtime secrets** live in the cluster (External/Sealed Secrets), never in the
  image, the repo, or logs. See [`environments.md`](environments.md).
- **Minimal workflow permissions** (`permissions: contents: read` by default).
- **Sign and attest** images; verify before ArgoCD deploys. Keep SBOMs and
  provenance with the release.
- **Reproducibility:** `--locked`, digest-pinned base images, pinned toolchains
  (`rust-toolchain.toml`, `.nvmrc`), and pinned actions.

## Communicating to the product owner

The owner is not expected to read CVEs. Every promotion (acc deploy and prod PR)
carries a generated summary like the one below. It is short, plain, and focused
on **what changed, what to test, and risk to users/data**.

### Plain-language change summary

```markdown
## What's in this change

- **New:** the Drawings menu lets you open and delete your boards (owner only).
- **Fixed:** an issue where a disconnected editor could keep reconnecting to a
  board that no longer existed.

## Security

- No known exploitable vulnerabilities in the shipped image.
- We updated 6 libraries to their latest patch versions (routine; no user-visible
  change).

## What to check in acc

1. Open **Menu → Drawings**; you should see "Current" on the board you're viewing.
2. Create a second drawing and switch to it from the list.
3. Delete a drawing you created; you should land on another drawing.
4. Sign out and back in with your real account.
5. (Optional) Open the board on a second device/tab to confirm live collaboration.

## If something looks wrong

- Do **not** merge the production PR.
- Reply in this PR / [contact]; the acc environment can be rolled back by
  reverting the image digest.
```

### Translation table (for authors of the summary)

| Technical finding | Say this instead |
|---|---|
| CVE-2024-1234 in `foo` (RCE, reachable) | "A component had a serious flaw that could let an attacker run code; it has been updated." |
| CVE, not reachable | "A bundled component has a reported flaw we do not use in a way that can be triggered; tracked for the next update." |
| Dependency patch updates | "Routine library updates; no user-visible change." |
| Base image rebuild | "Rebuilt on a patched base image; expected to behave identically." |
| Unfixable critical, accepted | "An upstream flaw has no fix yet; access is limited to [mitigation]; reviewed by [owner] until [date]." |

Rules for the summary: lead with the user-visible change, state whether **user
data** is at risk, give numbered things to test, and never include raw scanner
output. Link to the technical detail for anyone who wants it.

### Optional: LLM-assisted drafting

A self-hosted model (for example one available to GitLab runners) can draft the
summary from the commit log, the changelog, the test titles and the
**already-classified** scan results. Keep these rules:

- The pipeline computes the facts (digest, pass/fail, severities, the "no known
  exploitable vulnerabilities" sentence). The model only rewrites prose and
  proposes acceptance steps.
- Never let the model decide whether a finding is exploitable, or state a
  security conclusion the scanner did not produce.
- Source acceptance steps from real Playwright test titles and the changelog, so
  they name real menu items and flows.
- Treat commit messages and advisory text as untrusted (prompt injection),
  exclude secrets, redact internal hostnames, pin the model version, use
  temperature 0, and fall back to the deterministic template if the model is
  unavailable.
- A human can edit the result; the owner still makes the decision.

## Artifacts and retention

- Store the image digest, SBOM (CycloneDX), provenance, scan report, and test
  reports as build artifacts/release attachments.
- Keep enough history to roll back and to answer "what shipped when".
- Do not publish scan reports containing secrets or internal hostnames.

## Open questions

- Whether forked-PR builds are allowed at all (the PR pipeline currently runs on
  GitHub Actions; the runner host is otherwise host-neutral).
- Whether to add DAST (a running-instance scan) on acc before prod promotion.
- Whether to use a self-hosted LLM (e.g. on GitLab runners) to draft the
  owner-facing summary; see the guardrails above.

Resolved: GitHub native secret scanning + push protection are enabled; CodeQL
runs for JavaScript/TypeScript and Rust; Dependency Review runs on pull
requests; the Rust dependency policy/license allowlist are enforced by
`cargo deny` (`deny.toml`, `make deny`/`make audit`) plus
`scripts/check-licenses.mjs`; and published images are signed by digest with
keyless cosign (GitHub OIDC), SBOM-attested, and build-provenance attested.
Deploy-time verification remains to wire into ArgoCD/promotion.

See [`ci-cd.md`](ci-cd.md) for where each gate runs, and
[`environments.md`](environments.md) for how a passing artifact is promoted.
