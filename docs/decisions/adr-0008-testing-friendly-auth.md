# ADR-0008: Testing-Friendly Authentication (Auth Modes + Identity Boundary)

- **Status:** Accepted
- **Date:** 2026-12-08

## Context

Adding OIDC/Entra ID authentication risks making automated testing hard: e2e, Playwright usability tests, and CI would otherwise need a real (or external) identity provider, and multi-user collaboration/presence scenarios would be awkward to simulate. Testing is a first-class activity, including in the CI/CD pipeline, so the auth design must preserve IdP-free, deterministic testing.

## Decision

- Introduce explicit **auth modes** selected at startup (`MORI_AUTH_MODE`): `oidc` (production) and `dev` (dev/test/CI). Bearer API tokens are accepted in both for non-browser clients.
- Keep **one identity boundary**: every mode resolves to an internal `Principal { user_id, display_name }`. Domain and storage depend only on the internal user id — never on OIDC types.
- **Dev mode** uses a fixed synthetic user by default and supports a per-request identity override via the `X-Mori-Test-User` header (or `?as=` query), **only in dev mode**. This lets tests simulate multiple distinct users on one board.
- **Production guard:** refuse to start with `MORI_AUTH_MODE=dev` when `MORI_ENV=production`; log a loud warning otherwise. Optionally compile dev auth out behind a Cargo feature for release builds.
- **Testing strategy:**
  - Unit/integration tests construct principals directly (no HTTP auth).
  - e2e/Playwright run the server in dev auth against a fresh temp SQLite DB; Playwright gives each browser context a distinct `X-Mori-Test-User`.
  - A separate, smaller suite tests the real OIDC flow against a **local mock OIDC provider**.
  - CI/CD needs no external IdP and no network to Entra.

## Consequences

- Tests stay fast, deterministic, and dependency-free; multi-user collaboration/presence is testable via multiple contexts.
- Requires building a small mock OIDC provider and a Playwright `webServer` harness.
- Dev-auth leakage risk is mitigated by the production startup guard (+ optional compile-time exclusion) and by honoring test-identity overrides only in dev mode.

## Out of scope

- Implementing OIDC now; this ADR shapes how it will be added.
- Any production use of dev auth.

See `../auth/oidc.md` (Auth modes, Testing & CI).
