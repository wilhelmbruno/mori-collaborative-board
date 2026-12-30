# Environments and GitOps Promotion

Status: **design** — the PR pipeline is implemented in
[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) (GitHub Actions is
the first adapter); acc/prod promotion and its overlays are still to build. The
environment and promotion model is decided in
[ADR-0013](../decisions/adr-0013-delivery-model.md).

This document describes how a validated image moves from a commit to the
acceptance (`acc`) and production (`prod`) clusters, how ArgoCD reconciles it,
and what the product owner does at each step.

## Environments

| Environment | Runs where | Database | Auth | Deployed by | Purpose |
|---|---|---|---|---|---|
| Local dev | laptop (`docker compose` or `cargo run`) | SQLite | `dev` | developer | day-to-day build |
| CI (ephemeral) | pipeline runner | SQLite / throwaway Postgres | `dev` + mock OIDC | pipeline | validate one commit |
| **acc** | OpenShift namespace | dedicated Postgres | Entra ID (acc app registration) | **CI, automatic** on green `main` | owner acceptance; the artifact that will ship |
| **prod** | OpenShift namespace | production Postgres | Entra ID (prod app registration) | **ArgoCD**, after a human merges the prod PR | real users |

Rules that keep this safe:

- **acc is not a staging copy of prod data.** Use synthetic or anonymised seed
  data; production data never leaves prod.
- **Each environment has its own secrets and OIDC app registration.** Callback
  URLs and client secrets differ, and `MORI_PUBLIC_URL` must match the Route.
- **acc runs the exact image digest that a prod PR will propose.** Acceptance is
  meaningful only if it tests the bits that ship.

## Promotion flow

```mermaid
flowchart TD
    C[Commit to main] --> V[Validate + scan + build]
    V -->|fails| X[Stop; notify author]
    V -->|passes| I[Image digest + SBOM + signature]
    I --> A[Update acc overlay to digest]
    A --> AR[ArgoCD syncs acc]
    AR --> S[Post-sync smoke check]
    S -->|unhealthy| AL[Alert; acc not accepted]
    S -->|healthy| O[Product owner tests acc]
    O --> P[CI opens prod PR with digest + summary]
    P --> R[Owner reviews plain-language summary and merges]
    R --> PD[ArgoCD syncs prod]
    PD --> PS[Post-sync smoke check + alert]
```

Only one promotion path exists: the same digest goes acc → prod. There is no
"rebuild for prod".

## GitOps layout

Prefer a **separate deploy repository** (or a `deploy/` tree with its own
protection rules) so application history and environment history stay
independent and ArgoCD has a narrow read surface. A minimal layout:

```
deploy/
├── base/
│   ├── kustomization.yaml
│   ├── deployment.yaml
│   ├── service.yaml
│   ├── route.yaml
│   └── configmap.yaml          # non-secret runtime config
├── overlays/
│   ├── acc/
│   │   ├── kustomization.yaml  # image by digest, replicas, host
│   │   └── patch-env.yaml
│   └── prod/
│       ├── kustomization.yaml  # image by digest, replicas, host
│       └── patch-env.yaml
└── argo/
    ├── project.yaml
    ├── app-acc.yaml
    └── app-prod.yaml
```

- **Base** holds everything environment-agnostic. **Overlays** hold only what
  differs: image digest, hostname, replicas, resource size, secret references.
- **Secrets are never in git.** Reference `Secret` objects managed by External
  Secrets / Sealed Secrets / OpenShift, or inject via the platform.
- **Pin the image by digest** in the overlay:

  ```yaml
  # overlays/acc/kustomization.yaml
  images:
    - name: registry.example.com/mori
      newName: registry.example.com/mori
      newTag: ""                      # digest wins; tag is for humans
      digest: sha256:0123…            # the exact promoted artifact
  ```

  CI updates this field with `kustomize edit set image` (or a YAML edit) and
  commits. A mutable tag such as `latest` must never appear here.

### ArgoCD applications

| App | Source | Sync | Notes |
|---|---|---|---|
| `mori-acc` | `overlays/acc` | **Automated** prune + self-heal | Reconciles the digest CI commits |
| `mori-prod` | `overlays/prod` | Automated **with a required PR** (branch protection) or manual sync | The PR is the approval gate |

Use an ArgoCD `AppProject` with a least-privilege source repo and a namespace
allow-list. Enable sync windows if changes must not land at certain times.

## CI's two write actions

CI has exactly two ways to change a cluster, and both go through git:

1. **Update `overlays/acc`** to the new digest, on `main` (or a bot branch merged
   automatically). This is what makes acc deploy.
2. **Open a pull request against `overlays/prod`** — never merge it. The body
   carries the plain-language summary and acceptance checklist (see
   [`security-and-dependencies.md`](security-and-dependencies.md#communicating-to-the-product-owner)
   and [`ci-cd.md`](ci-cd.md)).

CI does **not** hold cluster credentials. A compromised runner cannot deploy
directly; it can only propose a git change that a human or ArgoCD will apply.

## Post-sync verification

After ArgoCD reports the new digest healthy, run a small synthetic check against
the environment (an ArgoCD `PostSync` hook `Job`, or an external probe):

- `GET /healthz` and `/readyz` succeed;
- the client bundle loads and reports the expected version;
- a real REST + WebSocket round trip creates, edits and reads a board (a
  throwaway board, deleted afterwards);
- `/api/me` responds through the environment's auth mode.

If this check fails in acc, do **not** open the prod PR; alert the owner instead.
If it fails in prod, roll back (below) and alert.

## Configuration and secrets per environment

| Concern | acc | prod |
|---|---|---|
| `MORI_AUTH_MODE` | `oidc` | `oidc` |
| `MORI_ENV` | `production` (guards dev auth) | `production` |
| `MORI_PUBLIC_URL` | acc Route host | prod Route host |
| OIDC client | separate Entra app registration | separate app registration |
| `MORI_SESSION_SECRET` | env-specific secret | env-specific secret |
| `MORI_DATABASE_URL` | acc Postgres | prod Postgres |
| `MORI_REDIS_URL` | Optional Valkey/Redis for multi-replica acc | Valkey/Redis for multi-replica prod (or unset for single replica) |
| `MORI_DRAIN_DELAY_SECS` / `MORI_SHUTDOWN_GRACE_SECS` | Rolling-drain timings (defaults 5 / 5) | Rolling-drain timings (defaults 5 / 5) |
| Secrets source | External/Sealed Secrets | External/Sealed Secrets |

`acc` uses `oidc` (not `dev`) on purpose: the owner must exercise the real login
path, and CI's mock-IdP test already proves the flow automatically.

## Database migrations and rollout

Schema changes are explicit, versioned SQL migrations embedded in the image
(`server/migrations/`) and applied with `/app/mori migrate`. Run that as a
**pre-deploy Job** before rolling the Deployment; application pods verify the
schema and refuse to start while migrations are pending.

- adopt **expand → migrate → contract** so old and new pods can run side by
  side during a rollout;
- keep the server-before-client ordering within a release (see the wire-protocol
  versioning rules);
- confirm a fresh backup before a schema-changing release (see
  [`backup.md`](backup.md)).

The pipeline should run migrations against disposable SQLite/Postgres databases
in CI and fail if they are not compatible with the previous application
version.

## Rollback

- **Application:** revert the digest line in the overlay (`git revert`) and let
  ArgoCD reconcile. This is the canonical rollback and works in both envs.
- **Database:** never roll back by restoring over a live prod database. Prefer
  forward-fix migrations; use the backup/restore procedure in
  [`backup.md`](backup.md) only for disaster recovery.
- Keep the last few promoted digests reachable in the registry so a revert is
  instant.

## Drift and manual changes

- Manual `kubectl`/`oc` edits to acc or prod are **overwritten** by ArgoCD
  self-heal. If a change is needed, change git.
- Acc may be reset (namespace data or the acc database) at any time; it has no
  durability guarantee.
- Prod changes are auditable through ArgoCD history plus the merged prod PR.

## Open questions

- Deploy repo vs in-repo `deploy/` tree.
- ArgoCD `PostSync` job vs external uptime monitor for post-deploy checks.
- Whether acc should keep the previous digest warm for comparative testing.
- Signing backend (cosign keyless via OIDC vs a managed key).

See [`image.md`](image.md) (artifact), [`openshift.md`](openshift.md) (runtime
shape), and [`ci-cd.md`](ci-cd.md) (pipeline stages).
