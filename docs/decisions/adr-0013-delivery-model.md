# ADR-0013: CI/CD and GitOps Delivery Model

- **Status:** Accepted (2026-12-29; GitHub Actions is the first runner adapter — the Makefile remains the contract)
- **Date:** 2026-12-13

## Context

Mori ships as one image (server + client) to Kubernetes/OpenShift. We need a
pipeline that:

- validates every change and **fails on dangerous findings** (secrets, known
  exploitable vulnerabilities, drift from the lockfiles);
- keeps dependencies current and rebuilds when the supply chain changes;
- builds one artifact and proves it actually starts and works;
- promotes the same artifact through a **testing (acc)** environment and on to
  **production**;
- lets a **non-technical product owner** accept a change in acc and merge it to
  production with confidence, without reading CVE databases;
- leaves a reversible audit trail.

The CI host was open when this ADR was written (public GitHub, possibly private
or in-cluster). The design stays **host-neutral**: the [`Makefile`](../../Makefile)
is the contract and any runner (GitHub Actions, GitLab CI, OpenShift Pipelines)
is a thin adapter. GitHub Actions is the first adapter
([`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)); the PR gates
are implemented, while the promotion half remains in progress.

## Decision

1. **One pipeline, defined as make targets.** Validate (`make verify`), scan,
   build, smoke-test the *built image*, then promote. Runners call the Makefile;
   they do not re-implement steps.
2. **One immutable artifact per commit.** Build the single image once, address it
   by **digest**, attach an SBOM and provenance, and promote that digest. Tags
   are convenience only.
3. **Two deployed environments.** `acc` (acceptance, owner-tested) and `prod`.
   `acc` deploys automatically from `main` after the full gate passes; `prod` is
   only ever changed by a **reviewed pull request** opened by CI after acc
   acceptance. Ephemeral per-PR environments are optional and out of scope.
4. **GitOps with ArgoCD.** Desired state lives in git (`deploy/base` +
   `deploy/overlays/{acc,prod}`, in-repo or a sibling deploy repo). ArgoCD
   reconciles; CI never runs `kubectl apply` against a cluster. Rollback is a
   git revert of the image digest.
5. **Blocking security gates with a timeboxed exception path.** Critical/high
   exploitable findings, committed secrets, and lockfile drift fail the build.
   Exceptions are explicit, justified, and expire.
6. **Dependency automation with a human release boundary.** Renovate (or
   equivalent) proposes grouped patch/minor updates and base-image digest
   updates; they auto-merge only after every gate. Majors are deliberate,
   standalone changes.
7. **Plain-language owner workflow.** CI produces a human summary for each
   promotion: what changed, what risk it addresses, and a short acceptance
   checklist. The owner tests in acc and merges the prod PR.
8. **Post-deploy verification.** A synthetic health/round-trip check runs after
   each ArgoCD sync; promotion to prod is gated on acc being healthy.

## Consequences

- **Pros:** the artifact that is tested is the artifact that ships; rollback is a
  git operation; the owner sees a small, readable change instead of a CVE dump;
  the pipeline can move hosts without redesign.
- **Cons / costs:** requires a deploy repo (or `deploy/` discipline) and ArgoCD;
  digest-based promotion and SBOM/signing add moving parts; vulnerability
  exceptions need active ownership.
- **Explicitly deferred:** per-PR preview environments, canary/blue-green
  rollouts (Argo Rollouts), and in-cluster Tekton pipelines. They can be added
  without changing the decisions above.
- **Open questions** (tracked in `../deployment/ci-cd.md`): deploy repo vs
  in-repo `deploy/`, deploy-time verification of signatures/attestations, the
  migration tool, and whether to use a self-hosted LLM (e.g. on GitLab runners)
  to draft the owner summary. Image signing uses keyless cosign via GitHub OIDC
  plus GitHub build-provenance attestations. The summary generator is optional
  and non-authoritative; see
  [`../deployment/security-and-dependencies.md`](../deployment/security-and-dependencies.md).

See `../deployment/ci-cd.md` (pipeline), `../deployment/environments.md`
(GitOps layout and promotion), and `../deployment/security-and-dependencies.md`
(vulnerability policy and owner communication).
